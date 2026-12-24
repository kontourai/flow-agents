import * as fs from "node:fs";
import { createHash, randomBytes } from "node:crypto";
import { createRequire } from "node:module";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { pinnedFlowAgentsCommand } from "./lib/pinned-cli-command.js";
import { declaredCritiqueReviewerAssurance, deriveBuilderGateActionEnvelope, deriveBuilderGateActionProgressSnapshot, installedBuilderImplementationAllowed, type GateActionEnvelope, type GateActionProgressSnapshot } from "./builder-gate-action-envelope.js";
import { describeReviewerAssurance, reviewerAssuranceMeets, type ReviewerAssuranceLevel } from "./lib/reviewer-assurance.js";
import {
  evaluateGate,
  expectationsForGate,
  flowRunHead,
  withRunMutationLock,
  type FlowGate,
  type FlowExpectation,
  type FlowRunState,
  type JsonObject,
} from "@kontourai/flow";
import { buildUnsignedLifecycleAuthorization, type BuilderLifecycleAuthorization } from "./builder-lifecycle-authority.js";
import { captureReviewWorkspaceSnapshot, isGitWorktreeSnapshot } from "./lib/review-workspace-snapshot.js";
import { assertReviewArtifactRole, ReviewControlDriftError } from "./lib/review-context.js";
export { captureReviewWorkspaceSnapshot } from "./lib/review-workspace-snapshot.js";
import { invokeExternalLifecycleAuthority, lifecycleAuthorityCompletionBindsExactState, verifyLifecycleAuthorityCompletion, type ExternalLifecycleMutationResult } from "./external-lifecycle-authority.js";
import { assignmentFilePath, performLocalReleaseUnderLock, readLocalAssignmentStatus, readLocalRecord, resolveCurrentAssignmentActor, withSubjectLockAsync, type ActorStruct } from "./cli/assignment-provider.js";
import { CRITIQUE_CHAIN_GENESIS, validateCritiqueResolutionGraph } from "./cli/critique-resolution.js";
import { resolveEffectiveChangeProviderSettings } from "./cli/effective-change-provider-settings.js";
import { createGithubChangeProvider, resolveTrustedGithubExecutable } from "./cli/github-change-provider.js";
import type { ChangeProvider, ChangeProviderRequest } from "./cli/change-provider.js";
import type { ChangeProviderSettings } from "./cli/public-contracts.js";
import { assertTrustedGitAncestor, execTrustedGitSync, isExactLowercaseCommitSha, resolveTrustedLocalGitCommit } from "./lib/trusted-git.js";
import { buildTrustBundle, validateTrustBundle } from "./cli/workflow-sidecar.js";
// Circular at module level (workflow.ts imports this file) — safe: the binding is only
// dereferenced inside function bodies, the same tolerated shape as the sidecar import above.
import { assertTerminalDeliveryWorkspaceEvidenceWithAuthorityVerifier } from "./cli/workflow.js";
import { verifyProvisionalDeliveryLifecycleCompletion } from "./external-lifecycle-authority.js";
import {
  assertAuthenticatedPublishChangeObservation,
  assertIssuedPublishChangeAction,
  issuePublishChangeAction,
  type AuthenticatedPublishChangeObservation,
  type IssuedPublishChangeAction,
  type PublishChangeIntent,
} from "./publish-change-operation-authority.js";
import { resolveDefaultFlow } from "./lib/flow-admission.js";
import {
  type BuilderFlowId,
  BuilderBuildRunInputError,
  actionableOpenGates,
  definitionPinsSourceHead,
  definitionObservesEvidence,
  definitionRecordsSourceBase,
  evaluateBuilderFlowRun,
  isCanonicalRunFlowId,
  loadBoundBuilderFlowDefinition,
  loadBuilderFlowRun,
  pauseBuilderFlowRun,
  resumeBuilderFlowRun,
  startBuilderFlowRun,
  type BuilderFlowRunResult,
} from "./builder-flow-run-adapter.js";
import { createBuilderRunCorrelation } from "./builder-run-correlation.js";
import {
  deriveWorkflowOutcome,
  verificationStatusFromFlowGateOutcomes,
} from "./workflow-outcome.js";
import { retireHostWorkflowSession } from "./lib/host-workflow-binding.js";
import { atomicWriteFile } from "./lib/fs.js";
import { replaceStateIfUnchanged } from "./lib/state-file-lock.js";
import { evidenceRejectionGuidance } from "./flow-specific-reason-guidance.js";

type AnyRecord = Record<string, any>;

export interface BuilderFlowSessionInput {
  sessionDir: string;
  flowId?: BuilderFlowId;
  /** Exact canonical Flow state authorized for a subsequent evidence attachment. */
  expectedRunHead?: string;
  /** Internal staged evidence source. Omission preserves canonical trust.bundle behavior. */
  stagedTrustBundle?: {
    file: string;
    descriptor: number;
    identity: { dev: number; ino: number };
    expectedSha256: string;
  };
  /**
   * Per-call authority verifier for the #1302 freshness turnstile's delivery-tolerant fallback.
   * Defaults to the production lifecycle-authority verifier; hermetic tests pass their test
   * authority's verifier here. Deliberately NOT module state — see
   * gateAdvancementFreshnessSatisfied.
   */
  gateFreshnessCompletionVerifier?: GateFreshnessCompletionVerifier;
  /**
   * #1415: the exact commit a run of a flow declaring `source_binding.head` reviews. Required by
   * such a flow at start and on every resume, refused by every other flow. Only
   * `startBuilderFlowSession` reads it.
   */
  sourceHead?: string;
}

export interface BuilderFlowAuthorizedLifecycleInput extends BuilderFlowSessionInput {
  authorizationFile: string;
}


export interface BuilderFlowAgentLifecycleInput extends BuilderFlowSessionInput {
  reason: string;
}

export interface BuilderFlowSessionResult {
  sessionDir: string;
  projectRoot: string;
  run: BuilderFlowRunResult;
  projection: AnyRecord;
  /** Ephemeral adapter context; deliberately excluded from durable state.json projection. */
  gateActionEnvelope: GateActionEnvelope | null;
  /** Canonical progress observation, retained even when terminal runs emit no action envelope. */
  progressSnapshot: GateActionProgressSnapshot;
  attached: boolean;
  /** Exact expectation set supplied to Flow for this attachment, when one occurred. */
  attachmentExpectationIds?: string[];
}

/**
 * #1415 slice 2: what a publish-change caller supplies. A run whose definition pins its source head
 * ADOPTS the existing pull request rather than opening one, so its caller supplies no title, body,
 * or draft flag; every other run requires a title and body, as before.
 */
export type PublishChangeOperationIntent = Omit<PublishChangeIntent, "title" | "body" | "draft"> & {
  title?: string;
  body?: string;
  draft?: boolean;
};

export interface ExecutePublishChangeOperationInput extends BuilderFlowSessionInput {
  intent: PublishChangeOperationIntent;
}

type ChangeProviderFactory = (settings: ChangeProviderSettings, configurationId: string) => ChangeProvider;

export interface CompletePublishChangeOperationInput extends BuilderFlowSessionInput {
  /**
   * An action previously derived by issuePublishChangeOperation. This is not a
   * caller-authored result: the transaction re-derives it under the subject lock.
   */
  action: IssuedPublishChangeAction;
}

export interface CompletePublishChangeOperationResult extends BuilderFlowSessionResult {
  action: IssuedPublishChangeAction;
  observation: AuthenticatedPublishChangeObservation;
}

type SessionContext = {
  sessionDir: string;
  artifactRoot: string;
  projectRoot: string;
  slug: string;
  stateFile: string;
  bundleFile: string;
};

type SidecarSnapshot = {
  state: AnyRecord;
  raw: string;
};

type BuilderActorBinding = {
  actor: ActorStruct;
  actorKey: string;
  bindingId: string;
};

type ProjectionTargetSnapshot = {
  file: string;
  raw: string | null;
  root: string;
  field: string;
};

type PreparedProjectionWrites = {
  targets: ProjectionTargetSnapshot[];
  actorEntries: string[] | null;
  writes: Array<{
    file: string;
    content: string;
    pointerReplacement?: { expectedRaw: string | null; payload: AnyRecord };
  }>;
};

type TrustBundleSnapshot = {
  file: string;
  raw: Buffer;
  sha256: string;
};

// #1191: signal validation — hooks and sidecar writes against finished/terminal
// runs must fail closed (Temporal closed-workflow signal rule). A mutation that
// lands after the run is closed, or after the gate has advanced past the head the
// write was stamped against, is a stale-signal write. The guard reads the CANONICAL
// Flow state via the public interface (loadBuilderFlowRun / flowRunHead) — never a
// sidecar-local projection, which may lag the canonical head (#1164).
//
// The terminal set mirrors Flow's lifecycle eligibility (flow-run-lifecycle.ts):
// attach_evidence/evaluate reject only paused and canceled, and accepted_by_exception
// is a CONTINUING status — the run still evaluates the excepted gate and Flow
// reverses it to active on continuation (flow-run-store.ts claim-admission path);
// Flow Agents' own terminal classification test calls it "continue". Only
// completed/canceled/failed are closed for every mutation. "archived" is a
// sidecar-level status, not a Flow run status, and is not included here.
export const TERMINAL_FLOW_STATUSES = ["completed", "canceled", "failed"];

export type SignalValidationCode = "run_closed" | "gate_advanced";

export class SignalValidationError extends Error {
  readonly code: SignalValidationCode;
  readonly runId: string;
  readonly runStatus: string;
  readonly stampedHead: string | null;
  readonly canonicalHead: string;

  constructor(
    code: SignalValidationCode,
    details: { runId: string; runStatus: string; stampedHead: string | null; canonicalHead: string },
  ) {
    const headDetail = details.stampedHead
      ? ` (stamped head ${details.stampedHead} != canonical head ${details.canonicalHead})`
      : ` (canonical head ${details.canonicalHead})`;
    super(
      `signal_validation:${code}: run ${details.runId} is ${details.runStatus}${headDetail} — `
      + `${code === "run_closed" ? "the run is terminal/closed" : "the gate has advanced"}; `
      + `mutations against a closed Flow run are rejected (Temporal closed-workflow signal rule).`,
    );
    this.name = "SignalValidationError";
    this.code = code;
    this.runId = details.runId;
    this.runStatus = details.runStatus;
    this.stampedHead = details.stampedHead;
    this.canonicalHead = details.canonicalHead;
  }
}

// #1191 test seam for fault injection: allows tests to prove the un-guarded path
// silently accepts a stale-head write. Never set outside tests.
let signalValidationBypassForTest = false;
export function setSignalValidationBypassForTest(value: boolean): void {
  signalValidationBypassForTest = value;
}

/**
 * Check an already-loaded canonical run for write-time signal validity (#1191).
 * Throws `SignalValidationError` (machine-readable `code` property) when the run
 * is terminal or the stamped head has been advanced past. Synchronous — use with
 * a run that was already loaded via the public Flow interface.
 */
export function assertRunMutableForWrite(
  run: BuilderFlowRunResult,
  stampedFlowRunHead: string | null | undefined,
  runId: string,
): void {
  if (signalValidationBypassForTest) return;
  const status = run.state.status;
  const canonicalHead = flowRunHead(run.state);
  if (TERMINAL_FLOW_STATUSES.includes(status)) {
    throw new SignalValidationError("run_closed", { runId, runStatus: status, stampedHead: stampedFlowRunHead ?? null, canonicalHead });
  }
  if (stampedFlowRunHead && stampedFlowRunHead.toLowerCase() !== canonicalHead) {
    throw new SignalValidationError("gate_advanced", { runId, runStatus: status, stampedHead: stampedFlowRunHead, canonicalHead });
  }
}

export interface AssertMutationWritableInput {
  runId: string;
  cwd: string;
  /** The flow_run_head the write is stamped against, if any. */
  stampedFlowRunHead?: string | null;
}

/**
 * Load the canonical Flow run via the public interface and validate that a
 * mutation against it is permitted (#1191). For sessions with no Flow run
 * (legacy/no-Flow layout, or the run was never started), the guard is a no-op —
 * there is no canonical run to close. This keeps legacy/tmp sessions writable.
 *
 * Returns the canonical `flow_run_head` when a run exists (the authoritative
 * head the write lands against), or null when there was no run. This lets the
 * taxonomy retry wrapper stamp the claim with the canonical head even when the
 * caller derived its head from a (possibly lagging) projection.
 */
export async function assertMutationWritable(input: AssertMutationWritableInput): Promise<string | null> {
  if (signalValidationBypassForTest) return input.stampedFlowRunHead ?? null;
  let run: BuilderFlowRunResult;
  try {
    run = await loadBuilderFlowRun({ runId: input.runId, cwd: input.cwd });
  } catch (error) {
    if (isRunNotFound(error)) return null;
    throw error;
  }
  assertRunMutableForWrite(run, input.stampedFlowRunHead, input.runId);
  return flowRunHead(run.state);
}

// #1192: failure taxonomy — distinguish retryable infrastructure failure from
// gate rejection. Temporal separates three classes explicitly:
//
//   transient — lock contention, head moved / snapshot stale, timeout.
//               Retry posture: bounded automatic retry with re-read (max
//               TRANSIENT_RETRY_MAX_ATTEMPTS, small linear backoff). Never
//               consumes budgets, never wedges.
//   domain    — evidence fails the gate, claim invalid.
//               Retry posture: no retry, recorded and routed, budgeted.
//   terminal  — run closed.
//               Retry posture: no retry, fail closed with recovery instructions.
//
// The #1191 guard DETECTS the desync; this taxonomy decides what HAPPENS next.
// The first application (#1164): gate_advanced head-desyncs become transient —
// retry with re-read — not run-poisoning hard rejections.

export type FailureClass = "transient" | "domain" | "terminal";

export type RetryPosture = "bounded_retry_with_reread" | "no_retry_recorded" | "no_retry_fail_closed";

export interface FailureClassification {
  readonly failureClass: FailureClass;
  readonly retryPosture: RetryPosture;
  readonly maxAttempts?: number;
}

export const TRANSIENT_RETRY_MAX_ATTEMPTS = 3;
export const TRANSIENT_RETRY_BASE_DELAY_MS = 50;

/**
 * Classify a `SignalValidationCode` into the failure taxonomy (#1192).
 * `gate_advanced` is transient (head moved between stamp and write — retry with
 * re-read); `run_closed` is terminal (run is closed — fail closed).
 */
export function classifySignalValidationFailure(code: SignalValidationCode): FailureClassification {
  switch (code) {
    case "gate_advanced":
      return { failureClass: "transient", retryPosture: "bounded_retry_with_reread", maxAttempts: TRANSIENT_RETRY_MAX_ATTEMPTS };
    case "run_closed":
      return { failureClass: "terminal", retryPosture: "no_retry_fail_closed" };
  }
}

/**
 * Classify any write-path error into the failure taxonomy (#1192). Returns null
 * for errors the taxonomy does not cover (unclassified — caller should surface).
 * `SignalValidationError` is classified by code; `BuilderBuildRunInputError`
 * (evidence content / claim shape mismatches from `bundleGateEvidence`) is
 * domain — the evidence genuinely fails the gate, not an infrastructure fault.
 */
export function classifyWriteFailure(error: unknown): FailureClassification | null {
  if (error instanceof SignalValidationError) {
    return classifySignalValidationFailure(error.code);
  }
  if (error instanceof BuilderBuildRunInputError) {
    return { failureClass: "domain", retryPosture: "no_retry_recorded" };
  }
  return null;
}

/**
 * A write-path rejection classified into the failure taxonomy (#1192). Wraps the
 * original `SignalValidationError` with the `FailureClass` and the number of
 * attempts taken (for transient retries). The message preserves the original
 * diagnostic and appends `[failure_class=…, attempts=…]` so existing
 * `/signal_validation:…/` matchers still fire.
 */
export class ClassifiedWriteError extends Error {
  readonly failureClass: FailureClass;
  readonly code: SignalValidationCode;
  readonly runId: string;
  readonly runStatus: string;
  readonly stampedHead: string | null;
  readonly canonicalHead: string;
  readonly attempts: number;

  constructor(original: SignalValidationError, failureClass: FailureClass, attempts: number) {
    const cls = failureClass === "transient" && attempts > 1 ? "transient (retry exhausted)" : failureClass;
    super(`${original.message} [failure_class=${cls}, attempts=${attempts}]`);
    this.name = "ClassifiedWriteError";
    this.failureClass = failureClass;
    this.code = original.code;
    this.runId = original.runId;
    this.runStatus = original.runStatus;
    this.stampedHead = original.stampedHead;
    this.canonicalHead = original.canonicalHead;
    this.attempts = attempts;
  }
}

// #1192 test seam: disables the transient retry while keeping the #1191 guard
// active — proves the pre-taxonomy hard-rejection behavior vs post-taxonomy
// transparent retry. Never set outside tests.
let transientRetryBypassForTest = false;
export function setTransientRetryBypassForTest(value: boolean): void {
  transientRetryBypassForTest = value;
}

// #1192 test seam: called between the canonical re-read and the next guard
// attempt during a transient retry, allowing a test to advance the canonical
// head AGAIN (simulating persistent contention). Never set outside tests.
let transientRetryHeadAdvancerForTest: (() => Promise<void>) | null = null;
export function setTransientRetryHeadAdvancerForTest(fn: (() => Promise<void>) | null): void {
  transientRetryHeadAdvancerForTest = fn;
}

export interface AssertMutationWritableWithRetryInput extends AssertMutationWritableInput {
  /**
   * When true, a transient (gate_advanced) head-desync triggers a bounded retry:
   * re-read the canonical Flow head, re-stamp, and re-attempt. When false (or
   * when `transientRetryBypassForTest` is set), the original rejection propagates
   * immediately as a `ClassifiedWriteError` — preserving the #1191 hard-rejection
   * behavior for callers that have not opted into the taxonomy retry.
   */
  enableTransientRetry?: boolean;
}

export interface AssertMutationWritableWithRetryResult {
  /**
   * The effective flow_run_head to stamp the write with. On a successful
   * transient retry, this is the CANONICAL head (re-read after the desync),
   * which may differ from the input `stampedFlowRunHead`. On a first-attempt
   * success, it is the canonical head (the authoritative read), which equals
   * the input when a `stampedFlowRunHead` was supplied. Null only when there is
   * no canonical Flow run to reconcile against (legacy/no-Flow session).
   */
  effectiveFlowRunHead: string | null;
  /** Number of attempts taken (1 = first attempt succeeded). */
  attempts: number;
}

async function readCanonicalFlowHead(runId: string, cwd: string): Promise<string> {
  const run = await loadBuilderFlowRun({ runId, cwd });
  return flowRunHead(run.state);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Load the canonical Flow run and validate write permission with the failure
 * taxonomy (#1192). On a transient (`gate_advanced`) head-desync, re-reads the
 * canonical head, re-stamps, and retries up to `TRANSIENT_RETRY_MAX_ATTEMPTS`
 * times with a small linear backoff. On terminal (`run_closed`), throws
 * `ClassifiedWriteError` immediately — never retried. When the bound is
 * exhausted, throws `ClassifiedWriteError` with `failureClass: "transient"` and
 * a diagnostic naming the class and attempts taken.
 *
 * For sessions with no Flow run, the guard is a no-op (inherited from
 * `assertMutationWritable`).
 */
export async function assertMutationWritableWithRetry(
  input: AssertMutationWritableWithRetryInput,
): Promise<AssertMutationWritableWithRetryResult> {
  const enableRetry = input.enableTransientRetry === true && !transientRetryBypassForTest;
  const maxAttempts = enableRetry ? TRANSIENT_RETRY_MAX_ATTEMPTS : 1;
  let stampedHead = input.stampedFlowRunHead ?? null;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      const canonicalHead = await assertMutationWritable({ runId: input.runId, cwd: input.cwd, stampedFlowRunHead: stampedHead ?? undefined });
      return { effectiveFlowRunHead: canonicalHead ?? stampedHead, attempts: attempt };
    } catch (error) {
      if (!(error instanceof SignalValidationError)) throw error;
      const classification = classifySignalValidationFailure(error.code);
      if (classification.failureClass === "terminal") {
        throw new ClassifiedWriteError(error, "terminal", attempt);
      }
      // transient
      if (attempt < maxAttempts) {
        stampedHead = await readCanonicalFlowHead(input.runId, input.cwd);
        if (transientRetryHeadAdvancerForTest) await transientRetryHeadAdvancerForTest();
        await sleep(TRANSIENT_RETRY_BASE_DELAY_MS * attempt);
        continue;
      }
      throw new ClassifiedWriteError(error, "transient", attempt);
    }
  }
  // Unreachable — the loop covers all paths.
  throw new Error("assertMutationWritableWithRetry: unreachable");
}

export async function startBuilderFlowSession(input: BuilderFlowSessionInput): Promise<BuilderFlowSessionResult> {
  const context = resolveSessionContext(input.sessionDir);
  return await withSubjectLockAsync(context.artifactRoot, context.slug, async () => {
    const sidecarSnapshot = readSidecarSnapshot(context);
    const subject = workflowSubject(sidecarSnapshot.state);
    const requestedFlowId = input.flowId ?? persistedFlowId(sidecarSnapshot.state, context.projectRoot) ?? defaultSessionFlowId(context.projectRoot);
    let run: BuilderFlowRunResult;
    try {
      run = await loadBuilderFlowRun({
        cwd: context.projectRoot,
        runId: context.slug,
      });
      if (run.definitionId !== requestedFlowId) {
        throw new BuilderBuildRunInputError("flowId", `requested ${requestedFlowId} does not match the existing ${run.definitionId} run; start ${requestedFlowId} from a provider Work Item instead of retrying an existing ${run.definitionId} session`);
      }
      // #1415: a resume re-proves the pin. The persisted head is the run's identity, so a caller
      // cannot carry an existing run (active or completed) onto a different commit.
      const persisted = pinnedRunSourceHead(run.startDefinition, run.state);
      if (persisted !== null && input.sourceHead !== undefined && input.sourceHead !== persisted) {
        throw new BuilderBuildRunInputError("sourceHead", `${input.sourceHead} does not match the source head ${persisted} this ${requestedFlowId} run was started at; a new head needs a new run under a new provider Work Item`);
      }
      assertSourceHeadStartable(run.startDefinition, requestedFlowId, input.sourceHead, context.projectRoot);
    } catch (error) {
      if (!isRunNotFound(error)) throw error;
      // #1415: a definition-declared source pin is checked BEFORE the run exists, against the
      // exact definition the run would pin, so a refusal leaves no canonical run behind.
      const startDefinition = await loadBoundBuilderFlowDefinition(requestedFlowId, context.projectRoot);
      const sourceHead = assertSourceHeadStartable(
        startDefinition,
        requestedFlowId,
        input.sourceHead,
        context.projectRoot,
      );
      const sourceBase = recordableSourceBase(startDefinition, requestedFlowId, context.projectRoot);
      const correlationActor = resolveBuilderCorrelationActor(context, subject);
      run = await startBuilderFlowRun({
        cwd: context.projectRoot,
        runId: context.slug,
        subject,
        flowId: requestedFlowId,
        correlation: createBuilderRunCorrelation({
          runId: context.slug,
          workItemRef: subject,
          actor: correlationActor.actor,
          actorKey: correlationActor.actorKey,
        }),
        params: {
          subject,
          ...(sourceHead !== null ? { source_head: sourceHead } : {}),
          ...(sourceBase !== null ? { source_base: sourceBase } : {}),
        },
      });
    }
    assertRunSubjectBinding(run, subject);
    const binding = resolveBuilderActorBinding(context, subject, run);
    return syncAndProject(context, run, sidecarSnapshot, undefined, undefined, binding);
  });
}

