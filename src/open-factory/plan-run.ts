// A deterministic, append-only run of an OpenFactoryPlan. `applyOpenFactoryRunEvent` is a pure
// reducer; `advanceOpenFactoryRun` drives it through a host. Neither reads clocks, randomness, the
// file system or the network. Work, verified evidence and human responses arrive as distinct
// events, and each is accepted only at its own step: a human response never satisfies evidence.
import { digestOf } from "./plan-digest.js";
import {
  OPEN_FACTORY_PLAN_FORMAT,
  OPEN_FACTORY_RUN_FORMAT,
  type OpenFactoryPlan,
  type OpenFactoryPlannedStage,
  type OpenFactoryRunEvent,
  type OpenFactoryRunEventResult,
  type OpenFactoryRunHost,
  type OpenFactoryRunRecord,
  type OpenFactoryRunState,
} from "./plan-types.js";

/** Thrown by `advanceOpenFactoryRun` when a host result is refused; the run state is unchanged. */
export class OpenFactoryRunRefusal extends Error {
  constructor(readonly code: string, message: string, readonly state: OpenFactoryRunState) {
    super(message);
    this.name = "OpenFactoryRunRefusal";
  }
}

const freeze = <T>(value: T): T => {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value)) freeze(child);
  }
  return value;
};
const nonEmpty = (value: unknown): value is string => typeof value === "string" && value.trim().length > 0;

function assertPlan(plan: OpenFactoryPlan): void {
  if (!plan || plan.format !== OPEN_FACTORY_PLAN_FORMAT || !Array.isArray(plan.stages)) throw new TypeError("Expected an OpenFactoryPlan from planOpenFactoryFiles.");
}

/** Starts a run at the plan's entry stage, attempt 1. */
export function startOpenFactoryRun(plan: OpenFactoryPlan): OpenFactoryRunState {
  assertPlan(plan);
  return freeze({
    format: OPEN_FACTORY_RUN_FORMAT,
    planDigest: digestOf(plan),
    status: "active",
    cursor: { stage: plan.entry, attempt: 1, phase: "work", index: 0 },
    waiting: null,
    attempts: { [plan.entry]: 1 },
    transitions: 0,
    history: [{ type: "stage-started", stage: plan.entry, attempt: 1 }],
  } satisfies OpenFactoryRunState);
}

type Mutable = { -readonly [K in keyof OpenFactoryRunState]: OpenFactoryRunState[K] };

/** Moves past the step that just finished: work, then evidence checks, then pauses, then the route. */
function proceed(plan: OpenFactoryPlan, next: Mutable, stage: OpenFactoryPlannedStage, history: OpenFactoryRunRecord[]): void {
  const cursor = next.cursor!;
  if (cursor.phase === "work" && stage.evidence.length > 0) { next.cursor = { ...cursor, phase: "evidence", index: 0 }; return; }
  if (cursor.phase === "evidence" && cursor.index + 1 < stage.evidence.length) { next.cursor = { ...cursor, index: cursor.index + 1 }; return; }
  if (cursor.phase !== "pause" && stage.pauses.length > 0) { next.cursor = { ...cursor, phase: "pause", index: 0 }; return; }
  if (cursor.phase === "pause" && cursor.index + 1 < stage.pauses.length) { next.cursor = { ...cursor, index: cursor.index + 1 }; return; }

  let target: string;
  let via: Extract<OpenFactoryRunRecord, { type: "routed" }>["via"];
  if (stage.route.kind === "always") {
    target = stage.route.target;
    via = { kind: "always" };
  } else {
    const gate = stage.route.gate;
    let response: Extract<OpenFactoryRunRecord, { type: "human-responded" }> | undefined;
    for (const record of history) if (record.type === "human-responded" && record.stage === stage.name && record.attempt === cursor.attempt && record.gate === gate) response = record;
    if (!response) throw new Error(`Invariant: decision gate ${gate} of ${stage.name} has no response.`);
    const edge = stage.route.edges.find((candidate) => candidate.answers.includes(response.answer))!;
    target = edge.target;
    via = { kind: "decision", gate, answer: response.answer, order: edge.order };
  }
  history.push({ type: "routed", from: stage.name, attempt: cursor.attempt, to: target, via });
  next.transitions += 1;
  if (target === "end") { next.status = "completed"; next.cursor = null; return; }
  const attempt = Object.hasOwn(next.attempts, target) ? next.attempts[target]! + 1 : 1;
  if (attempt > plan.bounds.maxStageAttempts || next.transitions > plan.bounds.maxTransitions) {
    history.push({ type: "budget-exceeded", stage: target, attempts: attempt - 1 });
    next.status = "blocked";
    next.cursor = null;
    return;
  }
  next.attempts = { ...next.attempts, [target]: attempt };
  next.cursor = { stage: target, attempt, phase: "work", index: 0 };
  history.push({ type: "stage-started", stage: target, attempt });
}