export async function syncBuilderFlowSession(input: BuilderFlowSessionInput): Promise<BuilderFlowSessionResult> {
  const context = resolveSessionContext(input.sessionDir);
  const sidecarSnapshot = readSidecarSnapshot(context);
  const subject = workflowSubject(sidecarSnapshot.state);
  const run = await loadBuilderFlowRun({
    cwd: context.projectRoot,
    runId: context.slug,
  });
  assertRunSubjectBinding(run, subject);
  return syncAndProject(context, run, sidecarSnapshot, input.expectedRunHead, input.stagedTrustBundle, undefined, input.gateFreshnessCompletionVerifier);
}

/**
 * Private operation issuance seam for the Wave 3 command. It derives the full
 * action from canonical state and effective configuration; no public workflow
 * writer or caller-provided result is involved.
 */
async function issuePublishChangeOperation(input: ExecutePublishChangeOperationInput): Promise<IssuedPublishChangeAction> {
  const context = resolveSessionContext(input.sessionDir);
  return await withSubjectLockAsync(context.artifactRoot, context.slug, async () => await currentPublishChangeAction(context, input.intent, "caller"));
}

/**
 * The sole production publish-change mutation surface. The caller supplies
 * intent, never an adapter or a provider-shaped observation. Configuration and
 * authenticated provider identity are resolved inside the operation.
 */
export async function executePublishChangeOperation(input: ExecutePublishChangeOperationInput): Promise<CompletePublishChangeOperationResult> {
  resolveTrustedGithubExecutable();
  return await executePublishChangeOperationWithProvider(input, (settings, configurationId) => createGithubChangeProvider(settings, configurationId));
}

/**
 * #1415 slice 2: the provider factory is a parameter so tests can drive the real GitHub adapter
 * with an injected executor; production always passes the trusted-executable factory above.
 * Whether the operation opens or adopts a change is derived from the run's definition, never chosen
 * by the caller: a run pinned to a source head adopts its existing pull request.
 */
async function executePublishChangeOperationWithProvider(input: ExecutePublishChangeOperationInput, createProvider: ChangeProviderFactory): Promise<CompletePublishChangeOperationResult> {
  const context = resolveSessionContext(input.sessionDir);
  const trustedHeadSha = resolveTrustedLocalGitCommit(context.projectRoot, input.intent.head_ref);
  if (trustedHeadSha !== input.intent.head_sha.toLowerCase()) {
    throw new BuilderBuildRunInputError("publish-change.intent.head_sha", "does not match the trusted local head ref");
  }
  const action = await issuePublishChangeOperation(input);
  const adoptsExistingChange = await publishChangeAdoptsExistingChange(context);
  const effective = resolveEffectiveChangeProviderSettings(
    context.projectRoot,
    path.join(context.projectRoot, "context", "settings", "change-provider-settings.json"),
  );
  if (effective.status !== "configured" || !effective.provider || typeof effective.provider !== "object") {
    throw new Error("publish-change execute requires a configured ChangeProvider for this repository");
  }
  const provider = createProvider(effective.provider as ChangeProviderSettings, action.provider.configuration_id);
  return await completePublishChangeOperation({ sessionDir: input.sessionDir, action }, async (issued) => {
    const { action_id: _actionId, ...request } = issued;
    return adoptsExistingChange
      ? await provider.adoptExisting(request as ChangeProviderRequest)
      : await provider.createOrRecover(request as ChangeProviderRequest);
  });
}

/**
 * #1415 slice 2: true when this session's run pins its source head, so publish-change adopts the
 * existing pull request instead of opening one. The CLI reads it only to refuse --title/--body/--draft
 * early; the operation re-derives the mode from the canonical run itself.
 */
export async function publishChangeSessionAdoptsExistingChange(sessionDir: string): Promise<boolean> {
  return await publishChangeAdoptsExistingChange(resolveSessionContext(sessionDir));
}

async function publishChangeAdoptsExistingChange(context: SessionContext): Promise<boolean> {
  const run = await loadBuilderFlowRun({ cwd: context.projectRoot, runId: context.slug });
  return pinnedRunSourceHead(run.startDefinition, run.state) !== null;
}

async function completePublishChangeOperation(
  input: CompletePublishChangeOperationInput,
  observe: (request: IssuedPublishChangeAction) => AuthenticatedPublishChangeObservation | Promise<AuthenticatedPublishChangeObservation>,
): Promise<CompletePublishChangeOperationResult> {
  const context = resolveSessionContext(input.sessionDir);
  const issued = assertIssuedPublishChangeAction(input.action);
  // Validate before invoking a mutating provider, but never retain the subject
  // lock across network I/O. The commit phase revalidates after observation.
  await withSubjectLockAsync(context.artifactRoot, context.slug, async () => {
    await assertPublishChangeActionCurrentOrRecoverable(context, issued);
  });
  const observation = assertAuthenticatedPublishChangeObservation(issued, await observe(structuredClone(issued)));
  return await withSubjectLockAsync(context.artifactRoot, context.slug, async () => {
    const trustedHeadSha = resolveTrustedLocalGitCommit(context.projectRoot, issued.head_ref);
    if (trustedHeadSha !== issued.head_sha.toLowerCase()) {
      throw new BuilderBuildRunInputError("publish-change.action.head_sha", "does not match the trusted local head ref during commit");
    }
    const recovery = await recoverPublishChangeIfCommitted(context, issued, observation);
    if (recovery) return recovery;
    // #1415 slice 2: this path attaches evidence without bundleGateEvidence, so for a pinned run this
    // re-derivation is where the source-head pin is re-proved, under the lock, immediately before
    // the gate advances; it returns the clean snapshot it proved, which the adoption claim carries.
    const current = await currentPublishChangeOperation(context, publishChangeIntentFromAction(issued), "issued");
    if (!isDeepStrictEqual(current.action, issued)) {
      throw new BuilderBuildRunInputError("publish-change.action", "does not match the current canonical run, gate visit, assignment actor, or provider configuration");
    }
    if (current.pinnedWorkspace !== null) await assertAdoptedChangeIsNamed(context, observation);
    const persisted = persistPublishChangeResult(context, issued, observation);
    const run = await advancePublishChangeGate(context, issued, observation, persisted.sha256, current.pinnedWorkspace);
    return projectCompletedPublishChange(context, issued, observation, run);
  });
}

/** Reject stale actions before they can reach a mutating provider. */
async function assertPublishChangeActionCurrentOrRecoverable(
  context: SessionContext,
  issued: IssuedPublishChangeAction,
): Promise<void> {
  try {
    const current = await currentPublishChangeAction(context, publishChangeIntentFromAction(issued), "issued");
    if (!isDeepStrictEqual(current, issued)) {
      throw new BuilderBuildRunInputError("publish-change.action", "does not match the current canonical run, gate visit, assignment actor, or provider configuration");
    }
    return;
  } catch (error) {
    if (!await hasCommittedPublishChangeRecoveryReceipt(context, issued)) throw error;
  }
}

async function recoverPublishChangeIfCommitted(
  context: SessionContext,
  issued: IssuedPublishChangeAction,
  observation: AuthenticatedPublishChangeObservation,
): Promise<CompletePublishChangeOperationResult | null> {
  if (!await hasCommittedPublishChangeRecoveryReceipt(context, issued)) return null;
  return await recoverCommittedPublishChange(context, issued, observation);
}

function publishChangeIntentFromAction(action: IssuedPublishChangeAction): PublishChangeIntent {
  return {
    title: action.intent.title,
    body: action.intent.body,
    ...(action.intent.draft === undefined ? {} : { draft: action.intent.draft }),
    base_ref: action.base_ref,
    head_ref: action.head_ref,
    head_sha: action.head_sha,
  };
}

/** Phase 3: attach exactly the operation-bound claim and require gate advance. */
async function advancePublishChangeGate(
  context: SessionContext,
  issued: IssuedPublishChangeAction,
  observation: AuthenticatedPublishChangeObservation,
  resultSha256: string,
  pinnedWorkspace: AnyRecord | null,
): Promise<BuilderFlowRunResult> {
  const evidenceFile = await writePublishChangeEvidence(context, issued, observation, resultSha256, pinnedWorkspace);
  try {
    const run = await evaluateBuilderFlowRun({
      cwd: context.projectRoot,
      runId: context.slug,
      evidence: {
        gate: issued.binding.gate_ids[0]!,
        file: path.relative(context.projectRoot, evidenceFile.file),
        expectedSha256: evidenceFile.sha256,
        expectationIds: ["pull-request-opened"],
        producer: "publish-change-operation-authority",
        // The action_id binding is now embedded in the attached TrustBundle's
        // own authorityTrace record (see writePublishChangeEvidence), not
        // passed as an attachEvidence option — Flow 5.0 throws on unknown
        // attachment options and authorityTrace is no longer one of them.
      },
    });
    if (run.state.current_step === issued.binding.step_id && run.state.status === "active") {
      throw new BuilderBuildRunInputError("publish-change", "authenticated provider observation did not advance the bound Flow gate");
    }
    return run;
  } finally {
    removeTemporaryFile(evidenceFile.file);
  }
}

/** Phase 4: project only a successfully advanced canonical Flow run. */
function projectCompletedPublishChange(
  context: SessionContext,
  action: IssuedPublishChangeAction,
  observation: AuthenticatedPublishChangeObservation,
  run: BuilderFlowRunResult,
): CompletePublishChangeOperationResult {
  const sidecarSnapshot = readSidecarSnapshot(context);
  const { projection, gateActionEnvelope, progressSnapshot } = projectFlowRun(context, run, sidecarSnapshot.state);
  writeProjection(context, projection, sidecarSnapshot.raw, "publish-change completion");
  return { sessionDir: context.sessionDir, projectRoot: context.projectRoot, run, projection, gateActionEnvelope, progressSnapshot, attached: true, action, observation };
}

/** Collect the `authorityRef` values from a `trust.bundle` evidence entry's embedded, Flow-5.0-shaped authorityTrace array. */
function evidenceBundleAuthorityRefs(entry: AnyRecord): Set<string> {
  const refs = new Set<string>();
  const bundle = entry.bundle;
  if (isRecord(bundle) && Array.isArray(bundle.authorityTrace)) {
    for (const trace of bundle.authorityTrace) {
      if (isRecord(trace) && typeof trace.authorityRef === "string") refs.add(trace.authorityRef);
    }
  }
  return refs;
}

/**
 * Authenticate that a persisted evidence entry was produced by the exact
 * publish-change action identified by `actionId`.
 *
 * Primary path (Flow 5.0+): the action_id is bound as a claim-scoped
 * `authorityRef` inside the attached TrustBundle's own `authorityTrace` array
 * (see publishChangeAuthorityRef / writePublishChangeEvidence) — the
 * replacement for the removed `authorityTrace` attachEvidence option.
 *
 * Legacy fallback: evidence attached by flow-agents before this migration
 * wrote the binding as a flat `authority_trace` string on the evidence entry
 * (Flow 3.9 accepted that as an attachEvidence option, though Flow itself
 * documented it as "never used to authorize a gate" — see flow
 * docs/migrations/5.0.0.md). A long-running builder.build session whose
 * evidence was attached before an in-place `@kontourai/flow-agents` upgrade
 * must still be recoverable, so an exact legacy match is still honored on
 * read. action_id is a locally-computed SHA-256 digest of the full canonical
 * request (publish-change-operation-authority.ts issuePublishChangeAction),
 * never an externally-asserted authority — recognizing it here does not
 * reopen the opaque-authority trust Flow 5.0 closed, it is flow-agents' own
 * idempotent-replay receipt, orthogonal to Flow's gate-level producer
 * authorization.
 */
function entryAuthenticatesPublishChangeAction(entry: AnyRecord, actionId: string): boolean {
  if (evidenceBundleAuthorityRefs(entry).has(publishChangeAuthorityRef(actionId))) return true;
  return entry.authority_trace === actionId;
}

async function hasCommittedPublishChangeRecoveryReceipt(context: SessionContext, action: IssuedPublishChangeAction): Promise<boolean> {
  const bytes = readPublishChangeResultBytes(context);
  if (!bytes) return false;
  try {
    const persisted = JSON.parse(bytes.toString("utf8")) as AnyRecord;
    if (persisted.operation_action_id !== action.action_id) return false;
  } catch {
    return false;
  }
  const resultDigest = createHash("sha256").update(bytes).digest("hex");
  const run = await loadBuilderFlowRun({ cwd: context.projectRoot, runId: context.slug });
  return manifestEvidence(run.manifest).some((entry) => entry.gate_id === action.binding.gate_ids[0]
    && entry.producer === "publish-change-operation-authority"
    && entryAuthenticatesPublishChangeAction(entry, action.action_id)
    && Array.isArray(entry.expectation_ids) && entry.expectation_ids.length === 1
    && entry.expectation_ids[0] === "pull-request-opened"
    && publishChangeEvidenceCarriesDigest(entry, resultDigest));
}

export async function recoverBuilderFlowSession(input: BuilderFlowSessionInput): Promise<BuilderFlowSessionResult> {
  const context = resolveSessionContext(input.sessionDir);
  const sidecarSnapshot = readSidecarSnapshot(context);
  const subject = workflowSubject(sidecarSnapshot.state);
  const run = await loadBuilderFlowRun({
    cwd: context.projectRoot,
    runId: context.slug,
  });
  assertRunSubjectBinding(run, subject);
  const { projection, gateActionEnvelope, progressSnapshot } = projectFlowRun(context, run, sidecarSnapshot.state);
  writeProjection(context, projection, sidecarSnapshot.raw, "recovery");
  return {
    sessionDir: context.sessionDir,
    projectRoot: context.projectRoot,
    run,
    projection,
    gateActionEnvelope,
    progressSnapshot,
    attached: false,
  };
}

export async function inspectBuilderFlowSession(input: BuilderFlowSessionInput): Promise<BuilderFlowSessionResult> {
  const context = resolveSessionContext(input.sessionDir);
  const sidecarSnapshot = readSidecarSnapshot(context);
  const subject = workflowSubject(sidecarSnapshot.state);
  const run = await loadBuilderFlowRun({ cwd: context.projectRoot, runId: context.slug });
  assertRunSubjectBinding(run, subject);
  const { projection, gateActionEnvelope, progressSnapshot } = projectFlowRun(context, run, sidecarSnapshot.state);
  return {
    sessionDir: context.sessionDir,
    projectRoot: context.projectRoot,
    run,
    projection,
    gateActionEnvelope,
    progressSnapshot,
    attached: false,
  };
}

export async function withBuilderFlowProjectionCurrent<T>(
  input: BuilderFlowSessionInput,
  operation: () => T | Promise<T>,
): Promise<T> {
  const context = resolveSessionContext(input.sessionDir);
  return withRunMutationLock(context.slug, context.projectRoot, async () => {
    const sidecarSnapshot = readSidecarSnapshot(context);
    const subject = workflowSubject(sidecarSnapshot.state);
    const run = await loadBuilderFlowRun({ cwd: context.projectRoot, runId: context.slug });
    assertRunSubjectBinding(run, subject);
    const projectedHead = sidecarSnapshot.state.flow_run?.run_head;
    if (typeof projectedHead !== "string"
        || projectedHead !== flowRunHead(run.state)
        || sidecarSnapshot.state.flow_run?.status !== run.state.status
        || sidecarSnapshot.state.flow_run?.current_step !== run.state.current_step) {
      throw new BuilderBuildRunInputError(
        "state.json.flow_run",
        "is stale relative to the canonical Flow run; recover the Builder session before recording correlated facts",
      );
    }
    return operation();
  });
}

export async function assertBuilderFlowProjectionCurrent(input: BuilderFlowSessionInput): Promise<void> {
  await withBuilderFlowProjectionCurrent(input, () => undefined);
}

export async function pauseBuilderFlowSession(input: BuilderFlowAgentLifecycleInput): Promise<BuilderFlowSessionResult> {
  return changeBuilderFlowSessionLifecycle(input, "pause");
}

export async function resumeBuilderFlowSession(input: BuilderFlowAgentLifecycleInput): Promise<BuilderFlowSessionResult> {
  return changeBuilderFlowSessionLifecycle(input, "resume");
}

export async function cancelBuilderFlowSession(input: BuilderFlowAuthorizedLifecycleInput): Promise<ExternalLifecycleMutationResult> {
  const context = resolveSessionContext(input.sessionDir);
  const result = invokeExternalLifecycleAuthority({ action: "cancel", project_root: context.projectRoot, session_dir: context.sessionDir, authorization_file: path.resolve(input.authorizationFile) });
  try {
    await recoverBuilderFlowSession({ sessionDir: context.sessionDir });
  } catch (error) {
    throw new Error(
      `lifecycle authority ${result.operation_status} cancel for ${result.run_id}, but the Flow Agents projection requires recovery`,
      { cause: error },
    );
  }
  return result;
}

export interface BuilderCancelRequestInput extends BuilderFlowSessionInput {
  /** Free-text reason recorded in the authorization request. */
  reason?: string;
  /** Human/operator identity recorded as request.authority.actor. */
  requestActor?: string;
  /** Validity window for the emitted authorization (default 24h). */
  expiresInHours?: number;
  /** Override the request timestamp (tests); defaults to now. */
  now?: string;
  /** Override the nonce (tests); defaults to a fresh unique value. */
  nonce?: string;
}

export interface BuilderCancelRequestResult {
  runId: string;
  subject: string;
  runStatus: string;
  /** True when the run is already terminal (cancel would be idempotent/no-op). */
  alreadyTerminal: boolean;
  /** The unsigned, ready-to-sign authorization (schema-valid, canonical order). */
  authorization: Omit<BuilderLifecycleAuthorization, "signature">;
  /** The exact bytes the operator must sign; a signature over these verifies. */
  signingPayload: string;
  /** Where the CLI writes the unsigned authorization by default. */
  suggestedOutFile: string;
}

/**
 * Generate a ready-to-sign cancel authorization for a run (#659 Slice C).
 *
 * READ-ONLY: this mints the *unsigned* payload (correct run identity, active
 * assignment holder, fresh nonce/expiry) so an operator no longer has to
 * hand-assemble the JSON. It does NOT sign, cancel, or mutate anything — the
 * ed25519 signature lock is fully preserved; the operator still signs
 * `signingPayload` with their key, and `builder-run cancel --authorization-file`
 * verifies it as before.
 */
export async function prepareBuilderCancelRequest(input: BuilderCancelRequestInput): Promise<BuilderCancelRequestResult> {
  const context = resolveSessionContext(input.sessionDir);
  const sidecarSnapshot = readSidecarSnapshot(context);
  const subject = workflowSubject(sidecarSnapshot.state);
  const canonicalRun = await loadBuilderFlowRun({ cwd: context.projectRoot, runId: context.slug });
  const terminalStatuses = ["canceled", "completed", "archived"];
  const alreadyTerminal = terminalStatuses.includes(canonicalRun.state.status);

  const activeAssignment = readLocalAssignmentStatus(context.artifactRoot, context.slug).record;
  const assignmentFile = assignmentFilePath(context.artifactRoot, context.slug);
  const persistedAssignment = pathExistsNoFollow(assignmentFile)
    ? JSON.parse(fs.readFileSync(assignmentFile, "utf8")) as AnyRecord
    : null;
  // When the run is already canceled, its assignment is released — accept the
  // persisted holder so an operator can still mint a (recovery) authorization.
  // Mirror prepareAuthorizedLifecycleChange's redemption gate EXACTLY so we never
  // mint an authorization the real cancel would reject: a cancel may reuse a
  // released assignment only when the run is already `canceled` (idempotent
  // recovery) and the persisted record's status is `released`. A completed or
  // archived run with no active holder is not cancel-redeemable, so refuse.
  const acceptsReleasedAssignment = canonicalRun.state.status === "canceled";
  const assignment = activeAssignment
    ?? (acceptsReleasedAssignment && persistedAssignment?.status === "released" ? persistedAssignment : null);
  if (!assignment || !assignment.actor_key || !assignment.actor) {
    throw new BuilderBuildRunInputError("assignment", "the run has no assignment holder to authorize a cancel against");
  }

  const now = input.now ? new Date(input.now) : new Date();
  if (!Number.isFinite(now.getTime())) throw new BuilderBuildRunInputError("now", "must be a valid date-time");
  const requestedAt = now.toISOString();
  const hours = input.expiresInHours && input.expiresInHours > 0 ? input.expiresInHours : 24;
  const expiresAt = new Date(now.getTime() + hours * 3_600_000).toISOString();
  const nonce = input.nonce ?? `cancel-request-${context.slug}-${now.getTime()}-${randomBytes(6).toString("hex")}`;

  const { unsigned, signingPayload } = buildUnsignedLifecycleAuthorization({
    operation: "cancel",
    project_root: context.projectRoot,
    run_id: context.slug,
    subject,
    assignment_actor_key: assignment.actor_key as string,
    assignment_actor: assignment.actor,
    nonce,
    expires_at: expiresAt,
    request: {
      reason: (input.reason && input.reason.trim()) || `Operator-requested cancellation of run ${context.slug}.`,
      authority: {
        kind: "user_request",
        actor: (input.requestActor && input.requestActor.trim()) || "operator",
        request_ref: `flow-agents://cancel-request/${context.slug}/${now.getTime()}`,
        requested_at: requestedAt,
      },
    },
  });

  return {
    runId: context.slug,
    subject,
    runStatus: canonicalRun.state.status,
    alreadyTerminal,
    authorization: unsigned,
    signingPayload,
    suggestedOutFile: path.join(context.sessionDir, "cancel.authorization.unsigned.json"),
  };
}

export async function releaseBuilderFlowAssignment(input: BuilderFlowAgentLifecycleInput): Promise<BuilderFlowSessionResult & { assignmentReleased: boolean }> {
  const context = resolveSessionContext(input.sessionDir);
  return await withSubjectLockAsync(context.artifactRoot, context.slug, async () => {
    const prepared = prepareAssignmentRelease(input, context);
    const run = await loadBuilderFlowRun({ cwd: context.projectRoot, runId: context.slug });
    const released = prepared.alreadyReleased
      ? null
      : performLocalReleaseUnderLock(
          context.artifactRoot,
          context.slug,
          prepared.actor,
          { actorKey: prepared.actorKey, reason: input.reason },
        );
    retireHostWorkflowSession({
      artifactRoot: context.artifactRoot,
      artifactDir: context.sessionDir,
      actorKey: prepared.actorKey,
      bindingId: runCorrelationId(run),
      reason: "assignment_released",
    });
    const { progressSnapshot } = projectFlowRun(context, run, prepared.sidecarSnapshot.state);
    return { sessionDir: context.sessionDir, projectRoot: context.projectRoot, run, projection: prepared.sidecarSnapshot.state, gateActionEnvelope: null, progressSnapshot, attached: false, assignmentReleased: released !== null || prepared.alreadyReleased };
  });
}

export async function archiveBuilderFlowSession(input: BuilderFlowAuthorizedLifecycleInput): Promise<ExternalLifecycleMutationResult> {
  const sessionDir = path.resolve(input.sessionDir);
  const artifactRoot = path.dirname(sessionDir);
  const kontouraiRoot = path.dirname(artifactRoot);
  if (path.basename(artifactRoot) !== "flow-agents"
      || path.basename(kontouraiRoot) !== ".kontourai"
      || !path.basename(sessionDir)
      || [".", ".."].includes(path.basename(sessionDir))) {
    throw new BuilderBuildRunInputError("sessionDir", "must be .kontourai/flow-agents/<slug>");
  }
  return invokeExternalLifecycleAuthority({
    action: "archive",
    project_root: path.dirname(kontouraiRoot),
    session_dir: sessionDir,
    authorization_file: path.resolve(input.authorizationFile),
  });
}

async function changeBuilderFlowSessionLifecycle(
  input: BuilderFlowAgentLifecycleInput,
  operation: "pause" | "resume",
): Promise<BuilderFlowSessionResult> {
  const context = resolveSessionContext(input.sessionDir);
  return await withSubjectLockAsync(context.artifactRoot, context.slug, async () => {
  const prepared = prepareAgentLifecycleChange(input, context);
  const change = operation === "pause" ? pauseBuilderFlowRun : resumeBuilderFlowRun;
  const at = new Date().toISOString();
  const run = await change({
    cwd: context.projectRoot,
    runId: context.slug,
    request: { reason: input.reason, authority: { kind: "operator_request", actor: prepared.actorKey, request_ref: `flow-agents://assignment/${context.slug}/${operation}/${at}`, requested_at: at } },
  });
  const { projection, gateActionEnvelope, progressSnapshot } = projectFlowRun(context, run, prepared.sidecarSnapshot.state);
  writeProjection(context, projection, prepared.sidecarSnapshot.raw, `${operation} projection`);
  return {
    sessionDir: context.sessionDir,
    projectRoot: context.projectRoot,
    run,
    projection,
    gateActionEnvelope,
    progressSnapshot,
    attached: false,
  };
  });
}

function prepareAgentLifecycleChange(input: BuilderFlowAgentLifecycleInput, context: SessionContext): { sidecarSnapshot: SidecarSnapshot; actor: ActorStruct; actorKey: string } {
  if (!input.reason.trim()) throw new BuilderBuildRunInputError("reason", "must be non-empty");
  const resolved = resolveCurrentAssignmentActor(context);
  const sidecarSnapshot = readSidecarSnapshot(context);
  const subject = workflowSubject(sidecarSnapshot.state);
  const assignment = readLocalAssignmentStatus(context.artifactRoot, context.slug).record;
  if (!assignment || assignment.status !== "claimed" || assignment.actor_key !== resolved.actorKey || !sameActor(assignment.actor, resolved.actor)) {
    throw new BuilderBuildRunInputError("assignment", "must be actively held by the current workflow actor");
  }
  if (assignment.work_item_ref && assignment.work_item_ref !== subject) throw new BuilderBuildRunInputError("assignment.work_item_ref", "must match the selected Work Item");
  return { sidecarSnapshot, actor: resolved.actor, actorKey: resolved.actorKey };
}

function prepareAssignmentRelease(
  input: BuilderFlowAgentLifecycleInput,
  context: SessionContext,
): { sidecarSnapshot: SidecarSnapshot; actor: ActorStruct; actorKey: string; alreadyReleased: boolean } {
  if (!input.reason.trim()) throw new BuilderBuildRunInputError("reason", "must be non-empty");
  const resolved = resolveCurrentAssignmentActor(context);
  const sidecarSnapshot = readSidecarSnapshot(context);
  const subject = workflowSubject(sidecarSnapshot.state);
  const assignment = readLocalRecord(context.artifactRoot, context.slug);
  if (
    !assignment
    || !["claimed", "released"].includes(assignment.status)
    || assignment.actor_key !== resolved.actorKey
    || !sameActor(assignment.actor, resolved.actor)
  ) {
    throw new BuilderBuildRunInputError("assignment", "must be held or previously released by the current workflow actor");
  }
  if (assignment.work_item_ref && assignment.work_item_ref !== subject) {
    throw new BuilderBuildRunInputError("assignment.work_item_ref", "must match the selected Work Item");
  }
  return {
    sidecarSnapshot,
    actor: resolved.actor,
    actorKey: resolved.actorKey,
    alreadyReleased: assignment.status === "released",
  };
}

function sameActor(left: ActorStruct, right: ActorStruct): boolean {
  return isDeepStrictEqual({ ...left, human: left.human ?? null }, { ...right, human: right.human ?? null });
}

function resolveBuilderCorrelationActor(
  context: SessionContext,
  subject: string,
): { actor: ActorStruct; actorKey: string } {
  const resolved = resolveCurrentAssignmentActor(context);
  const assignment = readLocalAssignmentStatus(context.artifactRoot, context.slug).record;
  if (!assignment || assignment.status !== "claimed") {
    throw new BuilderBuildRunInputError("assignment", "must be actively held by the current workflow actor");
  }
  if (!assignment.actor_key || !assignment.actor) {
    throw new BuilderBuildRunInputError("assignment", "the active assignment must carry canonical actor identity");
  }
  if (assignment.work_item_ref && assignment.work_item_ref !== subject) {
    throw new BuilderBuildRunInputError("assignment.work_item_ref", "must match the selected Work Item");
  }
  if (assignment.actor_key !== resolved.actorKey || !sameActor(assignment.actor, resolved.actor)) {
    throw new BuilderBuildRunInputError("assignment", "must be actively held by the current workflow actor");
  }
  return { actor: assignment.actor, actorKey: assignment.actor_key };
}

function resolveBuilderActorBinding(
  context: SessionContext,
  subject: string,
  run: BuilderFlowRunResult,
): BuilderActorBinding {
  const actor = resolveBuilderCorrelationActor(context, subject);
  if (run.correlation.status !== "present") {
    throw new BuilderBuildRunInputError(
      "flow_run.state.params.run_correlation",
      "must contain a canonical correlation envelope before binding the authenticated actor",
    );
  }
  const envelope = run.correlation.envelope;
  if (
    envelope.identities.agent.status !== "present"
    || envelope.identities.agent.value !== actor.actorKey
    || (
      envelope.identities.runtime_session.status === "present"
      && envelope.identities.runtime_session.value !== actor.actor.session_id
    )
  ) {
    throw new BuilderBuildRunInputError(
      "flow_run.state.params.run_correlation",
      "must remain bound to the authenticated assignment actor",
    );
  }
  return { ...actor, bindingId: envelope.correlation_id };
}

async function syncAndProject(
  context: SessionContext,
  initial: BuilderFlowRunResult,
  sidecarSnapshot: SidecarSnapshot,
  expectedRunHead?: string,
  stagedTrustBundle?: BuilderFlowSessionInput["stagedTrustBundle"],
  binding?: BuilderActorBinding,
  gateFreshnessCompletionVerifier?: GateFreshnessCompletionVerifier,
): Promise<BuilderFlowSessionResult> {
  let run = initial;
  assertLifecycleResolutionAttestation(context, run);
  // #1415: the definition's pin and the run's persisted head must agree before any evaluation.
  const pinnedSourceHead = pinnedRunSourceHead(run.startDefinition, run.state);
  let attached = false;
  let attachmentExpectationIds: string[] | null = null;
  const gates = openGatesForResult(run);
  if (run.state.status === "active" && gates.length !== 1) {
    throw new BuilderBuildRunInputError("flow_run.open_gates", `expected exactly one gate for active step ${run.state.current_step}, found ${gates.length}`);
  }
  if (gates.length === 1 && (stagedTrustBundle || fs.existsSync(context.bundleFile))) {
    // #1191: signal validation — reject mutations against terminal/closed runs or
    // stale heads BEFORE any Flow mutation (evaluateBuilderFlowRun below). A clean
    // rejection here means no partial state: the evidence manifest, run state, and
    // session projection are all untouched (never-wedge guarantee).
    // #1192: classify the throw into the failure taxonomy. gate_advanced is
    // transient (retry with re-read in the sidecar verbs); run_closed is terminal.
    // The retry itself is not applied on this public-workflow-evidence path —
    // `expectedRunHead` is caller-supplied and re-derivation requires a session
    // re-sync that is a separate change. Classification ensures no unclassified
    // throw in this path.
    try {
      assertRunMutableForWrite(run, expectedRunHead, context.slug);
    } catch (error) {
      if (error instanceof SignalValidationError) {
        const classification = classifySignalValidationFailure(error.code);
        throw new ClassifiedWriteError(error, classification.failureClass, 1);
      }
      throw error;
    }
    const snapshot = stagedTrustBundle ? verifiedStagedTrustBundleSnapshot(context, stagedTrustBundle) : stageTrustBundleSnapshot(context);
    try {
      const rawBundle = JSON.parse(snapshot.raw.toString("utf8"));
      const gateEvidence = await bundleGateEvidence(
        rawBundle,
        gates[0]!,
        run.state,
        run.state.subject,
        context.projectRoot,
        context.sessionDir,
        manifestEvidence(run.manifest),
        run.config,
        gateFreshnessCompletionVerifier,
      );
      if (gateEvidence) {
        const alreadyAttached = manifestEvidence(run.manifest).some((entry) =>
          entry.gate_id === gates[0]!.id
          && entry.sha256 === snapshot.sha256
          && typeof entry.superseded_by !== "string"
          && timestampAtOrAfter(entry.attached_at, gateEvidence.visitEnteredAt)
          && gateEvidence.expectationIds.every((expectationId) => Array.isArray(entry.expectation_ids) && entry.expectation_ids.includes(expectationId))
        );
        if (!alreadyAttached) {
          const supersede = manifestEvidence(run.manifest)
            .filter((entry) => entry.gate_id === gates[0]!.id && typeof entry.superseded_by !== "string")
            .map((entry) => String(entry.id));
          run = await evaluateBuilderFlowRun({
            cwd: context.projectRoot,
            runId: context.slug,
            ...(expectedRunHead ? { expectedRunHead } : {}),
            evidence: {
              gate: gates[0]!.id,
              file: path.relative(context.projectRoot, snapshot.file),
              expectedSha256: snapshot.sha256,
              ...(supersede.length > 0 ? { supersede } : {}),
              ...(gateEvidence.failed ? { status: "failed" } : {}),
              ...(gateEvidence.routeReason ? { routeReason: gateEvidence.routeReason } : {}),
              expectationIds: gateEvidence.expectationIds,
              analytics: { evidence_sha256: snapshot.sha256 },
            },
          });
          attached = true;
          attachmentExpectationIds = [...gateEvidence.expectationIds];
        }
      }
    } finally {
      if (!stagedTrustBundle) removeTrustBundleSnapshot(snapshot);
    }
  }
  if (!attached && gates.length === 1 && gateCanPassWithoutNewEvidence(run, gates[0]!)
    // #1302: the no-new-evidence path is the route-back RE-ENTRY trap — a prior visit's passing
    // claim must not advance a requires_current_verification gate while verification is stale.
    && gateAdvancementFreshnessSatisfied(gates[0]!, context.sessionDir, context.projectRoot, gateFreshnessCompletionVerifier)) {
    // A gate that passes without new evidence (an accepted exception) still advances only at
    // the pinned head.
    if (pinnedSourceHead !== null) assertPinnedSourceHead([], run.state, context.projectRoot);
    run = await evaluateBuilderFlowRun({ cwd: context.projectRoot, runId: context.slug });
  }
  assertLifecycleResolutionAttestation(context, run);
  const { projection, gateActionEnvelope, progressSnapshot } = projectFlowRun(context, run, sidecarSnapshot.state);
  writeProjection(context, projection, sidecarSnapshot.raw, "projection", binding);
  return {
    sessionDir: context.sessionDir,
    projectRoot: context.projectRoot,
    run,
    projection,
    gateActionEnvelope,
    progressSnapshot,
    attached,
    ...(attachmentExpectationIds ? { attachmentExpectationIds } : {}),
  };
}

function verifiedStagedTrustBundleSnapshot(
  context: SessionContext,
  staged: NonNullable<BuilderFlowSessionInput["stagedTrustBundle"]>,
): TrustBundleSnapshot {
  const file = path.resolve(staged.file);
  const relative = path.relative(context.sessionDir, file);
  if (relative === "" || relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    throw new BuilderBuildRunInputError("stagedTrustBundle.file", "must be retained beneath the exact workflow session");
  }
  const opened = fs.fstatSync(staged.descriptor);
  const current = fs.lstatSync(file);
  if (!opened.isFile() || current.isSymbolicLink() || !current.isFile()
    || opened.dev !== staged.identity.dev || opened.ino !== staged.identity.ino
    || current.dev !== staged.identity.dev || current.ino !== staged.identity.ino) {
    throw new BuilderBuildRunInputError("stagedTrustBundle", "descriptor and pathname must identify the same retained regular candidate");
  }
  const raw = readDescriptorBuffer(staged.descriptor);
  const sha256 = createHash("sha256").update(raw).digest("hex");
  if (sha256 !== staged.expectedSha256.toLowerCase()) {
    throw new BuilderBuildRunInputError("stagedTrustBundle.expectedSha256", "does not match the descriptor bytes");
  }
  return { file, raw, sha256 };
}

function readDescriptorBuffer(descriptor: number): Buffer {
  const stat = fs.fstatSync(descriptor);
  if (!stat.isFile() || stat.size > Number.MAX_SAFE_INTEGER) throw new BuilderBuildRunInputError("stagedTrustBundle", "must be a readable regular file");
  const raw = Buffer.alloc(Number(stat.size));
  let offset = 0;
  while (offset < raw.length) {
    const count = fs.readSync(descriptor, raw, offset, raw.length - offset, offset);
    if (count === 0) throw new BuilderBuildRunInputError("stagedTrustBundle", "descriptor reread ended early");
    offset += count;
  }
  return raw;
}

function assertLifecycleResolutionAttestation(context: SessionContext, run: BuilderFlowRunResult): void {
  const attachments = manifestEvidence(run.manifest).filter((entry) => typeof entry.id === "string" && entry.id.startsWith("lifecycle-authority:") && typeof entry.superseded_by !== "string");
  if (attachments.length === 0) return;
  if (attachments.length !== 1) throw new BuilderBuildRunInputError("flow_run.lifecycle_authority", "must have exactly one live lifecycle resolution attachment");
  const storedPath = attachments[0]!.stored_path;
  if (typeof storedPath !== "string") throw new BuilderBuildRunInputError("flow_run.lifecycle_authority", "must identify its immutable Flow evidence");
  const evidenceFile = path.resolve(run.dir, storedPath);
  assertSafeFile(evidenceFile, run.dir, "lifecycle authority Flow evidence");
  const evidenceBytes = fs.readFileSync(evidenceFile);
  if (typeof attachments[0]!.sha256 !== "string" || createHash("sha256").update(evidenceBytes).digest("hex") !== attachments[0]!.sha256) {
    throw new BuilderBuildRunInputError("flow_run.lifecycle_authority", "immutable Flow evidence digest does not match its manifest");
  }
  const bundle = JSON.parse(evidenceBytes.toString("utf8"));
  if (!isRecord(bundle) || !Array.isArray(bundle.claims)) throw new BuilderBuildRunInputError("flow_run.lifecycle_authority", "must attach a trust bundle");
  const authority = verifiedResolutionAuthority(bundle, context.sessionDir);
  const graph = validateCritiqueResolutionGraph(bundle.claims as AnyRecord[], run.state.subject, authority.events, context.projectRoot, authority.verified);
  if (!graph.valid) throw new BuilderBuildRunInputError("flow_run.lifecycle_authority", graph.errors.join("; "));
}

function gateCanPassWithoutNewEvidence(run: BuilderFlowRunResult, gate: FlowGate & { id: string }): boolean {
  const expectations = expectationsForGate(gate, run.config) as FlowExpectation[];
  // Evaluate at the actual current instant, not Flow's fallback default of
  // `state.updated_at` (which only advances on a recorded transition, not on
  // every evidence attachment). Flow 5.0 fails closed on any claim/event
  // timestamped after its evaluation clock (flow-gates.ts
  // reconciliationForClaim); using a stale `state.updated_at` here could make
  // this pre-check under-report readiness (return false when a real
  // evaluateRun — which does use a live clock — would pass), silently
  // skipping the sync's real evaluate call below and leaving the run stuck.
  const outcome = evaluateGate(run.definition, run.state, run.manifest, gate.id, run.config, new Date().toISOString());
  return outcome.status === "pass"
    && (typeof outcome.accepted_exception_id === "string" || expectations.every((expectation) => !expectation.required));
}

function assertRunSubjectBinding(run: BuilderFlowRunResult, subject: string): void {
  if (run.state.subject !== subject) {
    throw new BuilderBuildRunInputError("flow_run.state.subject", "must match the selected Work Item");
  }
  if (isRecord(run.state.params)
    && Object.prototype.hasOwnProperty.call(run.state.params, "subject")
    && run.state.params.subject !== subject) {
    throw new BuilderBuildRunInputError("flow_run.state.params.subject", "must match the selected Work Item");
  }
  if (run.correlation.status === "present") {
    const workItem = run.correlation.envelope.identities.work_item;
    if (workItem.status !== "present" || workItem.value !== subject) {
      throw new BuilderBuildRunInputError("flow_run.state.params.run_correlation.identities.work_item", "must match the selected Work Item");
    }
  }
}

/**
 * `origin` says where `intent` came from: a caller ("caller") or the re-derivation of an already
 * issued action ("issued"). The two differ only for a pinned run, whose caller supplies no title or
 * body while its issued action carries the fixed adoption intent below.
 */
async function currentPublishChangeAction(context: SessionContext, intent: PublishChangeOperationIntent, origin: "caller" | "issued"): Promise<IssuedPublishChangeAction> {
  return (await currentPublishChangeOperation(context, intent, origin)).action;
}

/**
 * The action plus, for a pinned run, the clean Git snapshot at the pinned head that this derivation
 * proved (null for every other run).
 */
async function currentPublishChangeOperation(
  context: SessionContext,
  intent: PublishChangeOperationIntent,
  origin: "caller" | "issued",
): Promise<{ action: IssuedPublishChangeAction; pinnedWorkspace: AnyRecord | null }> {
  const sidecarSnapshot = readSidecarSnapshot(context);
  const subject = workflowSubject(sidecarSnapshot.state);
  const run = await loadBuilderFlowRun({ cwd: context.projectRoot, runId: context.slug });
  assertRunSubjectBinding(run, subject);
  const gates = openGatesForResult(run);
  if (run.state.status !== "active" || gates.length !== 1) throw new BuilderBuildRunInputError("publish-change", "requires exactly one active canonical gate");
  const sourceHead = pinnedRunSourceHead(run.startDefinition, run.state);
  const { intent: canonicalIntent, pinnedWorkspace } = sourceHead === null
    ? { intent: openChangeIntent(intent), pinnedWorkspace: null }
    : adoptedChangeIntent(intent, origin, sourceHead, run.definitionId, run.state, context.projectRoot);
  const envelope = deriveBuilderGateActionEnvelope({ sessionDir: context.sessionDir, projectRoot: context.projectRoot, run, definition: JSON.parse(fs.readFileSync(path.join(run.dir, "definition.json"), "utf8")) as AnyRecord });
  const operation = envelope.public_interfaces.mutations.find((mutation): mutation is Extract<GateActionEnvelope["public_interfaces"]["mutations"][number], { interface: "operation" }> => mutation.interface === "operation" && mutation.operation === "publish-change");
  if (!operation || operation.expectation_id !== "pull-request-opened" || operation.protocol.availability.status !== "configured") {
    throw new BuilderBuildRunInputError("publish-change", "requires the configured canonical publish-change operation at pull-request-opened");
  }
  const effective = resolveEffectiveChangeProviderSettings(
    context.projectRoot,
    path.join(context.projectRoot, "context", "settings", "change-provider-settings.json"),
  );
  if (effective.status !== "configured" || !effective.provider || typeof effective.provider !== "object") {
    throw new BuilderBuildRunInputError("publish-change.provider", "is not configured for this project");
  }
  const assignment = readLocalAssignmentStatus(context.artifactRoot, context.slug);
  const actor = resolveCurrentAssignmentActor();
  if (!assignment.record || assignment.record.status !== "claimed" || (assignment.record.actor_key ?? assignment.assignee) !== actor.actorKey) {
    throw new BuilderBuildRunInputError("publish-change.assignment", "is no longer held by the current actor");
  }
  return { action: issuePublishChangeAction({ binding: operation.binding, provider: effective.provider as any, assignment_actor: actor.actorKey, intent: canonicalIntent }), pinnedWorkspace };
}