// The host owns storage integrity. Check the binding and cursor before acting on a restored state.
function stateError(plan: OpenFactoryPlan, state: OpenFactoryRunState): { code: string; message: string } | null {
  if (state?.format !== OPEN_FACTORY_RUN_FORMAT) return { code: "run.state-format", message: "The state is not an Open Factory run state." };
  if (state.planDigest !== digestOf(plan)) return { code: "run.plan-mismatch", message: "The state was started from a different plan." };
  const invalid = { code: "run.state-format", message: "The run cursor is inconsistent with the plan or attempt." };
  if (state.status !== "active") {
    return state.cursor === null && ["completed", "failed", "blocked", "canceled"].includes(state.status) ? null : invalid;
  }
  if (!state.cursor) return invalid;
  const { stage: name, attempt, phase, index } = state.cursor;
  const stage = plan.stages.find((candidate) => candidate.name === name);
  if (!stage || !Number.isInteger(attempt) || attempt < 1 || attempt > plan.bounds.maxStageAttempts ||
      state.attempts?.[name] !== attempt || !Number.isInteger(index) || index < 0) return invalid;
  if (phase === "work" && index === 0) return null;
  if (phase === "evidence" && index < stage.evidence.length) return null;
  if (phase === "pause" && index < stage.pauses.length) return null;
  return invalid;
}

/**
 * Applies one event. Returns `accepted: false` with a stable code, and the state unchanged, for an
 * event the plan does not allow at the current step: a stale attempt, the wrong phase (such as a
 * human response while evidence is due), an unbound answer, or any event after a terminal status.
 */
export function applyOpenFactoryRunEvent(plan: OpenFactoryPlan, state: OpenFactoryRunState, event: OpenFactoryRunEvent): OpenFactoryRunEventResult {
  assertPlan(plan);
  const refuse = (code: string, message: string): OpenFactoryRunEventResult => ({ accepted: false, code, message, state });
  const error = stateError(plan, state);
  if (error) return refuse(error.code, error.message);
  if (state.status !== "active" || !state.cursor) return refuse("run.terminal", `The run is ${state.status}.`);
  const cursor = state.cursor;
  const history = [...state.history];
  const next: Mutable = { ...state, waiting: null, history };
  const done = (): OpenFactoryRunEventResult => ({ accepted: true, state: freeze({ ...next, history }) });

  if (event?.type === "cancel") {
    if (!nonEmpty(event.by) || !nonEmpty(event.reason)) return refuse("run.event-invalid", "A cancellation names who canceled and why.");
    history.push({ type: "canceled", stage: cursor.stage, attempt: cursor.attempt, by: event.by, reason: event.reason });
    next.status = "canceled";
    next.cursor = null;
    return done();
  }
  if (!event || typeof event !== "object" || !("stage" in event)) return refuse("run.event-invalid", "Unknown event.");
  if (event.stage !== cursor.stage || event.attempt !== cursor.attempt) return refuse("run.stale-event", `The run is at ${cursor.stage} attempt ${cursor.attempt}, not ${String(event.stage)} attempt ${String(event.attempt)}.`);
  const stage = plan.stages.find((candidate) => candidate.name === cursor.stage);
  if (!stage) return refuse("run.plan-mismatch", `Stage ${cursor.stage} is not in the plan.`);
  const expect = (phase: typeof cursor.phase, what: string): OpenFactoryRunEventResult | null => {
    if (cursor.phase === phase) return null;
    const due = cursor.phase === "evidence" ? `evidence check ${stage.evidence[cursor.index]!.id}` : cursor.phase === "pause" ? `a human response to ${stage.pauses[cursor.index]!.gate}` : "the stage's work";
    return refuse("run.phase-mismatch", `${what} cannot be accepted at ${stage.name} while ${due} is due.`);
  };

  switch (event.type) {
    case "wait":
      next.waiting = state.waiting ?? { on: cursor.phase, stage: cursor.stage, attempt: cursor.attempt, since: history.length };
      return done();
    case "stage-completed": {
      const wrong = expect("work", "Completed work");
      if (wrong) return wrong;
      const output = event.output ?? null;
      if (output !== null && typeof output !== "string") return refuse("run.event-invalid", "A stage output is a string reference or null.");
      history.push({ type: "stage-completed", stage: stage.name, attempt: cursor.attempt, output });
      proceed(plan, next, stage, history);
      return done();
    }
    case "stage-failed": {
      const wrong = expect("work", "A failed attempt");
      if (wrong) return wrong;
      if (!nonEmpty(event.reason)) return refuse("run.event-invalid", "A failed attempt states its reason.");
      history.push({ type: "stage-failed", stage: stage.name, attempt: cursor.attempt, reason: event.reason });
      next.status = "failed";
      next.cursor = null;
      return done();
    }
    case "evidence-verified": {
      const wrong = expect("evidence", "Verified evidence");
      if (wrong) return wrong;
      const check = stage.evidence[cursor.index]!;
      if (event.check !== check.id) return refuse("run.evidence-check", `Evidence check ${check.id} is due, not ${String(event.check)}.`);
      if ((event.verdict !== "pass" && event.verdict !== "fail") || !nonEmpty(event.verifier) || !nonEmpty(event.ref)) return refuse("run.event-invalid", "Verified evidence has a pass or fail verdict, a verifier and a reference.");
      history.push({ type: "evidence-verified", stage: stage.name, attempt: cursor.attempt, check: check.id, verdict: event.verdict, verifier: event.verifier, ref: event.ref });
      if (event.verdict === "fail") { next.status = "failed"; next.cursor = null; return done(); }
      proceed(plan, next, stage, history);
      return done();
    }
    case "human-responded": {
      const wrong = expect("pause", "A human response");
      if (wrong) return wrong;
      const pause = stage.pauses[cursor.index]!;
      if (event.gate !== pause.gate) return refuse("run.pause-gate", `Gate ${pause.gate} is open, not ${String(event.gate)}.`);
      if (!nonEmpty(event.answer) || !nonEmpty(event.responder)) return refuse("run.event-invalid", "A human response has an answer and an identified responder.");
      if (pause.answers && !pause.answers.includes(event.answer)) return refuse("run.answer-unbound", `Gate ${pause.gate} accepts only ${pause.answers.join(", ")}.`);
      const note = event.note ?? null;
      if (note !== null && typeof note !== "string") return refuse("run.event-invalid", "A response note is a string or null.");
      history.push({ type: "human-responded", stage: stage.name, attempt: cursor.attempt, gate: pause.gate, answer: event.answer, responder: event.responder, note });
      proceed(plan, next, stage, history);
      return done();
    }
    default:
      return refuse("run.event-invalid", "Unknown event.");
  }
}