// ─── #1415 slice 2: adopting an existing pull request ───────────────────────────────────────
//
// A run pinned to a source head reviews a change that already exists, so its publish-change step
// adopts that change's open pull request instead of opening one. The adoption intent is a fixed
// value: it identifies the action (its digest feeds action_id) and is never sent to or compared
// with the provider, because the pull request's title and body are not this run's to set.

const ADOPTED_CHANGE_TITLE = "Adopt the existing pull request at the pinned source head";
const ADOPTED_CHANGE_BODY = "This run adopts an existing pull request; it does not set or compare its title or body.";
const PRE_EXISTING_IMPLEMENTATION_CLAIM_TYPE = "builder.existing-change.pre-existing-implementation";

function openChangeIntent(intent: PublishChangeOperationIntent): PublishChangeIntent {
  if (typeof intent.title !== "string" || typeof intent.body !== "string") {
    throw new BuilderBuildRunInputError("publish-change.intent", "requires a title and body to open a change");
  }
  return { ...intent, title: intent.title, body: intent.body };
}

function adoptedChangeIntent(
  intent: PublishChangeOperationIntent,
  origin: "caller" | "issued",
  sourceHead: string,
  definitionId: string,
  state: FlowRunState,
  projectRoot: string,
): { intent: PublishChangeIntent; pinnedWorkspace: AnyRecord } {
  const supplied = intent.title !== undefined || intent.body !== undefined || intent.draft !== undefined;
  const reissued = origin === "issued" && intent.title === ADOPTED_CHANGE_TITLE && intent.body === ADOPTED_CHANGE_BODY && intent.draft === undefined;
  if (origin === "caller" ? supplied : !reissued) {
    throw new BuilderBuildRunInputError("publish-change.intent", `${definitionId} adopts the existing pull request at its pinned source head and never opens one, so it takes no title, body, or draft flag; remove --title, --body, and --draft`);
  }
  if (intent.head_sha.toLowerCase() !== sourceHead) {
    throw new BuilderBuildRunInputError("publish-change.intent.head_sha", `${intent.head_sha} is not the source head ${sourceHead} this ${definitionId} run was started at; it adopts a pull request only at that commit`);
  }
  assertPinnedSourceHead([], state, projectRoot);
  const pinnedWorkspace = assertCleanPinnedWorkspace(projectRoot, sourceHead, definitionId);
  return {
    intent: { title: ADOPTED_CHANGE_TITLE, body: ADOPTED_CHANGE_BODY, base_ref: intent.base_ref, head_ref: intent.head_ref, head_sha: intent.head_sha },
    pinnedWorkspace,
  };
}

/** The clean Git worktree at the pinned head, or a refusal naming why it is not one. */
function assertCleanPinnedWorkspace(projectRoot: string, sourceHead: string, definitionId: string): AnyRecord {
  const captured = captureCurrentGitWorkspaceSnapshot(projectRoot);
  if (captured.snapshot === null || captured.snapshot.head_sha !== sourceHead || captured.snapshot.worktree_clean !== true) {
    const why = captured.error !== null ? `cannot be captured (${captured.error})` : captured.snapshot === null ? "cannot be captured" : captured.snapshot.head_sha !== sourceHead ? `is at ${String(captured.snapshot.head_sha)}` : "has uncommitted or untracked changes";
    throw new BuilderBuildRunInputError("publish-change.workspace", `the Git worktree ${why}; ${definitionId} adopts its pull request only from a clean worktree at its pinned source head ${sourceHead}`);
  }
  return captured.snapshot;
}

/**
 * Commit-phase half of adoption for a pinned run: the adopted pull request must be the one the run's
 * pre-existing-implementation claim names as its provider record. The head, refs, and open state are
 * already bound by the provider and the authenticated observation to the action, whose head
 * adoptedChangeIntent required to be the pinned head.
 */
async function assertAdoptedChangeIsNamed(context: SessionContext, observation: AuthenticatedPublishChangeObservation): Promise<void> {
  const run = await loadBuilderFlowRun({ cwd: context.projectRoot, runId: context.slug });
  const named = preExistingChangeProviderUrls(run);
  const adopted = normalizedUrl(observation.change_ref.url);
  if (named.length !== 1 || adopted === null || named[0] !== adopted) {
    const recorded = named.length === 0 ? "names no provider record" : named.length === 1 ? `names ${named[0]}` : `names ${named.length} different provider records`;
    throw new BuilderBuildRunInputError("publish-change.observation.change_ref.url", `the adopted pull request ${observation.change_ref.url} must be the one this run's pre-existing-implementation claim names as its provider record, and that claim ${recorded}`);
  }
}

/**
 * Provider-record URLs on the live pre-existing-implementation claims that satisfied the gate
 * declaring that claim type. Read from the canonical Flow manifest, not the mutable session bundle.
 */
function preExistingChangeProviderUrls(run: BuilderFlowRunResult): string[] {
  const definition = run.definition as AnyRecord;
  const gateIds = new Set(Object.entries(isRecord(definition.gates) ? definition.gates as AnyRecord : {})
    .filter(([, gate]) => isRecord(gate) && Array.isArray(gate.expects) && gate.expects.some((expectation: unknown) =>
      isRecord(expectation) && isRecord(expectation.bundle_claim) && expectation.bundle_claim.claimType === PRE_EXISTING_IMPLEMENTATION_CLAIM_TYPE))
    .map(([id]) => id));
  const urls = new Set<string>();
  for (const entry of manifestEvidence(run.manifest)) {
    if (!gateIds.has(String(entry.gate_id)) || typeof entry.superseded_by === "string") continue;
    const claims = isRecord(entry.bundle) && Array.isArray(entry.bundle.claims) ? entry.bundle.claims : [];
    for (const claim of claims) {
      if (!isRecord(claim) || claim.claimType !== PRE_EXISTING_IMPLEMENTATION_CLAIM_TYPE || claim.value !== "pass" || claim.producerStatus === "superseded") continue;
      const metadata = isRecord(claim.metadata) ? claim.metadata : null;
      if (!metadata || typeof metadata.superseded_by === "string" || !Array.isArray(metadata.artifact_refs)) continue;
      for (const ref of metadata.artifact_refs) {
        if (!isRecord(ref) || ref.kind !== "provider" || typeof ref.url !== "string") continue;
        const url = normalizedUrl(ref.url);
        urls.add(url ?? ref.url);
      }
    }
  }
  return [...urls];
}

function normalizedUrl(value: string): string | null {
  try {
    const url = new URL(value);
    return url.protocol === "https:" ? url.href : null;
  } catch {
    return null;
  }
}

function persistPublishChangeResult(
  context: SessionContext,
  action: IssuedPublishChangeAction,
  observation: AuthenticatedPublishChangeObservation,
): { file: string; sha256: string } {
  const file = path.join(context.sessionDir, "publish-change.result.json");
  const payload = Buffer.from(`${JSON.stringify({ ...observation, operation_action_id: action.action_id }, null, 2)}\n`);
  if (payload.byteLength > 65_536) throw new BuilderBuildRunInputError("publish-change.result", "exceeds the 65,536 byte operation bound");
  const existing = readPublishChangeResultBytes(context);
  if (existing) {
    if (existing.equals(payload)) return { file, sha256: createHash("sha256").update(existing).digest("hex") };
    // The existing regular file is an untrusted recovery hint, not authority.
    // At this point the current action has been revalidated under the subject
    // lock and the provider has been freshly authenticated and observed. This
    // permits safe recovery from an interrupted attempt, a prior gate visit, or
    // forged regular bytes without allowing the old file to select the result.
    // Unsafe paths (including symlinks) were already rejected by the bounded
    // no-follow read above.
    const temporary = path.join(context.sessionDir, `.publish-change.result-${randomBytes(16).toString("hex")}.tmp`);
    const descriptor = fs.openSync(temporary, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW, 0o600);
    try {
      fs.writeFileSync(descriptor, payload);
      fs.fsyncSync(descriptor);
    } finally {
      fs.closeSync(descriptor);
    }
    try {
      fs.renameSync(temporary, file);
    } finally {
      fs.rmSync(temporary, { force: true });
    }
    assertSafeFile(file, context.sessionDir, "publish-change.result.json");
    return { file, sha256: createHash("sha256").update(payload).digest("hex") };
  }
  const descriptor = fs.openSync(file, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW, 0o600);
  try {
    fs.writeFileSync(descriptor, payload);
    fs.fsyncSync(descriptor);
  } finally {
    fs.closeSync(descriptor);
  }
  assertSafeFile(file, context.sessionDir, "publish-change.result.json");
  return { file, sha256: createHash("sha256").update(payload).digest("hex") };
}

function readPublishChangeResultBytes(context: SessionContext): Buffer | null {
  const result = path.join(context.sessionDir, "publish-change.result.json");
  if (!pathExistsNoFollow(result)) return null;
  assertSafeFile(result, context.sessionDir, "publish-change.result.json");
  const descriptor = fs.openSync(result, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try {
    const stat = fs.fstatSync(descriptor);
    if (!stat.isFile()) throw new BuilderBuildRunInputError("publish-change.result", "must be a regular file");
    if (stat.size > 65_536) throw new BuilderBuildRunInputError("publish-change.result", "exceeds the 65,536 byte operation bound");
    return fs.readFileSync(descriptor);
  } finally {
    fs.closeSync(descriptor);
  }
}

/** A retry must re-observe the provider, but observation timestamps naturally differ. */
function sameObservedPublishChangeResult(existing: Buffer, current: Buffer, actionId: string): boolean {
  try {
    const left = JSON.parse(existing.toString("utf8")) as AnyRecord;
    const right = JSON.parse(current.toString("utf8")) as AnyRecord;
    if (left.operation_action_id !== actionId || right.operation_action_id !== actionId) return false;
    delete left.observed_at;
    delete right.observed_at;
    return isDeepStrictEqual(left, right);
  } catch {
    return false;
  }
}

function publishChangeEvidenceCarriesDigest(entry: AnyRecord, digest: string): boolean {
  if (!isRecord(entry.bundle) || !Array.isArray(entry.bundle.claims)) return false;
  return entry.bundle.claims.some((claim: unknown) => {
    if (!isRecord(claim) || !isRecord(claim.metadata) || !Array.isArray(claim.metadata.artifact_refs)) return false;
    return claim.metadata.artifact_refs.some((ref: unknown) => isRecord(ref)
      && ref.kind === "provider"
      && typeof ref.sha256 === "string"
      && ref.sha256.toLowerCase() === digest);
  });
}

async function recoverCommittedPublishChange(
  context: SessionContext,
  action: IssuedPublishChangeAction,
  observation: AuthenticatedPublishChangeObservation,
): Promise<CompletePublishChangeOperationResult | null> {
  const bytes = readPublishChangeResultBytes(context);
  if (!bytes) return null;
  const resultDigest = createHash("sha256").update(bytes).digest("hex");
  const currentBytes = Buffer.from(`${JSON.stringify({ ...observation, operation_action_id: action.action_id }, null, 2)}\n`);
  if (!sameObservedPublishChangeResult(bytes, currentBytes, action.action_id)) return null;
  const run = await loadBuilderFlowRun({ cwd: context.projectRoot, runId: context.slug });
  const attached = manifestEvidence(run.manifest).some((entry) => entry.gate_id === action.binding.gate_ids[0]
    && Array.isArray(entry.expectation_ids) && entry.expectation_ids.length === 1 && entry.expectation_ids[0] === "pull-request-opened"
    && isRecord(entry.bundle) && Array.isArray(entry.bundle.claims)
    && publishChangeEvidenceCarriesDigest(entry, resultDigest)
    && entry.bundle.claims.some((claim: unknown) => isRecord(claim)
      && claim.fieldOrBehavior === `Authenticated publish-change operation ${action.action_id} observed ${observation.change_ref.state} provider record ${observation.change_ref.provider_record_id}`));
  if (!attached) return null;
  const sidecarSnapshot = readSidecarSnapshot(context);
  const { projection, gateActionEnvelope, progressSnapshot } = projectFlowRun(context, run, sidecarSnapshot.state);
  writeProjection(context, projection, sidecarSnapshot.raw, "publish-change recovery projection");
  return {
    sessionDir: context.sessionDir,
    projectRoot: context.projectRoot,
    run,
    projection,
    gateActionEnvelope,
    progressSnapshot,
    attached: false,
    action,
    observation,
  };
}

/**
 * Flow 5.0 removed the `authorityTrace` attachEvidence option (opaque, unscoped
 * metadata); the replacement is a validated, claim-scoped `authorityTrace` record
 * embedded directly in the attached TrustBundle (Hachure `authorityTrace` array —
 * see @kontourai/surface schemas/trust-bundle.schema.json). This ref format is the
 * read side's (hasCommittedPublishChangeRecoveryReceipt, merge-change.ts
 * resultDigestClaimedByCanonicalRun) authoritative binding between a persisted
 * evidence entry and the specific publish-change action_id that produced it.
 */
export function publishChangeAuthorityRef(actionId: string): string {
  return `publish-change-operation-authority:${actionId}`;
}

async function writePublishChangeEvidence(
  context: SessionContext,
  action: IssuedPublishChangeAction,
  observation: AuthenticatedPublishChangeObservation,
  resultSha256: string,
  pinnedWorkspace: AnyRecord | null,
): Promise<{ file: string; sha256: string }> {
  const file = path.join(context.sessionDir, `.publish-change.evidence-${randomBytes(16).toString("hex")}.json`);
  const timestamp = observation.observed_at;
  const checkId = `publish-change-${action.action_id}`;
  const check = {
    id: checkId,
    kind: "external",
    status: "pass",
    summary: `Authenticated publish-change operation ${action.action_id} observed ${observation.change_ref.state} provider record ${observation.change_ref.provider_record_id}`,
    _gate_claim_expectation_id: "pull-request-opened",
    _gate_claim_identity_version: 2,
    _gate_claim_recorded_at: timestamp,
    _producer: "publish-change-operation-authority",
    _recorded_by: action.assignment_actor,
    artifact_refs: [{ kind: "provider", url: observation.change_ref.url, summary: `Authenticated ${observation.provider.kind} observation by ${observation.provider_actor}`, sha256: resultSha256 }],
    // #1415 slice 2: a pinned run's adoption claim carries the clean worktree it was observed in,
    // like every other claim such a run accepts.
    ...(pinnedWorkspace ? { _verification_workspace_snapshot: pinnedWorkspace } : {}),
  };
  const bundle = await buildTrustBundle(
    context.slug,
    timestamp,
    [check],
    [],
    [],
    [],
    context.artifactRoot,
    action.assignment_actor,
    { flowId: action.binding.definition_id, stepId: action.binding.step_id },
  );
  if (!bundle) throw new BuilderBuildRunInputError("publish-change", "could not build the required operation-bound trust bundle");
  const boundClaim = Array.isArray(bundle.claims)
    ? (bundle.claims as AnyRecord[]).find((claim) => claim && claim.subjectId === `${context.slug}/${checkId}`)
    : undefined;
  if (!boundClaim || typeof boundClaim.id !== "string" || typeof boundClaim.subjectType !== "string" || typeof boundClaim.subjectId !== "string") {
    throw new BuilderBuildRunInputError("publish-change", "operation-bound trust bundle did not produce the expected claim to scope the authority trace to");
  }
  bundle.authorityTrace = [{
    id: `authority.publish-change.${action.action_id}`,
    subject: { subjectType: boundClaim.subjectType, subjectId: boundClaim.subjectId },
    actorRef: "flow-agents/publish-change-operation-authority",
    authorityType: "system",
    authorityRef: publishChangeAuthorityRef(action.action_id),
    sourceRef: "publish-change-operation-authority",
    observedAt: timestamp,
    claimIds: [boundClaim.id],
  }];
  const validation = await validateTrustBundle(bundle);
  if (validation.available && !validation.valid) throw new BuilderBuildRunInputError("publish-change", `operation-bound trust bundle is invalid: ${validation.errors.join("; ")}`);
  const bytes = Buffer.from(`${JSON.stringify(bundle, null, 2)}\n`);
  if (bytes.byteLength > 65_536) throw new BuilderBuildRunInputError("publish-change", "operation-bound evidence exceeds the 65,536 byte bound");
  const descriptor = fs.openSync(file, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW, 0o600);
  try {
    fs.writeFileSync(descriptor, bytes);
    fs.fsyncSync(descriptor);
  } finally {
    fs.closeSync(descriptor);
  }
  assertSafeFile(file, context.sessionDir, "publish-change temporary evidence");
  return { file, sha256: createHash("sha256").update(bytes).digest("hex") };
}

function removeTemporaryFile(file: string): void {
  try {
    const stat = fs.lstatSync(file);
    if (stat.isSymbolicLink() || !stat.isFile()) throw new BuilderBuildRunInputError("publish-change temporary evidence", "was replaced before cleanup");
    fs.unlinkSync(file);
  } catch (error) {
    if (isRecord(error) && error.code === "ENOENT") return;
    throw error;
  }
}

function resolveSessionContext(sessionDirInput: string): SessionContext {
  const sessionDir = path.resolve(sessionDirInput);
  const artifactRoot = path.dirname(sessionDir);
  const kontouraiRoot = path.dirname(artifactRoot);
  if (path.basename(artifactRoot) !== "flow-agents" || path.basename(kontouraiRoot) !== ".kontourai") {
    throw new BuilderBuildRunInputError("sessionDir", "must be .kontourai/flow-agents/<slug>");
  }
  assertSafeDirectory(sessionDir, artifactRoot, "sessionDir");
  const slug = path.basename(sessionDir);
  if (!slug || slug === "." || slug === "..") {
    throw new BuilderBuildRunInputError("sessionDir", "must name a session");
  }
  const stateFile = path.join(sessionDir, "state.json");
  if (!fs.existsSync(stateFile)) {
    throw new BuilderBuildRunInputError("sessionDir", "must contain state.json");
  }
  assertSafeFile(stateFile, sessionDir, "state.json");
  return {
    sessionDir,
    artifactRoot,
    projectRoot: path.dirname(kontouraiRoot),
    slug,
    stateFile,
    bundleFile: path.join(sessionDir, "trust.bundle"),
  };
}

function readSidecarSnapshot(context: SessionContext): SidecarSnapshot {
  assertSafeFile(context.stateFile, context.sessionDir, "state.json");
  const raw = fs.readFileSync(context.stateFile, "utf8");
  const value = JSON.parse(raw);
  if (!isRecord(value) || value.task_slug !== context.slug) {
    throw new BuilderBuildRunInputError("sessionDir", "state.json task_slug must match the session directory");
  }
  return { state: value, raw };
}

function workflowSubject(state: AnyRecord): string {
  const refs = state.work_item_refs;
  if (!Array.isArray(refs)
    || refs.length !== 1
    || typeof refs[0] !== "string"
    || refs[0].trim().length === 0) {
    throw new BuilderBuildRunInputError("state.work_item_refs", "must contain exactly one selected Work Item for builder.build");
  }
  return refs[0]!;
}

/**
 * The flow a session starts when neither the caller nor the session names one: the flow a kit
 * declares as its kit.json `default_flow`. Refuses, naming why, rather than falling back to any
 * flow when no single runnable default is declared.
 */
function defaultSessionFlowId(projectRoot: string): BuilderFlowId {
  const resolution = resolveDefaultFlow(projectRoot, "startBuilderFlowSession", "flowId");
  if (resolution.refusal !== undefined) throw new BuilderBuildRunInputError("flowId", resolution.refusal);
  return resolution.flow;
}

/**
 * The flow a resumed session is already bound to, as recorded in the sidecar projection.
 *
 * #1336: this used to be a two-value allowlist, so resuming a run of any OTHER kit-declared flow
 * fell through to the `builder.build` default and then failed the identity check below against its
 * own canonical run. The projection is agent-writable, which is why it was an allowlist at all —
 * but the property that makes a value trustworthy is not "it is one of two names", it is "the
 * canonical run runtime can bind it", which `isCanonicalRunFlowId` derives from what the declaring
 * kit supplies. A wrong guess remains harmless: the loaded run's own `definitionId` is the
 * authority, and a mismatch is refused rather than adopted.
 */
function persistedFlowId(state: AnyRecord, cwd: string): BuilderFlowId | null {
  const flowRun = isRecord(state.flow_run) ? state.flow_run : null;
  const flowId = flowRun?.definition_id;
  return typeof flowId === "string" && flowId.length > 0 && isCanonicalRunFlowId(flowId, cwd) ? flowId : null;
}

/**
 * The gates the run must act on now.
 *
 * #1335: this used to be `openGates` verbatim, which answers only "what does the cursor's own step
 * gate". A flow may declare gateless sequencing passthroughs, and a cursor resting on one made this
 * return nothing — which every caller below reads as "this run is unadvanceable". The derivation
 * now looks forward across those passthroughs to the first step that actually gates something, so
 * the answer is the gate the run is working toward rather than an accident of where the cursor
 * happens to be parked. Flows that gate every step are unaffected: the forward walk is only reached
 * when the cursor's own step declares no gate.
 */
function openGatesForResult(run: BuilderFlowRunResult): Array<FlowGate & { id: string }> {
  return actionableOpenGates(run.definition, run.state) as Array<FlowGate & { id: string }>;
}

/**
 * #1302 freshness turnstile, enforced at the canonical evaluation seam. Independent review of the
 * first version (a check only in the public `workflow evidence` wrapper) found two BLOCKING
 * bypasses: a sidecar `record-gate-claim` followed by ANY synchronization advanced the cursor
 * without the wrapper ever running, and the wrapper's early check was a TOCTOU — an evidence
 * command could move the workspace between check and evaluation. Every advancement path converges
 * HERE, and this runs at evaluation time, after evidence commands have executed.
 *
 * Advancement is WITHHELD (return false + NOTICE), never thrown: a throw during sync would wedge
 * every status/projection call for a run holding a stale sidecar-recorded pass claim — the #1164
 * failure shape. The cursor simply stays at the declaring gate until verification is re-recorded;
 * the public wrapper's pre-flight check remains for a loud early refusal.
 */
export type GateFreshnessCompletionVerifier = typeof verifyProvisionalDeliveryLifecycleCompletion;

/**
 * The verifier is a PER-CALL parameter defaulting to production, never module state: an earlier
 * revision exposed a setter here and independent review correctly flagged it as a shipped ambient
 * enforcement kill-switch (one preloaded call would disable the authority boundary for every
 * subsequent synchronization in the process). Hermetic tests pass their authority's verifier
 * explicitly at their own call sites, mirroring how the delivery path itself injects authority.
 */
export function gateAdvancementFreshnessSatisfied(
  gate: unknown,
  sessionDir: string,
  projectRoot: string,
  verifyCompletion: GateFreshnessCompletionVerifier = verifyProvisionalDeliveryLifecycleCompletion,
): boolean {
  if (!isRecord(gate) || gate.requires_current_verification !== true) return true;
  try {
    // The delivery-tolerant form, not the raw predicate: provisional publication necessarily
    // adds the session's own delivery/<slug>/ commit BEFORE CI readiness can be recorded, and
    // the raw snapshot-equality predicate would deadlock that legitimate ordering. This accepts
    // exactly one hash-bound provisional delivery atop the verified base and nothing else —
    // the same narrow continuation terminal publication uses.
    assertTerminalDeliveryWorkspaceEvidenceWithAuthorityVerifier(
      sessionDir, projectRoot, path.basename(sessionDir), verifyCompletion,
    );
    return true;
  } catch (error) {
    process.stderr.write(`[flow-agents] NOTICE: ${String(gate.id ?? "gate")} advancement withheld (requires_current_verification): ${error instanceof Error ? error.message : String(error)}\n`);
    return false;
  }
}

// ─── Gate policies derived from what the gate declares ─────────────────────────────────────
//
// Three engine policies used to be keyed on Builder's gate ids and claim types. Each is now
// derived from the evaluated gate's own declaration, so any kit that declares the same thing gets
// the same policy, and a kit that does not declare it never does. The expectation ids below are
// engine role vocabulary (already read by flowSelectsWorkItem and the evidence writers), not a
// kit's names; the gate ids and claim types come from the declaring flow definition.

/** Expectation id the engine reads as Work Item selection (see flowSelectsWorkItem). */
const WORK_SELECTION_EXPECTATION_ID = "selected-work";
/** Expectation id the engine reads as command-backed test evidence subject to verified-tests trust. */
const TESTS_EVIDENCE_EXPECTATION_ID = "tests-evidence";

/**
 * Claim types this gate declares for the expectation playing `role`. Every matching expectation
 * is read, required or optional: an optional tests expectation still lets a passing tests claim
 * through, so it must not escape the trust check. A role expectation that names no claim type is
 * refused rather than read as "declares nothing", which would silently drop the policy.
 */
function declaredRoleClaimTypes(gate: FlowGate, expectations: readonly FlowExpectation[], role: string): ReadonlySet<string> {
  const claimTypes = new Set<string>();
  for (const expectation of expectations) {
    if (expectation.id !== role) continue;
    const claimType = isRecord(expectation.bundle_claim) ? expectation.bundle_claim.claimType : undefined;
    if (typeof claimType !== "string" || claimType.length === 0) {
      throw new BuilderBuildRunInputError(
        "definition.gates.expects.bundle_claim.claimType",
        `gate ${String((gate as AnyRecord).id ?? "<unknown>")} declares expectation ${role} without a bundle_claim claimType`,
      );
    }
    claimTypes.add(claimType);
  }
  return claimTypes;
}

/**
 * True when a failed claim at this gate must name its route reason. The gate declares at least
 * one route-back reason and no `default` route, so Flow's routeTargetForReason has no declared
 * destination for a reason-less failure (it would fall back to the gate's own step). A gate with
 * no route map, or an empty one, keeps reason-less failed evidence pending instead.
 */
export function gateRequiresFailureRouteReason(gate: unknown): boolean {
  if (!isRecord(gate) || !isRecord(gate.on_route_back)) return false;
  const routes = gate.on_route_back;
  if (typeof routes.default === "string" && routes.default.length > 0) return false;
  return Object.entries(routes).some(([reason, target]) => reason !== "default" && typeof target === "string" && target.length > 0);
}

export async function bundleGateEvidence(
  bundle: unknown,
  gate: FlowGate,
  state: FlowRunState,
  subject: string,
  projectRoot: string,
  sessionDir: string,
  manifest: AnyRecord[],
  config: JsonObject,
  gateFreshnessCompletionVerifier?: GateFreshnessCompletionVerifier,
): Promise<{ failed: boolean; routeReason: string | null; expectationIds: string[]; visitEnteredAt: number } | null> {
  if (!isRecord(bundle) || !Array.isArray(bundle.claims)) return null;
  const expectations = expectationsForGate(gate, config) as FlowExpectation[];
  const visit = currentGateVisit(state, String((gate as AnyRecord).step));
  const enteredAt = visit.enteredAt;
  const synchronizedAt = Date.now();
  const maxClockSkewMs = 30_000;
  // The initial-visit acquisition allowance belongs to the claim this gate declares for Work Item
  // selection (the same `selected-work` role flowSelectsWorkItem reads), not to any one kit's claim
  // type: selection evidence is written right after the run starts and may predate its updated_at.
  const workSelectionClaimTypes = declaredRoleClaimTypes(gate, expectations, WORK_SELECTION_EXPECTATION_ID);
  const priorVisitClaimIds = new Set<string>();
  const priorVisitEvidenceIds = new Set<string>();
  for (const entry of manifest) {
    if (entry.gate_id !== String((gate as AnyRecord).id)) continue;
    const claims = isRecord(entry.bundle) && Array.isArray(entry.bundle.claims) ? entry.bundle.claims : [];
    for (const historical of claims) {
      if (isRecord(historical) && typeof historical.id === "string") priorVisitClaimIds.add(historical.id);
    }
    const evidence = isRecord(entry.bundle) && Array.isArray(entry.bundle.evidence) ? entry.bundle.evidence : [];
    for (const historical of evidence) {
      if (isRecord(historical) && typeof historical.id === "string") priorVisitEvidenceIds.add(historical.id);
    }
  }
  const claimIsCurrent = (claim: AnyRecord): boolean => {
    if (typeof claim.id !== "string" || priorVisitClaimIds.has(claim.id)) return false;
    const timestamps: number[] = [];
    const createdAt = parseTimestamp(claim.createdAt);
    if (createdAt !== null) timestamps.push(createdAt);
    if (Array.isArray((bundle as AnyRecord).evidence)) for (const evidence of (bundle as AnyRecord).evidence) {
      if (!isRecord(evidence) || evidence.claimId !== claim.id) continue;
      if (typeof evidence.id !== "string" || priorVisitEvidenceIds.has(evidence.id)) return false;
      const observedAt = parseTimestamp(evidence.observedAt);
      if (observedAt !== null) timestamps.push(observedAt);
    }
    const initialAcquisitionSkew = visit.initial && workSelectionClaimTypes.has(String(claim.claimType)) ? maxClockSkewMs : 0;
    return timestamps.some((timestamp) => timestamp >= enteredAt - initialAcquisitionSkew
      && timestamp <= synchronizedAt + maxClockSkewMs);
  };
  const relevant = bundle.claims.filter((claim: unknown): claim is AnyRecord => {
    if (!isRecord(claim)) return false;
    if (claim.producerStatus === "superseded") return false;
    const metadata = isRecord(claim.metadata) ? claim.metadata : null;
    if (metadata && typeof metadata.superseded_by === "string") return false;
    return expectations.some((expectation) => {
      const candidate = expectation.bundle_claim;
      return candidate
      && claimIsCurrent(claim)
      &&
      candidate.claimType === claim.claimType
      && (!candidate.subjectType || candidate.subjectType === claim.subjectType)
    });
  });
  const currentGateClaimsForTrust = mergeGateClaimsWithCritiqueHistory(relevant, bundle.claims, claimIsCurrent);
  if (relevant.length === 0) return null;
  if (relevant.some((claim) => workflowSubjectRef(claim) !== subject)) {
    throw new BuilderBuildRunInputError("evidence.claims.metadata.workflow_subject_ref", "must match the persisted run subject");
  }
  if (relevant.some((claim) => {
    const metadata = isRecord(claim.metadata) ? claim.metadata : null;
    if (!metadata) return true;
    if (metadata.origin === "check") return false;
    if (metadata.origin === "critique") {
      return claim.claimType !== "workflow.critique.review" || claim.subjectType !== "workflow-critique";
    }
    if (metadata.origin === "acceptance") {
      return claim.claimType !== "workflow.acceptance.criterion" || claim.subjectType !== "flow-step";
    }
    return true;
  })) {
    throw new BuilderBuildRunInputError("evidence.claims.metadata.origin", "must match a supported current-gate evidence producer type and subject");
  }
  const headBoundGateClaims = relevant.filter((claim) => {
    const metadata = isRecord(claim.metadata) ? claim.metadata : null;
    const gateClaim = metadata && isRecord(metadata.gate_claim) ? metadata.gate_claim : null;
    return gateClaim !== null || metadata?.origin === "check";
  });
  const executionEvidenceByClaimId = new Map<string, AnyRecord[]>();
  for (const evidence of Array.isArray(bundle.evidence) ? bundle.evidence : []) {
    if (!isRecord(evidence)
      || typeof evidence.claimId !== "string"
      || !isRecord(evidence.execution)
      || typeof evidence.execution.label !== "string"
      || evidence.execution.label.trim().length === 0) continue;
    const linked = executionEvidenceByClaimId.get(evidence.claimId) ?? [];
    linked.push(evidence);
    executionEvidenceByClaimId.set(evidence.claimId, linked);
  }
  assertPinnedSourceHead(relevant, state, projectRoot);
  const testsEvidenceClaimTypes = declaredRoleClaimTypes(gate, expectations, TESTS_EVIDENCE_EXPECTATION_ID);
  assertCurrentGateClaimFreshness(headBoundGateClaims, state, projectRoot, executionEvidenceByClaimId, testsEvidenceClaimTypes);
  const failed = relevant.some((claim) => claim.value === "fail" || claim.status === "disputed");
  // #1302: a PASSING claim at a gate declaring requires_current_verification may not advance the
  // cursor while review/verification evidence is stale — evaluated here, at the seam, after any
  // evidence commands ran. Failing claims stay attachable: they are the route-back repair path.
  if (!failed && !gateAdvancementFreshnessSatisfied(gate, sessionDir, projectRoot, gateFreshnessCompletionVerifier)) return null;
  const expectationIds = expectations.filter((expectation) => relevant.some((claim: AnyRecord) => {
    const selector = expectation.bundle_claim;
    return selector.claimType === claim.claimType && (!selector.subjectType || selector.subjectType === claim.subjectType);
  })).map((expectation) => expectation.id);
  const missingRequired = expectations.filter((expectation) => expectation.required && !expectationIds.includes(expectation.id));
  const routeReasons = [...new Set(relevant.flatMap((claim) => {
    const metadata = isRecord(claim.metadata) ? claim.metadata : null;
    const gateClaim = metadata && isRecord(metadata.gate_claim) ? metadata.gate_claim : null;
    return gateClaim && typeof gateClaim.route_reason === "string" ? [gateClaim.route_reason] : [];
  }))];
  if (routeReasons.length > 1) {
    throw new BuilderBuildRunInputError("evidence.claims.metadata.gate_claim.route_reason", "must agree across current-gate claims");
  }
  const routeReason = routeReasons[0] ?? null;
  if (failed && !routeReason) {
    if (gateRequiresFailureRouteReason(gate)) {
      throw new BuilderBuildRunInputError("evidence.claims.metadata.gate_claim.route_reason", "is required for failed current-gate evidence");
    }
    return null;
  }
  // Passing evidence waits for the complete expectation set. A failing
  // snapshot is complete only when a gate producer explicitly declares its
  // route reason; report-only disputed critique state remains pending.
  if (!failed && missingRequired.length > 0) return null;
  if (routeReason && !failed) {
    throw new BuilderBuildRunInputError("evidence.claims.metadata.gate_claim.route_reason", "requires failed current-gate evidence");
  }
  const routeMap = isRecord((gate as AnyRecord).on_route_back) ? (gate as AnyRecord).on_route_back : null;
  if (routeReason && (!routeMap || typeof routeMap[routeReason] !== "string")) {
    throw new BuilderBuildRunInputError("evidence.claims.metadata.gate_claim.route_reason", `is not declared by gate ${String((gate as AnyRecord).id ?? "<unknown>")}`);
  }
  if (relevant.some((claim) => testsEvidenceClaimTypes.has(String(claim.claimType)) && claim.value === "pass")) {
    const authority = verifiedResolutionAuthority(bundle as AnyRecord, sessionDir);
    // #1092: the declaring kit owns the reviewer-assurance policy; an unreadable declaration throws.
    const requiredReviewerAssurance = declaredCritiqueReviewerAssurance(state.definition_id, String((gate as AnyRecord).step), projectRoot);
    await assertVerifiedTestsTrust(currentGateClaimsForTrust, projectRoot, authority.events, authority.verified, testsEvidenceClaimTypes, requiredReviewerAssurance);
  }
  return { failed, routeReason, expectationIds, visitEnteredAt: enteredAt };
}

// ─── #1415: definition-declared source-head pin ─────────────────────────────────────────────
//
// A flow whose definition declares `source_binding: {"head": "pinned-at-start"}` reviews one
// exact commit that existed before the run. The definition declares the pin (and its digest
// covers it); the run persists the commit in `params.source_head` at start; every gate
// evaluation re-proves it. The rule lives here, in the shared runtime, because `workflow start`
// is not the only door that starts a run.

// definitionPinsSourceHead lives in builder-flow-run-adapter.ts so the gate-action envelope can
// derive adopt-only publish-change parameters from the same rule without an import cycle.
export { definitionPinsSourceHead };

/**
 * Start precondition for a pinned flow: `sourceHead` is a full lowercase commit SHA, equals the
 * trusted checked-out HEAD, and the Git worktree is clean. Returns the head to persist, or null
 * for a flow without the pin (which refuses any supplied head rather than ignoring it).
 */
export function assertSourceHeadStartable(definition: unknown, flowId: string, sourceHead: string | undefined, projectRoot: string): string | null {
  if (!definitionPinsSourceHead(definition)) {
    if (sourceHead !== undefined) {
      throw new BuilderBuildRunInputError("sourceHead", `--source-head is accepted only by a flow whose definition declares source_binding.head; ${flowId} does not`);
    }
    return null;
  }
  if (sourceHead === undefined || sourceHead === "") {
    throw new BuilderBuildRunInputError("sourceHead", `${flowId} pins the reviewed commit at start; pass --source-head <40-hex commit> naming the exact checked-out head under review`);
  }
  if (!isExactLowercaseCommitSha(sourceHead)) {
    throw new BuilderBuildRunInputError("sourceHead", `${JSON.stringify(sourceHead)} must be a full 40-character lowercase hexadecimal commit SHA`);
  }
  let head: string;
  try {
    head = resolveTrustedLocalGitCommit(projectRoot, "HEAD");
  } catch (error) {
    throw new BuilderBuildRunInputError("sourceHead", `cannot resolve the trusted checked-out HEAD (${errorMessage(error)})`);
  }
  if (head !== sourceHead) {
    throw new BuilderBuildRunInputError("sourceHead", `${sourceHead} is not the checked-out HEAD ${head} of ${projectRoot}; check out the exact commit under review there, or pass --artifact-root <checkout>/.kontourai/flow-agents for the checkout that has it (a linked worktree defaults to the main checkout's store), before starting or resuming ${flowId}`);
  }
  let snapshot: Record<string, unknown>;
  try {
    snapshot = captureReviewWorkspaceSnapshot(projectRoot, []);
  } catch (error) {
    throw new BuilderBuildRunInputError("sourceHead", `cannot capture the Git worktree at ${sourceHead} (${errorMessage(error)})`);
  }
  if (!isValidGitWorktreeSnapshot(snapshot) || snapshot.head_sha !== sourceHead) {
    throw new BuilderBuildRunInputError("sourceHead", `${flowId} requires a Git worktree checked out at ${sourceHead}`);
  }
  if (snapshot.worktree_clean !== true) {
    const dirty = dirtyWorktreePaths(projectRoot);
    // Paths are caller-controlled bytes: quote each so a newline, comma, or terminal escape in a
    // filename cannot forge or garble the refusal.
    const shown = dirty.length === 0 ? "" : ` (${dirty.slice(0, 5).map(quoteDisplayPath).join(", ")}${dirty.length > 5 ? `, and ${dirty.length - 5} more` : ""})`;
    const gitignoreHint = `${dirty.includes(".kontourai/.gitignore") ? " An untracked .kontourai/.gitignore (written by flow-agents init) counts too." : ""}${dirty.some((file) => file.startsWith("delivery/")) ? " Untracked workflow publish-delivery output under delivery/ counts too." : ""}`;
    // Committing an ignore rule would change the head under review, so the local exclude file is
    // the primary remedy.
    throw new BuilderBuildRunInputError("sourceHead", `the Git worktree at ${sourceHead} has uncommitted or untracked changes${shown}; ${flowId} reviews exactly the committed head, so remove them, or ignore workflow output locally by appending .kontourai/ and delivery/ to the exclude file at "$(git rev-parse --git-path info/exclude)" (create its directory first if missing), which does not change the reviewed head and is shared by all worktrees of the repository (commit an ignore rule only if the repository wants it anyway).${gitignoreHint}`);
  }
  return sourceHead;
}

/**
 * A path quoted for display: JSON escaping covers C0 controls, quotes, and backslashes; DEL, C1
 * controls (e.g. U+009B, a one-byte CSI), and bidi/format characters (e.g. U+202E) are escaped
 * too, so a filename cannot reorder or restyle the surrounding text.
 */
function quoteDisplayPath(file: string): string {
  return JSON.stringify(file).replace(/[\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069]/gu,
    (character) => `\\u${character.charCodeAt(0).toString(16).padStart(4, "0")}`);
}

/** Changed and untracked paths, for a dirty-tree refusal message only. Never an authorization input. */
function dirtyWorktreePaths(projectRoot: string): string[] {
  try {
    const entries = String(execTrustedGitSync(projectRoot, ["status", "--porcelain=v1", "-z", "--untracked-files=all"])).split("\0");
    const paths: string[] = [];
    for (let index = 0; index < entries.length; index += 1) {
      const entry = entries[index]!;
      if (entry.length < 4) continue;
      paths.push(entry.slice(3));
      // A rename or copy is followed by its source path as a separate entry.
      if (entry[0] === "R" || entry[0] === "C") index += 1;
    }
    return paths;
  } catch {
    return [];
  }
}

/**
 * Observe mode: the trusted HEAD at start, for a flow whose definition declares
 * `source_binding: {"base": "recorded-at-start"}`; null for any other flow. Unlike the head pin,
 * the worktree may be dirty and HEAD keeps moving afterwards. Only the scope base is fixed, so
 * work done before the first Stop still shows up in `git diff <base>`.
 */
export function recordableSourceBase(definition: unknown, flowId: string, projectRoot: string): string | null {
  if (!definitionRecordsSourceBase(definition)) return null;
  try {
    return resolveTrustedLocalGitCommit(projectRoot, "HEAD");
  } catch (error) {
    throw new BuilderBuildRunInputError("sourceBase", `${flowId} records the base commit at start, but the trusted HEAD of ${projectRoot} cannot be resolved (${errorMessage(error)}); start it inside a Git worktree with at least one commit`);
  }
}

/** The base commit an observe run was started at, or null for a flow without the base binding. */
export function recordedRunSourceBase(definition: unknown, state: FlowRunState): string | null {
  const params = isRecord(state.params) ? state.params : {};
  const present = Object.prototype.hasOwnProperty.call(params, "source_base");
  if (!definitionRecordsSourceBase(definition)) {
    if (present) throw new BuilderBuildRunInputError("flow_run.state.params.source_base", "is present but the run's start definition declares no base source_binding");
    return null;
  }
  if (!isExactLowercaseCommitSha(params.source_base)) {
    throw new BuilderBuildRunInputError("flow_run.state.params.source_base", "must be the 40-hex commit the observe run was started at");
  }
  return params.source_base;
}

/** The head a pinned run was started at, or null for an unpinned run. Definition and run must agree. */
export function pinnedRunSourceHead(definition: unknown, state: FlowRunState): string | null {
  const params = isRecord(state.params) ? state.params : {};
  const present = Object.prototype.hasOwnProperty.call(params, "source_head");
  if (!definitionPinsSourceHead(definition)) {
    if (present) throw new BuilderBuildRunInputError("flow_run.state.params.source_head", "is present but the run's start definition declares no source_binding");
    return null;
  }
  if (!isExactLowercaseCommitSha(params.source_head)) {
    throw new BuilderBuildRunInputError("flow_run.state.params.source_head", "must be the 40-hex commit the pinned run was started at");
  }
  return params.source_head;
}

/**
 * Gate-evaluation half of the pin. For a run carrying `params.source_head`: the trusted HEAD must
 * still be that commit, and every non-failing claim that carries a Git workspace snapshot must
 * have been observed in a clean worktree at that commit, and one that carries no snapshot at all is
 * refused (acceptance criteria excepted, see below). The second clause covers claims that
 * no command backs: `assertCurrentGateClaimFreshness` lets those through on a matching Flow head
 * alone, without consulting their snapshot. Failing claims stay recordable: a defect blocks the
 * run wherever it was observed.
 */
function assertPinnedSourceHead(claims: AnyRecord[], state: FlowRunState, projectRoot: string): void {
  const params = isRecord(state.params) ? state.params : null;
  if (!params || !Object.prototype.hasOwnProperty.call(params, "source_head")) return;
  const sourceHead = params.source_head;
  if (!isExactLowercaseCommitSha(sourceHead)) {
    throw new BuilderBuildRunInputError("flow_run.state.params.source_head", "must be the 40-hex commit the pinned run was started at");
  }
  let head: string;
  try {
    head = resolveTrustedLocalGitCommit(projectRoot, "HEAD");
  } catch (error) {
    throw new BuilderBuildRunInputError("flow_run.state.params.source_head", `cannot resolve the trusted checked-out HEAD to compare with the pinned source head ${sourceHead} (${errorMessage(error)})`);
  }
  if (head !== sourceHead) {
    throw new BuilderBuildRunInputError("flow_run.state.params.source_head", `this run is pinned to source head ${sourceHead}, but the checked-out HEAD is ${head}; evidence about another commit cannot satisfy it. A new head needs a new run.`);
  }
  for (const claim of claims) {
    if (claim.value === "fail" || claim.status === "disputed") continue;
    const claimId = typeof claim.id === "string" ? claim.id : "<unknown>";
    const snapshot = gateClaimWorkspaceSnapshot(claim);
    if (snapshot === null) {
      // An acceptance criterion carries no snapshot of its own: the writer produces it only with a
      // passing command-backed tests-evidence claim, which this loop checks and the gate requires.
      if (isRecord(claim.metadata) && claim.metadata.origin === "acceptance") continue;
      throw new BuilderBuildRunInputError("evidence.claims.metadata.verification_workspace_snapshot", `claim '${claimId}' carries no Git workspace snapshot: the writer could not capture the worktree when it was recorded (for example an assume-unchanged or skip-worktree index entry). This run accepts only evidence observed in a clean, ordinary worktree at its pinned source head ${sourceHead}; restore one and re-record it.`);
    }
    if (snapshot.head_sha !== sourceHead || snapshot.worktree_clean !== true) {
      const observed = `${String(snapshot.head_sha)}${snapshot.worktree_clean === true ? "" : " in a dirty worktree"}`;
      throw new BuilderBuildRunInputError("evidence.claims.metadata.verification_workspace_snapshot", `claim '${claimId}' was observed at ${observed}; this run accepts only evidence observed in a clean worktree at its pinned source head ${sourceHead}. Clean the worktree and re-record it.`);
    }
  }
}

const GATE_CLAIM_HEAD_FIELD = "evidence.claims.metadata.gate_claim.flow_run_head";
const GATE_CLAIM_STALE_REASON = "must match the canonical Flow state authorized when the gate claim was recorded";

/**
 * #1170 (PR1): freshness for current-gate claims whose subject is repository content.
 *
 * `flow_run_head` is `sha256(canonicalJson(run.state))` — a hash of workflow *position*, not of
 * the code the claim is about. Requiring every current-gate claim to carry the head that is
 * canonical *right now* made any intervening state mutation terminal, which is the mechanism
 * behind #1164 (a sidecar `record-evidence` write at `verify` permanently rejects every later
 * public `workflow evidence` write).
 *
 * The predicate is now per-claim rather than cross-claim:
 *
 * - Recorded head equals the current head → current (unchanged fast path; healthy runs never
 *   capture a workspace snapshot and see zero behavior change).
 * - Otherwise the claim may re-establish freshness with the binding that actually describes its
 *   subject: a Git workspace snapshot (HEAD sha + tracked diff + untracked bytes) that still
 *   deep-equals a freshly captured snapshot of the current tree. A stamped
 *   `gate_claim.step_id` must additionally name the step the run is on now.
 * - Head mismatch and snapshot mismatch → hard stale, naming the claim, its recorded head and
 *   the current head (#1164 ask 1).
 * - No head and no snapshot → hard stale with a re-record remedy. This deliberately does not
 *   loosen anything for unstamped, snapshot-less checks (#270 anti-smuggling posture).
 *
 * Cross-visit replay of an old pass claim over a byte-identical tree is blocked upstream, not
 * here: every claim reaching this function already passed `claimIsCurrent`, which requires a
 * claim/evidence timestamp inside the *current* visit window of this gate's step and excludes
 * every claim id already shipped in a prior visit's manifest entry. That is why a plain
 * `record-evidence` check — which carries no `gate_claim` at all, and therefore no `step_id`
 * (workflow-sidecar.ts stamps `gate_claim` only when an expectation id is supplied) — is still
 * step-bound: the visit window is the binding. Where a `step_id` *is* stamped it is checked, as
 * a consistency assertion over the frozen typing.
 *
 * Only `kind: "git-worktree"` snapshots are accepted. A `reviewed-files` snapshot digests a
 * writer-declared file list, so honoring it here would let a claim carry an empty list and
 * declare itself permanently current.
 */
function assertCurrentGateClaimFreshness(headBoundGateClaims: AnyRecord[], state: FlowRunState, projectRoot: string, executionEvidenceByClaimId: ReadonlyMap<string, readonly AnyRecord[]>, testsEvidenceClaimTypes: ReadonlySet<string>): void {
  if (headBoundGateClaims.length === 0) return;
  const currentHead = flowRunHead(state);
  const currentStep = state.current_step;
  let trustedCurrentCommit: string | null = null;
  let currentWorkspace: { snapshot: AnyRecord | null; error: string | null } | null = null;
  for (const claim of headBoundGateClaims) {
    const claimId = typeof claim.id === "string" ? claim.id : "<unknown>";
    const metadata = isRecord(claim.metadata) ? claim.metadata : null;
    const gateClaim = metadata && isRecord(metadata.gate_claim) ? metadata.gate_claim : null;
    const recordedHead = gateClaim && typeof gateClaim.flow_run_head === "string" ? gateClaim.flow_run_head : null;
    const observedCommands = metadata && Array.isArray(metadata.observed_commands) ? metadata.observed_commands : [];
    const linkedExecution = executionEvidenceByClaimId.get(claimId) ?? [];
    const commandReferences = commandEvidenceReferences(metadata);
    const hasCommandReference = hasCommandEvidenceReference(metadata);
    // Only a passing claim can satisfy a gate. Failed, disputed, and
    // not-verified observations remain auditable route-back evidence even when
    // their capture-time Git provenance is unavailable or dirty. A passing
    // tests-evidence claim is command-backed by contract even if an older or
    // malformed record omitted its observation array, so it cannot evade this
    // check through a matching Flow head.
    const commandBacked = testsEvidenceClaimTypes.has(String(claim.claimType))
      || claim.claimType === "workflow.check.command"
      || observedCommands.length > 0
      || hasCommandReference
      || metadata?.check_kind === "command"
      || linkedExecution.length > 0;
    const requiresObservationProvenance = claim.value === "pass" && commandBacked;
    // Claims with no command observation retain the #1170 Flow-head fast path.
    // They cannot establish a verified test gate; command-backed passing claims
    // receive revision-bound provenance and are validated on the same Flow head.
    if (!requiresObservationProvenance && recordedHead === currentHead) continue;
    const recordedHeadText = recordedHead === null ? "no recorded head" : `recorded head ${recordedHead}`;
    const recordedSnapshot = gateClaimWorkspaceSnapshot(claim);
    if (recordedSnapshot === null) {
      if (requiresObservationProvenance) {
        throw new BuilderBuildRunInputError("evidence.claims.metadata.verification_workspace_snapshot", `claim '${claimId}' cannot contribute to a passing gate without its clean Git-worktree observation snapshot. Re-record this check after the command completes.`);
      }
      throw new BuilderBuildRunInputError(GATE_CLAIM_HEAD_FIELD, `${GATE_CLAIM_STALE_REASON}: claim '${claimId}' carries ${recordedHeadText} and no Git workspace snapshot, so it cannot be reconciled against current head ${currentHead}. Re-record this check at the current head (public: flow-agents workflow evidence; sidecar: workflow:sidecar record-gate-claim).`);
    }
    if (requiresObservationProvenance && recordedSnapshot.worktree_clean !== true) {
      throw new BuilderBuildRunInputError("evidence.claims.metadata.verification_workspace_snapshot.worktree_clean", `claim '${claimId}' was observed in a dirty Git worktree and is provisional. Clean the worktree and re-record this check.`);
    }
    if (requiresObservationProvenance && !isExactLowercaseCommitSha(recordedSnapshot.head_sha)) {
      throw new BuilderBuildRunInputError("evidence.claims.metadata.verification_workspace_snapshot.head_sha", `claim '${claimId}' has malformed observed_at_commit '${String(recordedSnapshot.head_sha)}'. Re-record this check from a trusted Git worktree.`);
    }
    if (requiresObservationProvenance) {
      assertPassingCommandObservationProvenance(claimId, observedCommands, recordedSnapshot, linkedExecution, commandReferences, hasCommandReference);
      if (trustedCurrentCommit === null) {
        try {
          trustedCurrentCommit = resolveTrustedLocalGitCommit(projectRoot, "HEAD");
        } catch (error) {
          throw new BuilderBuildRunInputError("evidence.claims.metadata.verification_workspace_snapshot.head_sha", `cannot establish a trusted current Git HEAD for passing gate evidence (${errorMessage(error)}). Re-record this check in a complete local Git worktree.`);
        }
      }
      assertObservationAncestor(claimId, recordedSnapshot.head_sha, trustedCurrentCommit, projectRoot);
    }
    currentWorkspace ??= captureCurrentGitWorkspaceSnapshot(projectRoot);
    const recordedStep = gateClaim && typeof gateClaim.step_id === "string" ? gateClaim.step_id : null;
    const treeUnchanged = currentWorkspace.snapshot !== null && isDeepStrictEqual(recordedSnapshot, currentWorkspace.snapshot);
    if (requiresObservationProvenance && currentWorkspace.snapshot !== null && currentWorkspace.snapshot.worktree_clean !== true) {
      throw new BuilderBuildRunInputError("evidence.claims.metadata.verification_workspace_snapshot.worktree_clean", `the current Git worktree is dirty, so clean observation evidence for claim '${claimId}' cannot satisfy this gate. Clean the worktree and re-record this check.`);
    }
    const stepMatches = recordedStep === null || recordedStep === currentStep;
    // Flow position equality used to bypass repository-state checks entirely. It
    // is not evidence that a command observation is bound to this tree, so the
    // exact snapshot comparison and trusted ancestry above always run first.
    // A command observation remains step-bound even when its Flow run head is
    // current. The no-observation fast path above preserves #1170 behavior for
    // older non-confirming claims; it cannot waive visit/step freshness for a
    // claim that could satisfy a verified gate.
    if (treeUnchanged && stepMatches) continue;
    const detail = treeUnchanged
      ? `its workspace snapshot still matches the current tree, but it was recorded at step '${recordedStep}' rather than the current step '${currentStep}'`
      : currentWorkspace.error !== null
        ? `the current Git workspace snapshot could not be captured (${currentWorkspace.error})`
        : "its recorded Git workspace snapshot no longer matches the current tree";
    throw new BuilderBuildRunInputError(GATE_CLAIM_HEAD_FIELD, `${GATE_CLAIM_STALE_REASON}: claim '${claimId}' carries ${recordedHeadText}, the current head is ${currentHead}, and ${detail}. Re-record this check at the current head.`);
  }
}

function commandEvidenceReferences(metadata: AnyRecord | null): string[] {
  return Array.isArray(metadata?.artifact_refs)
    ? metadata.artifact_refs.flatMap((reference: unknown) => isRecord(reference)
      && reference.kind === "command"
      && typeof reference.excerpt === "string"
      && reference.excerpt.trim().length > 0
        ? [reference.excerpt.trim()]
        : [])
    : [];
}

function hasCommandEvidenceReference(metadata: AnyRecord | null): boolean {
  return Array.isArray(metadata?.artifact_refs)
    && metadata.artifact_refs.some((reference: unknown) => isRecord(reference) && reference.kind === "command");
}

function assertPassingCommandObservationProvenance(claimId: string, observedCommands: unknown[], snapshot: AnyRecord, linkedExecution: readonly AnyRecord[], commandReferences: readonly string[], hasCommandReference: boolean): void {
  if (observedCommands.length === 0) {
    throw new BuilderBuildRunInputError("evidence.claims.metadata.observed_commands", `passing command-backed claim '${claimId}' has no captured command observation. Re-record the command through the canonical writer.`);
  }
  const observedLabels: string[] = [];
  for (const observation of observedCommands) {
    if (!isRecord(observation)
      || typeof observation.command !== "string"
      || observation.command.length === 0
      || observation.exit_code !== 0
      || typeof observation.output_sha256 !== "string"
      || !/^[a-f0-9]{64}$/u.test(observation.output_sha256)
      || !isExactLowercaseCommitSha(observation.observed_at_commit)
      || observation.observed_at_commit !== snapshot.head_sha
      || observation.worktree_clean !== true
      || !isValidGitWorktreeSnapshot(observation.verification_workspace_snapshot)
      || observation.verification_workspace_snapshot.worktree_clean !== true
      || !isDeepStrictEqual(observation.verification_workspace_snapshot, snapshot)) {
      throw new BuilderBuildRunInputError("evidence.claims.metadata.observed_commands", `passing command-backed claim '${claimId}' must carry clean observation-time Git provenance matching its verification workspace snapshot. Re-run the command and re-record the result.`);
    }
    observedLabels.push(observation.command);
  }
  if (linkedExecution.length > 0) {
    const labels = linkedExecution.map((evidence) => isRecord(evidence.execution) && typeof evidence.execution.label === "string" ? evidence.execution.label.trim() : "");
    if (linkedExecution.some((evidence) => !isRecord(evidence.execution)
      || evidence.passing !== true
      || evidence.execution.isError !== false
      || evidence.execution.exitCode !== 0)
      || labels.length !== observedLabels.length
      || labels.some((label, index) => label.length === 0 || label !== observedLabels[index])) {
      throw new BuilderBuildRunInputError("evidence.evidence.execution", `passing command-backed claim '${claimId}' must bind every linked execution label, in order and multiplicity, to a successful captured command observation. Re-run and re-record the command evidence.`);
    }
  }
  if (linkedExecution.length === 0) {
    throw new BuilderBuildRunInputError("evidence.evidence.execution", `passing command-backed claim '${claimId}' has no linked execution evidence. Re-run and re-record the command through the canonical writer.`);
  }
  if (hasCommandReference && commandReferences.length === 0) {
    throw new BuilderBuildRunInputError("evidence.claims.metadata.artifact_refs", `passing command-backed claim '${claimId}' has an unbindable command evidence ref. Supply the exact runnable command text and re-record the observed command evidence.`);
  }
  if (commandReferences.length > 0) {
    const labels = linkedExecution.map((evidence) => (evidence.execution as AnyRecord).label as string);
    if (commandReferences.length !== labels.length || commandReferences.some((command, index) => command !== labels[index])) {
      throw new BuilderBuildRunInputError("evidence.claims.metadata.artifact_refs", `passing command-backed claim '${claimId}' must bind command evidence refs, linked execution labels, and captured observations in the same order and multiplicity. Re-run and re-record the command evidence.`);
    }
  }
}

/**
 * The snapshot a claim may re-establish freshness against.
 *
 * `metadata.verification_workspace_snapshot` is the general channel. `review_target.
 * workspace_snapshot` is accepted ONLY for a genuinely critique-origin claim: that field is a
 * critique's own review binding (`workflow-sidecar.ts` recordCritique), and honoring it on any
 * claim that merely carries a `review_target`-shaped blob would let a non-critique producer
 * supply its own freshness anchor under a field nothing else on this path validates.
 *
 * The discriminator is the (origin, claimType, subjectType) tuple rather than `origin` alone.
 * `origin` on its own is a writer-supplied string; the tuple is not, because `bundleGateEvidence`
 * has already rejected any relevant claim whose `origin: "critique"` is not backed by
 * `claimType: "workflow.critique.review"` + `subjectType: "workflow-critique"` (the producer-type
 * validation above, covered by the existing "cannot bypass head binding by impersonating exempt
 * producer origins" test). Re-asserting the tuple here keeps this helper correct on its own terms
 * rather than dependent on caller ordering. It is the narrowest signal available at this layer:
 * the critique hash chain (`critique_record_hash`) is equally writer-computed and is validated
 * downstream by `validateCritiqueResolutionGraph`, not here.
 *
 * Note on reachability: the sidecar never stamps `metadata.gate_claim` onto a critique claim
 * (`workflow-sidecar.ts` critMeta), so a critique-origin claim is not head-bound today and this
 * branch is currently unreachable in production. It is retained deliberately — #1170's PR2
 * broadens gate-claim capture, at which point critiques become head-bound and this is the only
 * snapshot they carry. Gated now so it cannot arrive ungated later.
 */
function gateClaimWorkspaceSnapshot(claim: AnyRecord): AnyRecord | null {
  const metadata = isRecord(claim.metadata) ? claim.metadata : null;
  if (!metadata) return null;
  if (isValidGitWorktreeSnapshot(metadata.verification_workspace_snapshot)) return metadata.verification_workspace_snapshot;
  if (!isCritiqueOriginClaim(claim, metadata)) return null;
  const reviewTarget = isRecord(metadata.review_target) ? metadata.review_target : null;
  if (reviewTarget && isValidGitWorktreeSnapshot(reviewTarget.workspace_snapshot)) return reviewTarget.workspace_snapshot;
  return null;
}

function isCritiqueOriginClaim(claim: AnyRecord, metadata: AnyRecord): boolean {
  return metadata.origin === "critique"
    && claim.claimType === "workflow.critique.review"
    && claim.subjectType === "workflow-critique";
}

function isValidGitWorktreeSnapshot(value: unknown): value is AnyRecord {
  return isRecord(value)
    && isGitWorktreeSnapshot(value)
    && typeof value.digest === "string"
    && typeof value.head_sha === "string";
}

function captureCurrentGitWorkspaceSnapshot(projectRoot: string): { snapshot: AnyRecord | null; error: string | null } {
  try {
    const snapshot = captureReviewWorkspaceSnapshot(projectRoot, []);
    return { snapshot: isValidGitWorktreeSnapshot(snapshot) ? snapshot : null, error: null };
  } catch (error) {
    return { snapshot: null, error: error instanceof Error ? error.message : String(error) };
  }
}

function assertObservationAncestor(claimId: string, observedCommit: string, currentCommit: string, projectRoot: string): void {
  try {
    assertTrustedGitAncestor(projectRoot, observedCommit, currentCommit);
  } catch (error) {
    const exitStatus = isRecord(error) && typeof error.status === "number" ? error.status : null;
    if (exitStatus === 1) {
      throw new BuilderBuildRunInputError("evidence.claims.metadata.observed_commands.observed_at_commit", `claim '${claimId}' was observed at ${observedCommit}, which is not an ancestor of trusted current HEAD ${currentCommit}. Re-run the check against the current revision.`);
    }
    throw new BuilderBuildRunInputError("evidence.claims.metadata.observed_commands.observed_at_commit", `could not prove that claim '${claimId}' observed commit ${observedCommit} is an ancestor of trusted current HEAD ${currentCommit} (${errorMessage(error)}). Git history may be shallow or missing; fetch the required history and re-record this check.`);
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function mergeGateClaimsWithCritiqueHistory(
  relevant: AnyRecord[],
  bundleClaims: unknown[],
  claimIsCurrent: (claim: AnyRecord) => boolean,
): AnyRecord[] {
  const relevantById = new Map(relevant.filter(isRecord).map((claim) => [String(claim.id), claim]));
  const critiqueByHash = new Map<string, AnyRecord>();
  for (const claim of bundleClaims) {
    if (!isRecord(claim) || !isRecord(claim.metadata) || claim.metadata.origin !== "critique") continue;
    if (typeof claim.metadata.critique_record_hash === "string") critiqueByHash.set(claim.metadata.critique_record_hash, claim);
  }
  // A same-reviewer recheck can be current while the critique it supersedes predates the
  // current gate visit. Project the authenticated predecessor closure as audit history so the
  // resolution validator sees the writer-issued chain rather than an invalid sequence suffix.
  // Missing or forged links are deliberately not repaired here: graph validation reports the
  // first unresolved sequence/hash edge and continues to fail closed.
  const requiredCritiqueHashes = new Set<string>();
  const pendingCritiqueHashes = relevant.filter((claim) => isRecord(claim.metadata) && claim.metadata.origin === "critique")
    .map((claim) => String(claim.metadata.critique_record_hash ?? ""))
    .filter(Boolean);
  while (pendingCritiqueHashes.length > 0) {
    const hash = pendingCritiqueHashes.pop()!;
    if (requiredCritiqueHashes.has(hash)) continue;
    requiredCritiqueHashes.add(hash);
    const claim = critiqueByHash.get(hash);
    const predecessor = isRecord(claim?.metadata) ? claim.metadata.critique_predecessor_hash : null;
    if (typeof predecessor === "string" && predecessor !== CRITIQUE_CHAIN_GENESIS) pendingCritiqueHashes.push(predecessor);
  }
  const merged: AnyRecord[] = [];
  const seen = new Set<string>();
  const seenCritiques = new Set<string>();
  for (const claim of bundleClaims) {
    if (!isRecord(claim)) continue;
    const id = String(claim.id);
    const metadata = isRecord(claim.metadata) ? claim.metadata : null;
    if (metadata?.origin === "critique" && (claimIsCurrent(claim) || requiredCritiqueHashes.has(String(metadata.critique_record_hash)))) {
      const recordId = String(metadata.critique_record_id);
      if (!seenCritiques.has(recordId)) merged.push(claim);
      seenCritiques.add(recordId);
      seen.add(id);
      continue;
    }
    const selected = relevantById.get(id) ?? null;
    if (!selected || seen.has(id)) continue;
    merged.push(selected);
    seen.add(id);
  }
  for (const claim of relevant) {
    const id = String(claim.id);
    if (!seen.has(id)) merged.push(claim);
  }
  return merged;
}

/**
 * Canonical boundary for the current visit to a Flow step.
 *
 * This is intentionally exported only from the internal runtime module so
 * orchestration code can bind receipts to Flow's persisted transition history
 * without reconstructing that history itself.
 */
export interface CurrentGateVisit {
  enteredAt: number;
  initial: boolean;
}

export function currentGateVisit(state: FlowRunState, step: string): CurrentGateVisit {
  let enteredAt: number | null = null;
  for (const transition of state.transitions ?? []) {
    if (transition.to_step !== step) continue;
    const parsed = parseTimestamp(transition.at);
    if (parsed === null) {
      throw new BuilderBuildRunInputError("flow_run.state.transitions.at", "must establish the current gate visit boundary");
    }
    enteredAt = parsed;
  }
  const initial = parseTimestamp(state.updated_at);
  if (enteredAt !== null) return { enteredAt, initial: false };
  if (initial !== null) return { enteredAt: initial, initial: true };
  throw new BuilderBuildRunInputError("flow_run.state.updated_at", "must establish the current gate visit boundary");
}

function parseTimestamp(value: unknown): number | null {
  if (typeof value !== "string") return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function timestampAtOrAfter(value: unknown, boundary: number): boolean {
  const parsed = parseTimestamp(value);
  return parsed !== null && parsed >= boundary;
}

function verifiedResolutionAuthority(bundle: AnyRecord, sessionDir: string): { events: AnyRecord[]; verified: boolean } {
  const eventsFile = path.join(sessionDir, "lifecycle-authority.resolution-events.json");
  if (!fs.existsSync(eventsFile)) return { events: [], verified: false };
  assertSafeFile(eventsFile, sessionDir, "lifecycle-authority.resolution-events.json");
  const payload = JSON.parse(fs.readFileSync(eventsFile, "utf8"));
  const events = isRecord(payload) && Array.isArray(payload.events) ? payload.events as AnyRecord[] : [];
  const completionFile = path.join(sessionDir, "lifecycle-authority.completion.json");
  assertSafeFile(completionFile, sessionDir, "lifecycle-authority.completion.json");
  const completion = verifyLifecycleAuthorityCompletion(JSON.parse(fs.readFileSync(completionFile, "utf8")));
  if (!lifecycleAuthorityCompletionBindsExactState(completion, path.basename(sessionDir), bundle, events)) {
    throw new BuilderBuildRunInputError("evidence.critique.authority_completion", "must bind the exact resolved critique graph and session");
  }
  return { events, verified: true };
}

async function assertVerifiedTestsTrust(currentGateClaims: AnyRecord[], projectRoot: string, resolutionEvents: AnyRecord[], externalCompletionVerified: boolean, testsEvidenceClaimTypes: ReadonlySet<string>, requiredReviewerAssurance: ReviewerAssuranceLevel | null): Promise<void> {
  const testClaims = currentGateClaims.filter((claim): claim is AnyRecord => isRecord(claim)
    && testsEvidenceClaimTypes.has(String(claim.claimType))
    && claim.value === "pass"
    && isRecord(claim.metadata)
    && isRecord(claim.metadata.gate_claim)
    && claim.metadata.gate_claim.expectation_id === TESTS_EVIDENCE_EXPECTATION_ID);
  if (testClaims.length === 0) throw new BuilderBuildRunInputError("evidence.tests", "is missing a passing tests-evidence claim");
  // A route-back starts a new gate visit and therefore a new critique generation. Historical
  // reviewer slices remain in the bundle and manifest for audit, but only critiques acquired
  // during this visit describe the implementation snapshot currently being verified. Within a
  // visit every live reviewer slice still participates, so changing reviewers cannot bury a
  // disputed finding.
  const graph = validateCritiqueResolutionGraph(currentGateClaims, typeof testClaims[0]?.metadata?.workflow_subject_ref === "string" ? testClaims[0].metadata.workflow_subject_ref : undefined, resolutionEvents, projectRoot, externalCompletionVerified);
  if (!graph.valid) throw new BuilderBuildRunInputError("evidence.critique.resolution_graph", graph.errors.join("; "));
  const liveRecordIds = new Set(graph.live.map((record) => record.critique_record_id));
  const liveCritiques = currentGateClaims.filter((claim): claim is AnyRecord => isRecord(claim)
    && isRecord(claim.metadata)
    && claim.metadata.origin === "critique"
    && liveRecordIds.has(claim.metadata.critique_record_id));
  // Two distinguishable causes, two different remedies. Naming the unmet state without the
  // transition leaves a correct caller with retry as its only move — measured across 12 eval arms:
  // 81 refusals, 32% of them repeats of a reason already hit in the same run (#1281).
  if (liveCritiques.length === 0) {
    throw new BuilderBuildRunInputError(
      "evidence.critique",
      "a passing tests-evidence claim requires a current clean critique, and this gate visit has none. "
        + "Record one with `workflow critique` from a separate reviewer runtime session (its own runtime "
        + "session id, FLOW_AGENTS_ACTOR unset); relabelling the implementing process is not independent "
        + "review, and without a reviewer runtime the review stays NOT_VERIFIED. Note that a route-back "
        + "starts a new gate visit: critiques from a previous visit remain as audit history but do not "
        + "satisfy this one.",
    );
  }
  if (liveCritiques.some((claim) => !isSubstantivePassingCritique(claim))) {
    throw new BuilderBuildRunInputError(
      "evidence.critique",
      "a passing tests-evidence claim requires a current clean critique, and this gate visit has one that "
        + "is not a substantive pass. Address its open findings, then re-record with `workflow critique` "
        + "(re-recording under the same critique id supersedes the previous verdict).",
    );
  }
  const critiqueCandidates = await Promise.all(liveCritiques.map(async (claim) => {
    const artifacts = reviewedArtifacts(claim);
    try {
      assertReviewedWorkspaceSnapshot(claim, artifacts, projectRoot);
      await Promise.all(artifacts.map((artifact) => assertReviewedArtifactDigest(artifact, projectRoot)));
      return { current: { claim, artifacts }, staleError: null };
    } catch (error) {
      if (error instanceof BuilderBuildRunInputError && [
        "evidence.critique.review_target.workspace_snapshot.digest",
        "evidence.critique.review_target.workspace_snapshot.head_sha",
        "evidence.critique.review_target.artifacts.sha256",
      ].includes(error.field)) return { current: null, staleError: error };
      throw error;
    }
  }));
  const currentCritiques = critiqueCandidates.flatMap((candidate) => candidate.current ? [candidate.current] : []);
  if (currentCritiques.length === 0) {
    const artifactError = critiqueCandidates.find((candidate) =>
      candidate.staleError?.field === "evidence.critique.review_target.artifacts.sha256")?.staleError;
    if (artifactError) throw artifactError;
    throw new BuilderBuildRunInputError("evidence.critique", "a passing tests-evidence claim requires a clean critique of the current implementation workspace");
  }
  const implementationActors = new Set(testClaims.map((claim) => claim.metadata.recorded_by).filter((actor): actor is string => typeof actor === "string" && actor.length > 0));
  if (implementationActors.size !== 1 || currentCritiques.some(({ claim }) => typeof claim.metadata.reviewer !== "string" || implementationActors.has(claim.metadata.reviewer))) {
    throw new BuilderBuildRunInputError("evidence.critique.reviewer", "must identify a reviewer distinct from the tests-evidence implementation actor");
  }
  // #1092: a distinct reviewer NAME is not enough when the kit requires the identity to be
  // established by the runtime. The decision is computed from the recorded inputs (reviewer and
  // implementer session refs and how each was established), never from a stored label. A critique
  // recorded before those inputs were captured has none and fails.
  if (requiredReviewerAssurance) {
    const unmet = currentCritiques.find(({ claim }) => !reviewerAssuranceMeets(claim.metadata.reviewer_assurance, requiredReviewerAssurance));
    if (unmet) {
      throw new BuilderBuildRunInputError(
        "evidence.critique.reviewer_assurance",
        `requires ${requiredReviewerAssurance} reviewer identity outside the implementer's session; critique '${String(unmet.claim.metadata.critique_record_id)}' `
          + `has ${describeReviewerAssurance(unmet.claim.metadata.reviewer_assurance)}. A self_declared reviewer identity, such as a FLOW_AGENTS_ACTOR override or a sidecar --reviewer label, `
          + "does not establish independent review. Record the review from a separate reviewer runtime session, or leave it NOT_VERIFIED.",
      );
    }
  }
  const criteria = currentGateClaims.filter((claim): claim is AnyRecord => isRecord(claim) && isRecord(claim.metadata) && claim.metadata.origin === "acceptance");
  if (criteria.length === 0 || criteria.some((claim) => {
    const criterion = isRecord(claim.metadata.criterion) ? claim.metadata.criterion : null;
    return claim.value !== "pass" || !criterion || !Array.isArray(criterion.evidence_refs) || criterion.evidence_refs.length === 0;
  })) {
    throw new BuilderBuildRunInputError("evidence.acceptance", "a passing tests-evidence claim requires complete verified acceptance criteria");
  }
  for (const testClaim of testClaims) assertObservedTestsEvidence(testClaim, criteria);
}

function assertObservedTestsEvidence(testClaim: AnyRecord, criteria: AnyRecord[]): void {
  const observed = testClaim.metadata.observed_commands;
  if (!Array.isArray(observed) || observed.length === 0) {
    throw new BuilderBuildRunInputError("evidence.tests.observed_commands", "must contain successful command observations");
  }
  const observationSnapshot = gateClaimWorkspaceSnapshot(testClaim);
  if (observationSnapshot === null || observationSnapshot.worktree_clean !== true) {
    throw new BuilderBuildRunInputError("evidence.tests.observed_commands", "must be bound to a clean Git-worktree observation snapshot");
  }
  const commands = new Set<string>();
  for (const entry of observed) {
    if (!isRecord(entry) || typeof entry.command !== "string" || entry.exit_code !== 0 || !Number.isSafeInteger(entry.test_count) || Number(entry.test_count) <= 0 || typeof entry.output_sha256 !== "string" || !/^[a-f0-9]{64}$/u.test(entry.output_sha256) || !isExactLowercaseCommitSha(entry.observed_at_commit) || entry.worktree_clean !== true || entry.observed_at_commit !== observationSnapshot.head_sha || !isValidGitWorktreeSnapshot(entry.verification_workspace_snapshot) || entry.verification_workspace_snapshot.worktree_clean !== true || !isDeepStrictEqual(entry.verification_workspace_snapshot, observationSnapshot) || commands.has(entry.command)) {
      throw new BuilderBuildRunInputError("evidence.tests.observed_commands", "must contain unique clean command observations with exit_code 0, a positive executed-test count, SHA-256 output digests, and matching observation-time Git-worktree snapshots");
    }
    commands.add(entry.command);
  }
  const topRefs = Array.isArray(testClaim.metadata.artifact_refs) ? testClaim.metadata.artifact_refs : [];
  const topCommands = new Set(topRefs.flatMap((ref: unknown) => isRecord(ref) && ref.kind === "command" && typeof ref.excerpt === "string" ? [ref.excerpt.trim()] : []));
  if ([...commands].some((command) => !topCommands.has(command))) {
    throw new BuilderBuildRunInputError("evidence.tests.artifact_refs", "must reference every successful observed command exactly");
  }
  const criterionCommands = new Set<string>();
  for (const claim of criteria) {
    const criterion = claim.metadata.criterion as AnyRecord;
    const refs = Array.isArray(criterion.evidence_refs) ? criterion.evidence_refs : [];
    const matched = refs.flatMap((ref: unknown) => isRecord(ref) && ref.kind === "command" && typeof ref.excerpt === "string" && commands.has(ref.excerpt.trim()) ? [ref.excerpt.trim()] : []);
    if (matched.length === 0) throw new BuilderBuildRunInputError("evidence.acceptance.evidence_refs", `criterion ${String(criterion.id ?? claim.id)} must reference a successful observed command`);
    matched.forEach((command) => criterionCommands.add(command));
  }
  if ([...commands].some((command) => !criterionCommands.has(command))) {
    throw new BuilderBuildRunInputError("evidence.acceptance.evidence_refs", "must bind every successful observed command to at least one criterion");
  }
}

function isSubstantivePassingCritique(claim: AnyRecord): boolean {
  if (claim.value !== "pass" || claim.status !== "verified" || (Array.isArray(claim.metadata.findings) && claim.metadata.findings.some((finding: unknown) => isRecord(finding) && finding.status === "open"))) return false;
  const lanes = claim.metadata.lanes;
  return Array.isArray(lanes)
    && lanes.length > 0
    && lanes.every((lane) => isRecord(lane) && (lane.status === "pass" || lane.verdict === "pass"))
    && reviewedArtifacts(claim).length > 0;
}

function reviewedArtifacts(claim: AnyRecord): AnyRecord[] {
  const reviewTarget = isRecord(claim.metadata.review_target) ? claim.metadata.review_target : null;
  const artifacts = reviewTarget?.artifacts;
  if (!Array.isArray(artifacts) || artifacts.length === 0) return [];
  if (!artifacts.every((artifact) => isRecord(artifact) && typeof artifact.file === "string" && typeof artifact.sha256 === "string" && /^[a-f0-9]{64}$/i.test(artifact.sha256))) return [];
  return artifacts as AnyRecord[];
}

function assertReviewedWorkspaceSnapshot(claim: AnyRecord, artifacts: AnyRecord[], projectRoot: string): void {
  const reviewTarget = isRecord(claim.metadata.review_target) ? claim.metadata.review_target : null;
  const expected = reviewTarget?.workspace_snapshot;
  if (!isRecord(expected)) {
    throw new BuilderBuildRunInputError("evidence.critique.review_target.workspace_snapshot", "is required for a passing critique");
  }
  const current = captureReviewWorkspaceSnapshot(
    projectRoot,
    expected.kind === "reviewed-files"
      ? reviewedWorkspaceFiles(expected)
      : artifacts.map((artifact) => ({ file: artifact.file as string, sha256: artifact.sha256 as string })),
  );
  if (expected.version !== current.version || expected.kind !== current.kind || expected.algorithm !== current.algorithm) {
    throw new BuilderBuildRunInputError("evidence.critique.review_target.workspace_snapshot", "does not match the current workspace snapshot strategy");
  }
  if (expected.digest !== current.digest) {
    throw new BuilderBuildRunInputError("evidence.critique.review_target.workspace_snapshot.digest", "does not match the current implementation workspace");
  }
  if (current.kind === "git-worktree" && expected.head_sha !== current.head_sha) {
    throw new BuilderBuildRunInputError("evidence.critique.review_target.workspace_snapshot.head_sha", "does not match the current Git HEAD");
  }
  if (current.kind === "reviewed-files" && !isDeepStrictEqual(expected.files, current.files)) {
    throw new BuilderBuildRunInputError("evidence.critique.review_target.workspace_snapshot.files", "does not match the explicitly reviewed files");
  }
}

function reviewedWorkspaceFiles(snapshot: AnyRecord): Array<{ file: string; sha256: string }> {
  if (!Array.isArray(snapshot.files) || snapshot.files.length === 0
    || !snapshot.files.every((file) => isRecord(file) && typeof file.file === "string" && /^[a-f0-9]{64}$/i.test(String(file.sha256)))) {
    throw new BuilderBuildRunInputError("evidence.critique.review_target.workspace_snapshot.files", "must list explicitly reviewed files with SHA-256 digests");
  }
  const files = snapshot.files.map((file) => ({ file: file.file as string, sha256: file.sha256 as string })).sort((left, right) => left.file.localeCompare(right.file));
  if (new Set(files.map((file) => file.file)).size !== files.length) {
    throw new BuilderBuildRunInputError("evidence.critique.review_target.workspace_snapshot.files", "must not contain duplicate files");
  }
  return files;
}

async function assertReviewedArtifactDigest(artifact: AnyRecord, projectRoot: string): Promise<void> {
  try { assertReviewArtifactRole(projectRoot, artifact); }
  catch (error) {
    if (error instanceof ReviewControlDriftError) throw new BuilderBuildRunInputError("evidence.critique.review_target.artifacts.sha256", error.message);
    throw error;
  }
  const canonicalArtifact = safeReviewedArtifactPath(projectRoot, artifact.file);
  if (createHash("sha256").update(fs.readFileSync(canonicalArtifact)).digest("hex") !== artifact.sha256) {
    throw new BuilderBuildRunInputError("evidence.critique.review_target.artifacts.sha256", `does not match ${artifact.file}`);
  }
}

/** Revalidate the current substantive PASS represented by one persisted critique claim. */
export async function assertCurrentCritiqueClaim(claim: AnyRecord, projectRoot: string): Promise<void> {
  const metadata = isRecord(claim.metadata) ? claim.metadata : {};
  if (claim.value !== "pass" || claim.status !== "verified"
    || !Array.isArray(metadata.lanes) || metadata.lanes.length === 0 || metadata.lanes.some((lane: AnyRecord) => lane.status !== "pass")
    || (Array.isArray(metadata.findings) && metadata.findings.some((finding: AnyRecord) => finding.status === "open"))) {
    throw new BuilderBuildRunInputError("evidence.critique", "must remain a substantive current PASS");
  }
  const target = isRecord(metadata.review_target) ? metadata.review_target : {};
  const artifacts = Array.isArray(target.artifacts) ? target.artifacts : [];
  if (artifacts.length === 0) throw new BuilderBuildRunInputError("evidence.critique.review_target.artifacts", "must not be empty");
  await Promise.all(artifacts.map((artifact: AnyRecord) => assertReviewedArtifactDigest(artifact, projectRoot)));
  assertReviewedWorkspaceSnapshot({ metadata }, artifacts, projectRoot);
}

function safeReviewedArtifactPath(projectRoot: string, file: string): string {
  const canonicalRoot = fs.realpathSync(projectRoot);
  const candidate = path.resolve(canonicalRoot, file);
  const relative = path.relative(canonicalRoot, candidate);
  if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    throw new BuilderBuildRunInputError("evidence.critique.review_target.artifacts.file", "must resolve within the canonical project root");
  }
  let canonicalArtifact: string;
  try {
    canonicalArtifact = fs.realpathSync(candidate);
  } catch {
    throw new BuilderBuildRunInputError("evidence.critique.review_target.artifacts.file", `is missing: ${file}`);
  }
  const canonicalRelative = path.relative(canonicalRoot, canonicalArtifact);
  if (canonicalRelative === ".." || canonicalRelative.startsWith(`..${path.sep}`) || path.isAbsolute(canonicalRelative) || !fs.statSync(canonicalArtifact).isFile()) {
    throw new BuilderBuildRunInputError("evidence.critique.review_target.artifacts.file", "must be a regular file within the canonical project root");
  }
  return canonicalArtifact;
}

function stageTrustBundleSnapshot(context: SessionContext): TrustBundleSnapshot {
  assertSafeFile(context.bundleFile, context.sessionDir, "trust.bundle");
  const source = fs.openSync(context.bundleFile, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  let raw: Buffer;
  try {
    const stat = fs.fstatSync(source);
    if (!stat.isFile()) throw new BuilderBuildRunInputError("trust.bundle", "must be a regular file");
    raw = fs.readFileSync(source);
  } finally {
    fs.closeSync(source);
  }
  const directory = path.join(context.sessionDir, ".trust-bundle-snapshots");
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  assertSafeDirectory(directory, context.sessionDir, "trust.bundle snapshot directory");
  fs.chmodSync(directory, 0o700);
  const file = path.join(directory, `${randomBytes(16).toString("hex")}.json`);
  const descriptor = fs.openSync(file, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW, 0o600);
  try {
    fs.writeFileSync(descriptor, raw);
    fs.fsyncSync(descriptor);
  } finally {
    fs.closeSync(descriptor);
  }
  fs.chmodSync(file, 0o400);
  return { file, raw, sha256: createHash("sha256").update(raw).digest("hex") };
}

function removeTrustBundleSnapshot(snapshot: TrustBundleSnapshot): void {
  try {
    fs.unlinkSync(snapshot.file);
  } catch (error) {
    if (!isRecord(error) || error.code !== "ENOENT") throw error;
  }
  try {
    fs.rmdirSync(path.dirname(snapshot.file));
  } catch (error) {
    if (!isRecord(error) || (error.code !== "ENOENT" && error.code !== "ENOTEMPTY")) throw error;
  }
}

function workflowSubjectRef(claim: AnyRecord): string | null {
  const metadata = isRecord(claim.metadata) ? claim.metadata : null;
  return metadata && typeof metadata.workflow_subject_ref === "string"
    ? metadata.workflow_subject_ref
    : null;
}

function manifestEvidence(manifest: JsonObject): AnyRecord[] {
  return Array.isArray(manifest.evidence) ? manifest.evidence.filter(isRecord) : [];
}

function projectFlowRun(context: SessionContext, run: BuilderFlowRunResult, sidecar: AnyRecord): { projection: AnyRecord; gateActionEnvelope: GateActionEnvelope | null; progressSnapshot: GateActionProgressSnapshot } {
  const definition = run.definition;
  const gates = openGatesForResult(run);
  const complete = run.state.status === "completed";
  const paused = run.state.status === "paused";
  const canceled = run.state.status === "canceled";
  const needsDecision = run.state.status === "needs_decision";
  const failed = run.state.status === "failed";
  const progressSnapshot = deriveBuilderGateActionProgressSnapshot({
    sessionDir: context.sessionDir,
    projectRoot: context.projectRoot,
    run,
    definition: definition as AnyRecord,
  });
  const envelope = complete || paused || canceled || needsDecision || failed
    ? null
    : deriveBuilderGateActionEnvelope({
        sessionDir: context.sessionDir,
        projectRoot: context.projectRoot,
        run,
        definition: definition as AnyRecord,
      });
  // Flow 6 adds a Surface-specific reason beside its coarse gate diagnostic; name the next step.
  const rejectedEvidence = evidenceRejectionGuidance(run.state.gate_outcomes, gates.map((gate) => String(gate.id)));
  const action = envelope ? {
    skills: envelope.action.skills.map((skill) => skill.id),
    operations: envelope.action.operations,
  } : { skills: [], operations: [] };
  const required = gates.flatMap((gate) => (expectationsForGate(gate, run.config) as FlowExpectation[])
    .filter((expectation: FlowExpectation) => expectation.required)
    .map((expectation: FlowExpectation) => `${expectation.id} (${expectation.bundle_claim.claimType}/${expectation.bundle_claim.subjectType ?? "any"})`));
  const skills = action.skills;
  const operations = action.operations;
  const syncCommand = envelope
    ? pinnedFlowAgentsCommand(envelope.public_interfaces.status.package.version, envelope.public_interfaces.status.argv)
    : null;
  const execution = envelope ? {
    executor: "agent",
    execution_action: {
      executor: "agent",
      skills: envelope.action.skills,
      operations: envelope.action.operations,
      artifact_targets: envelope.stop_condition.required.artifact_refs,
      sequence: envelope.stop_condition.sequence,
    },
    evidence_submission: {
      mutations: envelope.public_interfaces.mutations,
      schemas: envelope.public_interfaces.schemas,
      unresolved_expectation_ids: envelope.stop_condition.required.unresolved_evidence_ids,
      adapter_evidence_is_gate_evidence: envelope.stop_condition.adapter_evidence_is_gate_evidence,
      ...(rejectedEvidence.length > 0 ? { rejected_evidence: rejectedEvidence } : {}),
    },
    sync_command: syncCommand,
    command: syncCommand,
    command_role: "synchronization",
  } : {};
  const routeBack = latestRouteBack(run.state);
  const externalCapability = envelope?.stop_condition.external_capability;
  const skillText = skills.length ? `The agent must execute ${skills.map((skill) => `\`${skill}\``).join(" then ")}.` : "No Builder skill is required.";
  const operationText = operations.length ? ` Perform ${operations.map((operation) => `\`${operation}\``).join(" then ")}.` : "";
  const gateText = gates.length
    ? `Complete ${gates.map((gate) => `\`${gate.id}\``).join(", ")} by recording: ${required.join(", ") || "its declared evidence"}.`
    : "No Flow gate is open.";
  const rejectionText = rejectedEvidence.length > 0
    ? ` Rejected evidence: ${rejectedEvidence.map((entry) => `\`${entry.expectation_id}\` (${entry.specific_reason}): ${entry.next_step}`).join(" ")}`
    : "";
  const routeText = routeBack
    ? ` Route-back history: attempt ${routeBack.attempt ?? "n/a"}${routeBack.max_attempts ? `/${routeBack.max_attempts}` : ""} returned to \`${routeBack.route_back_to ?? "an earlier step"}\`${routeBack.route_reason ? ` for \`${routeBack.route_reason}\`` : ""}.`
    : "";
  // Observe mode (docs/decisions/observe-mode.md, #1646): the agent never synchronizes or submits,
  // so its next action carries no sync_command and no evidence-submission surface.
  const observeMode = definitionObservesEvidence(definition);
  const { sync_command: _syncCommand, command: _syncAlias, command_role: _syncRole, evidence_submission: _submission, ...observeExecution } = execution as Record<string, unknown>;
  const nextAction = complete
    ? { status: "done", summary: "The selected Flow process is complete. Reconcile any remaining publication or consumer obligations from the user goal before reporting full delivery." }
    : canceled
      ? { status: "done", summary: "Canonical Flow run was canceled by an authorized external request. Artifacts are retained until separately archived." }
      : paused
        ? { status: "blocked", summary: "Canonical Flow run is paused. The current assignment actor may resume it with a reason." }
      : needsDecision
        ? { status: "blocked", summary: "Canonical Flow requires an external decision before continuation." }
      : failed
        ? { status: "failed", summary: "Canonical Flow run failed; no continuation turn is allowed." }
      : externalCapability
        ? {
            status: "blocked",
            summary: `Flow step \`${run.state.current_step}\` is waiting for external capability \`${externalCapability.capability}\`. Flow Agents has no authenticated executor and cannot record provider completion.`,
            skills,
            operations,
            ...execution,
            external_capability: externalCapability,
          }
    : observeMode
      ? {
        status: "continue",
        summary: `Flow step \`${run.state.current_step}\` (observe mode): work freely. Write \`${context.slug}--plan-work.md\` (## Expected Modified Files) and \`acceptance.json\` (each criterion's command evidence_ref is the check that proves it), commit your work, and stop when you believe it is done. Hooks observe commands and the diff; the Stop hook evaluates ${gates.map((gate) => `\`${gate.id}\``).join(", ") || "the gate"} and reminds you of anything unmet. Do not submit evidence; the only record you make is the distinct-reviewer \`workflow critique\` from a separate session. Optional: \`flow-agents observe status\` shows what is left.`,
        skills,
        operations,
        ...observeExecution,
      }
    : {
        status: "continue",
        summary: `Flow step \`${run.state.current_step}\`: ${skillText}${operationText} Produce the declared artifacts and submit their evidence through the bound public interfaces. ${gateText}${rejectionText}${routeText} Then run sync_command to inspect canonical state, inspect the resulting next action, and continue orchestration. Status does not execute skills or submit evidence.`,
        skills,
        operations,
        ...execution,
      };
  const phase = phaseForStep(definition.phase_map, run.state.current_step) ?? sidecar.phase;
  const verificationGateIds = Object.entries(definition.gates ?? {}).filter(([, gate]) =>
    (expectationsForGate(gate, run.config) as FlowExpectation[]).some(expectation => expectation.id === TESTS_EVIDENCE_EXPECTATION_ID && expectation.required))
    .map(([id]) => id);
  let verificationStatus = verificationStatusFromFlowGateOutcomes(run.state.gate_outcomes, verificationGateIds);
  const codeProducing = complete && installedBuilderImplementationAllowed(run.definitionId, undefined, context.projectRoot);
  if (codeProducing && verificationStatus === "PASS") {
    try { assertTerminalDeliveryWorkspaceEvidenceWithAuthorityVerifier(context.sessionDir, context.projectRoot, context.slug, verifyProvisionalDeliveryLifecycleCompletion); }
    catch { verificationStatus = "NOT_VERIFIED"; }
  }
  return { gateActionEnvelope: envelope, progressSnapshot, projection: {
    ...sidecar,
    run_correlation: run.correlation.status === "present"
      ? run.correlation.envelope
      : { status: "incomplete", reason: run.correlation.reason },
    workflow_outcome: deriveWorkflowOutcome(run.state.status, verificationStatus),
    status: complete ? (codeProducing ? (verificationStatus === "PASS" ? "verified" : "not_verified") : "delivered") : canceled ? "canceled" : failed ? "failed" : (paused || needsDecision) ? "blocked" : (run.state.transitions.length > 0 ? "in_progress" : sidecar.status),
    phase: complete || canceled || failed ? "done" : phase,
    updated_at: run.state.updated_at,
    flow_run: {
      run_id: run.runId,
      definition_id: run.definitionId,
      definition_version: run.definitionVersion,
      definition_digest: run.definitionDigest,
      run_head: flowRunHead(run.state),
      status: run.state.status,
      current_step: run.state.current_step,
      run_ref: path.relative(context.projectRoot, run.dir),
      open_gate_ids: gates.map((gate) => gate.id),
      ...(typeof routeBack?.attempt === "number" ? { route_back_attempt: routeBack.attempt } : {}),
      ...(typeof routeBack?.max_attempts === "number" ? { route_back_max_attempts: routeBack.max_attempts } : {}),
    },
    next_action: nextAction,
  } };
}