/**
 * Drives the run through `host` until it finishes or the host reports a step pending, and returns
 * the resulting state. Call it again with that state to resume. Throws OpenFactoryRunRefusal when
 * the host returns something the plan does not allow at that step.
 */
export async function advanceOpenFactoryRun(plan: OpenFactoryPlan, state: OpenFactoryRunState, host: OpenFactoryRunHost): Promise<OpenFactoryRunState> {
  assertPlan(plan);
  const error = stateError(plan, state);
  if (error) throw new OpenFactoryRunRefusal(error.code, error.message, state);
  const perStage = 1 + Math.max(0, ...plan.stages.map((stage) => stage.evidence.length + stage.pauses.length));
  let current = state;
  for (let step = 0; step <= plan.bounds.maxTransitions * perStage; step++) {
    if (current.status !== "active" || !current.cursor) return current;
    const { stage: name, attempt, phase, index } = current.cursor;
    const stage = plan.stages.find((candidate) => candidate.name === name);
    const worker = plan.workers.find((candidate) => candidate.name === stage?.worker);
    if (!stage || !worker) throw new OpenFactoryRunRefusal("run.plan-mismatch", `Stage ${name} is not in the plan.`, current);
    const wait = { type: "wait", stage: name, attempt } as const;
    let event: OpenFactoryRunEvent | undefined;
    if (phase === "work") {
      const result = await host.runStage({ stage, worker, scopeWorker: plan.rootWorker, attempt, binding: plan.binding });
      switch (result?.status) {
        case "pending": event = wait; break;
        case "completed": event = { type: "stage-completed", stage: name, attempt, output: result.output ?? null }; break;
        case "failed": event = { type: "stage-failed", stage: name, attempt, reason: result.reason }; break;
      }
    } else if (phase === "evidence") {
      const expectation = stage.evidence[index]!;
      const result = await host.verifyEvidence({ stage: name, attempt, expectation, binding: plan.binding });
      switch (result?.status) {
        case "pending": event = wait; break;
        case "verified": event = { type: "evidence-verified", stage: name, attempt, check: expectation.id, verdict: result.verdict, verifier: result.verifier, ref: result.ref }; break;
      }
    } else {
      const pause = stage.pauses[index]!;
      const result = await host.requestHumanResponse({ stage: name, attempt, pause, binding: plan.binding });
      switch (result?.status) {
        case "pending": event = wait; break;
        case "canceled": event = { type: "cancel", by: result.by, reason: result.reason }; break;
        case "responded": event = { type: "human-responded", stage: name, attempt, gate: pause.gate, answer: result.answer, responder: result.responder, note: result.note ?? null }; break;
      }
    }
    if (!event) throw new OpenFactoryRunRefusal("run.event-invalid", `Unrecognized host result for ${phase}.`, current);
    const applied = applyOpenFactoryRunEvent(plan, current, event);
    if (!applied.accepted) throw new OpenFactoryRunRefusal(applied.code, applied.message, current);
    current = applied.state;
    if (event.type === "wait") return current;
  }
  return current;
}