function writeProjection(
  context: SessionContext,
  projection: AnyRecord,
  expectedStateRaw: string,
  operation: string,
  binding?: BuilderActorBinding,
): void {
  const prepared = prepareProjectionWrites(context, projection, expectedStateRaw, operation, binding);
  assertProjectionTargetsUnchanged(context, prepared, operation);
  const stateWrite = prepared.writes.find((write) => write.file === context.stateFile);
  const pointerWrites = prepared.writes.filter((write) => write.pointerReplacement);
  if (!stateWrite) {
    throw new BuilderBuildRunInputError("state.json", `was not prepared during ${operation}`);
  }
  const globalFile = path.join(context.artifactRoot, "current.json");
  const globalTarget = prepared.targets.find((target) => target.file === globalFile);
  const outcomeFile = path.join(context.sessionDir, "workflow-outcome.json");
  const outcomeTarget = isTerminalWorkflowProjection(projection)
    ? readOptionalProjectionTarget(outcomeFile, context.sessionDir, "workflow-outcome.json")
    : null;
  const outcomeContent = outcomeTarget
    ? `${JSON.stringify(workflowOutcomeRecord(context, projection), null, 2)}\n`
    : null;
  const result = currentPointerHelper().replaceCurrentPointersIfUnchanged(
    context.artifactRoot,
    pointerWrites.map((write) => ({
      file: write.file,
      expectedRaw: write.pointerReplacement!.expectedRaw,
      payload: write.pointerReplacement!.payload,
    })),
    {
      expectedGlobalRaw: globalTarget?.raw ?? null,
      expectedActorEntries: prepared.actorEntries,
      ...(binding ? { activateWorkflowActor: binding.actorKey } : {}),
    },
    () => {
      if (!replaceStateIfUnchanged(
        context.stateFile,
        expectedStateRaw,
        stateWrite.content,
      )) {
        throw new BuilderBuildRunInputError("state.json", `changed during ${operation}`);
      }
      try {
        if (outcomeTarget && outcomeContent) {
          atomicWriteFile(context.sessionDir, outcomeFile, outcomeContent);
        }
      } catch (error) {
        try {
          rollbackProjectionCommit(
            context,
            expectedStateRaw,
            stateWrite.content,
            outcomeTarget,
            outcomeContent,
          );
        } catch (rollbackError) {
          throw new AggregateError(
            [error, rollbackError],
            "terminal projection write and rollback failed",
          );
        }
        throw error;
      }
      return () => rollbackProjectionCommit(
        context,
        expectedStateRaw,
        stateWrite.content,
        outcomeTarget,
        outcomeContent,
      );
    },
  );
  if (result !== "updated") {
    throw new BuilderBuildRunInputError("projection target", `changed during ${operation}`);
  }
}

function rollbackProjectionCommit(
  context: SessionContext,
  expectedStateRaw: string,
  writtenStateRaw: string,
  outcomeTarget: ProjectionTargetSnapshot | null,
  writtenOutcomeRaw: string | null,
): void {
  const errors: unknown[] = [];
  if (outcomeTarget && writtenOutcomeRaw) {
    try {
      const current = readOptionalProjectionTarget(
        outcomeTarget.file,
        context.sessionDir,
        "workflow-outcome.json",
      );
      if (current.raw !== outcomeTarget.raw) {
        if (current.raw !== writtenOutcomeRaw) {
          throw new BuilderBuildRunInputError(
            "workflow-outcome.json",
            "changed before projection rollback",
          );
        }
        if (outcomeTarget.raw === null) {
          fs.unlinkSync(outcomeTarget.file);
        } else {
          atomicWriteFile(context.sessionDir, outcomeTarget.file, outcomeTarget.raw);
        }
      }
    } catch (error) {
      errors.push(error);
    }
  }
  try {
    if (!replaceStateIfUnchanged(context.stateFile, writtenStateRaw, expectedStateRaw)) {
      const current = fs.readFileSync(context.stateFile, "utf8");
      if (current !== expectedStateRaw) {
        throw new BuilderBuildRunInputError("state.json", "changed before projection rollback");
      }
    }
  } catch (error) {
    errors.push(error);
  }
  if (errors.length > 0) {
    throw new AggregateError(errors, "projection commit rollback failed");
  }
}

function isTerminalWorkflowProjection(projection: AnyRecord): boolean {
  const status = isRecord(projection.flow_run) ? projection.flow_run.status : null;
  return status === "completed"
    || status === "canceled"
    || status === "failed"
    || status === "archived";
}

function workflowOutcomeRecord(context: SessionContext, projection: AnyRecord): AnyRecord {
  const correlation = projection.run_correlation;
  const outcome = projection.workflow_outcome;
  if (!isRecord(correlation) || !isRecord(outcome)) {
    throw new BuilderBuildRunInputError("workflow_outcome", "requires the projected run correlation and outcome");
  }
  const recordIdentity = typeof correlation.correlation_id === "string"
    ? correlation.correlation_id
    : context.slug;
  return {
    schema: "kontour.flow-agents.workflow-outcome",
    version: "1.0",
    kind: "terminal",
    record_id: `workflow-outcome:${recordIdentity}`,
    task_slug: context.slug,
    recorded_at: projection.updated_at,
    run_correlation: correlation,
    process_status: outcome.process_status,
    workflow_outcome: outcome,
  };
}

function prepareProjectionWrites(
  context: SessionContext,
  projection: AnyRecord,
  expectedStateRaw: string,
  operation: string,
  binding?: BuilderActorBinding,
): PreparedProjectionWrites {
  const stateTarget = readProjectionTarget(context.stateFile, context.sessionDir, "state.json");
  if (stateTarget.raw !== expectedStateRaw) {
    throw new BuilderBuildRunInputError("state.json", `changed during ${operation}`);
  }
  const discovered = discoverProjectionPointers(context, binding);
  const writes: PreparedProjectionWrites["writes"] = [
    { file: context.stateFile, content: `${JSON.stringify(projection, null, 2)}\n` },
  ];
  for (const file of discovered.pointerFiles) {
    const target = discovered.targets.find((candidate) => candidate.file === file)!;
    const write = buildPointerProjectionWrite(
      context,
      projection,
      target,
      discovered.boundActorFile,
      binding,
    );
    if (write) writes.push(write);
  }
  return {
    targets: [stateTarget, ...discovered.targets],
    actorEntries: discovered.actorEntries,
    writes,
  };
}

function discoverProjectionPointers(
  context: SessionContext,
  binding?: BuilderActorBinding,
): {
  targets: ProjectionTargetSnapshot[];
  pointerFiles: string[];
  actorEntries: string[] | null;
  boundActorFile: string | null;
} {
  const targets: ProjectionTargetSnapshot[] = [];
  const pointerFiles: string[] = [];
  const globalPointer = path.join(context.artifactRoot, "current.json");
  const globalTarget = readOptionalProjectionTarget(globalPointer, context.artifactRoot, "current.json");
  targets.push(globalTarget);
  if (globalTarget.raw !== null) pointerFiles.push(globalPointer);

  const actorRoot = path.join(context.artifactRoot, "current");
  let actorEntries: string[] | null = null;
  if (pathExistsNoFollow(actorRoot)) {
    assertSafeDirectory(actorRoot, context.artifactRoot, "current directory");
    actorEntries = fs.readdirSync(actorRoot)
      .filter((name) => name !== ".actor-pointers.lockdir")
      .sort();
    for (const name of actorEntries) {
      const file = path.join(actorRoot, name);
      const stat = fs.lstatSync(file);
      if (stat.isSymbolicLink()) {
        throw new BuilderBuildRunInputError("projection target", `current/${name} must not be a symbolic link`);
      }
      if (!name.endsWith(".json")) continue;
      if (!stat.isFile()) {
        throw new BuilderBuildRunInputError("projection target", `current/${name} must be a regular file`);
      }
      const target = readProjectionTarget(file, actorRoot, `current/${name}`);
      targets.push(target);
      pointerFiles.push(file);
    }
  }
  const boundActorFile = binding
    ? currentPointerHelper().perActorCurrentFile(context.artifactRoot, binding.actorKey)
    : null;
  if (boundActorFile && !pointerFiles.includes(boundActorFile)) {
    targets.push({
      file: boundActorFile,
      raw: null,
      root: actorRoot,
      field: `current/${path.basename(boundActorFile)}`,
    });
    pointerFiles.push(boundActorFile);
  }
  return { targets, pointerFiles, actorEntries, boundActorFile };
}

function buildPointerProjectionWrite(
  context: SessionContext,
  projection: AnyRecord,
  target: ProjectionTargetSnapshot,
  boundActorFile: string | null,
  binding?: BuilderActorBinding,
): PreparedProjectionWrites["writes"][number] | null {
  const pointer = target.raw === null ? null : parseProjectionTarget(target);
  const isGlobalPointer = target.file === path.join(context.artifactRoot, "current.json");
  const relativeDir = path.relative(context.artifactRoot, context.sessionDir);
  if (binding && !isGlobalPointer && target.file !== boundActorFile) return null;
  const isAuthenticatedActorRebind = Boolean(
    binding
    && !isGlobalPointer
    && target.file === boundActorFile,
  );
  if (
    isRecord(pointer)
    && pointer.artifact_dir !== relativeDir
    && !isAuthenticatedActorRebind
  ) return null;
  if (!isRecord(pointer) && target.file !== boundActorFile) return null;
  if (isRecord(pointer) && pointer.binding_status === "retired") return null;
  const projectedBindingId = isRecord(projection.run_correlation)
    && typeof projection.run_correlation.correlation_id === "string"
    ? projection.run_correlation.correlation_id
    : null;
  const terminal = ["completed", "canceled", "failed", "archived"].includes(projection.flow_run.status);
  if (
    terminal
    && !binding
    && isRecord(pointer)
    && (
      projectedBindingId
        ? pointer.binding_id !== projectedBindingId
        : typeof pointer.binding_id === "string"
    )
  ) return null;
  const { binding_status: _status, binding_reason: _reason, ...active } = isRecord(pointer) ? pointer : {};
  const output = {
    ...active,
    schema_version: "1.0",
    active_slug: context.slug,
    artifact_dir: relativeDir,
    owner: isRecord(pointer) && typeof pointer.owner === "string" ? pointer.owner : "flow-agents",
    source: isRecord(pointer) && typeof pointer.source === "string" ? pointer.source : "builder-start",
    active_agents: isRecord(pointer) && Array.isArray(pointer.active_agents) ? pointer.active_agents : [],
    active_flow_id: projection.flow_run.definition_id,
    active_step_id: projection.flow_run.current_step,
    ...(typeof projection.branch === "string" ? { branch: projection.branch } : {}),
    ...(binding ? { binding_id: binding.bindingId } : {}),
    updated_at: projection.updated_at,
    ...(terminal ? { binding_status: "retired", binding_reason: `flow_${projection.flow_run.status}` } : {}),
  };
  return {
    file: target.file,
    content: `${JSON.stringify(output, null, 2)}\n`,
    pointerReplacement: { expectedRaw: target.raw, payload: output },
  };
}

function assertProjectionTargetsUnchanged(
  context: SessionContext,
  prepared: PreparedProjectionWrites,
  operation: string,
): void {
  const actorRoot = path.join(context.artifactRoot, "current");
  const currentActorEntries = pathExistsNoFollow(actorRoot)
    ? (
      assertSafeDirectory(actorRoot, context.artifactRoot, "current directory"),
      fs.readdirSync(actorRoot)
        .filter((name) => name !== ".actor-pointers.lockdir")
        .sort()
    )
    : null;
  if (JSON.stringify(currentActorEntries) !== JSON.stringify(prepared.actorEntries)) {
    throw new BuilderBuildRunInputError("current", `directory changed during ${operation}`);
  }
  for (const target of prepared.targets) {
    const current = readOptionalProjectionTarget(target.file, target.root, target.field);
    if (current.raw !== target.raw) {
      throw new BuilderBuildRunInputError(target.field, `changed during ${operation}`);
    }
  }
}

function readOptionalProjectionTarget(file: string, root: string, field: string): ProjectionTargetSnapshot {
  if (!pathExistsNoFollow(file)) return { file, raw: null, root, field };
  return readProjectionTarget(file, root, field);
}

function readProjectionTarget(file: string, root: string, field: string): ProjectionTargetSnapshot {
  assertSafeFile(file, root, field);
  return { file, raw: fs.readFileSync(file, "utf8"), root, field };
}

function parseProjectionTarget(target: ProjectionTargetSnapshot): unknown {
  try {
    return JSON.parse(target.raw!);
  } catch (error) {
    throw new BuilderBuildRunInputError("projection target", `${target.field} must contain valid JSON: ${error instanceof Error ? error.message : String(error)}`);
  }
}

function assertSafeDirectory(directory: string, root: string, field: string): void {
  if (!pathExistsNoFollow(directory)) {
    throw new BuilderBuildRunInputError(field, "must exist");
  }
  const stat = fs.lstatSync(directory);
  if (stat.isSymbolicLink()) {
    throw new BuilderBuildRunInputError(field, "must not be a symbolic link");
  }
  if (!stat.isDirectory()) {
    throw new BuilderBuildRunInputError(field, "must be a directory");
  }
  assertContainedPath(directory, root, field);
}

function pathExistsNoFollow(candidate: string): boolean {
  try {
    fs.lstatSync(candidate);
    return true;
  } catch (error) {
    if (isRecord(error) && error.code === "ENOENT") return false;
    throw error;
  }
}

function assertSafeFile(file: string, root: string, field: string): void {
  const stat = fs.lstatSync(file);
  if (stat.isSymbolicLink()) {
    throw new BuilderBuildRunInputError(field, "must not be a symbolic link");
  }
  if (!stat.isFile()) {
    throw new BuilderBuildRunInputError(field, "must be a regular file");
  }
  assertContainedPath(file, root, field);
}

function assertContainedPath(candidate: string, root: string, field: string): void {
  if (!pathIsWithin(candidate, root)) {
    throw new BuilderBuildRunInputError(field, "must remain within its expected artifact root");
  }
  const realCandidate = fs.realpathSync(candidate);
  const realRoot = fs.realpathSync(root);
  if (!pathIsWithin(realCandidate, realRoot)) {
    throw new BuilderBuildRunInputError(field, "must not escape its expected artifact root");
  }
}

function pathIsWithin(candidate: string, root: string): boolean {
  const relative = path.relative(root, candidate);
  return relative === "" || (!relative.startsWith(`..${path.sep}`) && relative !== ".." && !path.isAbsolute(relative));
}

function currentPointerHelper(): {
  perActorCurrentFile(flowAgentsDir: string, actorKey: string): string;
  replaceCurrentPointersIfUnchanged(
    flowAgentsDir: string,
    replacements: Array<{
      file: string;
      expectedRaw: string | null;
      payload: AnyRecord;
    }>,
    options?: {
      expectedGlobalRaw?: string | null;
      expectedActorEntries?: string[] | null;
      activateWorkflowActor?: string;
    },
    commit?: () => void | (() => void),
  ): "updated" | "changed";
} {
  const require = createRequire(import.meta.url);
  const helperPath = path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    "../../scripts/hooks/lib/current-pointer.js",
  );
  return require(helperPath);
}

function runCorrelationId(run: BuilderFlowRunResult): string {
  if (run.correlation.status !== "present") {
    throw new BuilderBuildRunInputError(
      "flow_run.state.params.run_correlation",
      "must contain a canonical correlation envelope for binding retirement",
    );
  }
  return run.correlation.envelope.correlation_id;
}

function phaseForStep(phaseMap: unknown, stepId: string): string | null {
  if (!isRecord(phaseMap)) return stepId === "design-probe" ? "pickup" : null;
  return Object.entries(phaseMap).find(([, step]) => step === stepId)?.[0] ?? (stepId === "design-probe" ? "pickup" : null);
}

function latestRouteBack(state: FlowRunState): AnyRecord | null {
  const outcomes = Array.isArray(state.gate_outcomes) ? state.gate_outcomes : [];
  return [...outcomes].reverse().find((outcome) => isRecord(outcome) && outcome.status === "route-back") ?? null;
}

function isRunNotFound(error: unknown): boolean {
  return isRecord(error) && (
    error.code === "flow.run_location.not_found"
    || (typeof error.message === "string" && error.message.includes("flow.run_location.not_found"))
  );
}

function isRecord(value: unknown): value is AnyRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
