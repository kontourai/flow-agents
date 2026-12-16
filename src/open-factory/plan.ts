// `@kontourai/flow-agents/open-factory-plan`: plans one local run of an Open Factory 0.2.0
// blueprint against explicit host capabilities, or explains exactly why it cannot.
//
// The planner inspects the caller's snapshot with the public inspector, binds the result to a
// digest of those bytes, and admits only a narrow subset it can represent without loss: one root
// scope of local leaf stages, inline or child-run execution as declared, unconditional human pauses,
// and ordered prose branches only where the host binds them to a gate's closed answers. Every other
// requirement is refused unless the host declares it can enforce it. Nothing is executed, fetched,
// resolved or granted, and a plan never approves a run.
import { inspectOpenFactoryFiles, type OpenFactoryInspectionOptions } from "./inspection.js";
import { canonicalJson, digestOf, openFactoryFilesDigest } from "./plan-digest.js";
import {
  OPEN_FACTORY_HOST_CAPABILITIES_FORMAT,
  OPEN_FACTORY_PLAN_FORMAT,
  OPEN_FACTORY_PLAN_RESULT_FORMAT,
  type FlowDefinition,
  type FlowExpectation,
  type OpenFactoryHostCapabilities,
  type OpenFactoryPlan,
  type OpenFactoryPlanBindings,
  type OpenFactoryPlanDiagnostic,
  type OpenFactoryPlanOptions,
  type OpenFactoryPlanResult,
  type OpenFactoryPlannedPause,
  type OpenFactoryPlannedRoute,
  type OpenFactoryPlannedStage,
  type OpenFactoryPlannedWorker,
  type OpenFactoryRepositoryBinding,
} from "./plan-types.js";
import type { OpenFactoryBlueprintStage, OpenFactoryEffective, OpenFactoryInventory, OpenFactoryRepositoryRef, OpenFactoryWorker } from "./types.js";

export * from "./plan-types.js";
export { applyOpenFactoryRunEvent, advanceOpenFactoryRun, OpenFactoryRunRefusal, startOpenFactoryRun } from "./plan-run.js";
export { canonicalJson, openFactoryFilesDigest } from "./plan-digest.js";
export { OPEN_FACTORY_SPEC_PIN } from "./spec-pin.js";

export const DEFAULT_OPEN_FACTORY_MAX_STAGE_ATTEMPTS = 3;
export const OPEN_FACTORY_MAX_STAGE_ATTEMPTS_CEILING = 100;

/** Flow definition and step id pattern from the published flow-definition schema. */
const FLOW_NAME = /^[a-z0-9][a-z0-9._-]*$/;

/** The digest a run state binds to: canonical JSON of the plan. */
export const openFactoryPlanDigest = (plan: OpenFactoryPlan): string => digestOf(plan);

// ------------------------------------------------------------------------------------------------
// Caller input. Malformed host declarations and bindings are caller errors and throw.

type Obj = Record<string, unknown>;
const isObj = (value: unknown): value is Obj => typeof value === "object" && value !== null && !Array.isArray(value);

function closed(value: unknown, where: string, required: readonly string[], optional: readonly string[] = []): Obj {
  if (!isObj(value)) throw new TypeError(`${where} must be an object.`);
  for (const key of Object.keys(value)) if (!required.includes(key) && !optional.includes(key)) throw new TypeError(`${where} has unknown key "${key}".`);
  for (const key of required) if (!Object.hasOwn(value, key)) throw new TypeError(`${where} requires "${key}".`);
  return value;
}
function text(value: unknown, where: string, allowEmpty = false): string {
  if (typeof value !== "string" || (!allowEmpty && value.trim().length === 0)) throw new TypeError(`${where} must be a${allowEmpty ? "" : " non-empty"} string.`);
  return value;
}
function bool(value: unknown, where: string): boolean {
  if (typeof value !== "boolean") throw new TypeError(`${where} must be a boolean.`);
  return value;
}
function list<T>(value: unknown, where: string, item: (entry: unknown, at: string) => T, unique = false): T[] {
  if (!Array.isArray(value)) throw new TypeError(`${where} must be an array.`);
  const items = value.map((entry, index) => item(entry, `${where}[${index}]`));
  if (unique && new Set(items.map((entry) => canonicalJson(entry))).size !== items.length) throw new TypeError(`${where} has duplicate entries.`);
  return items;
}
const oneOf = <T extends string>(allowed: readonly T[]) => (value: unknown, where: string): T => {
  if (!allowed.includes(value as T)) throw new TypeError(`${where} must be one of ${allowed.join(", ")}.`);
  return value as T;
};
function unique<T>(items: T[], key: (item: T) => unknown, what: string): T[] {
  if (new Set(items.map(key)).size !== items.length) throw new TypeError(`${what} entries must be unique.`);
  return items;
}
const anyText = (value: unknown, where: string): string => text(value, where, true);

function validateHost(value: unknown): OpenFactoryHostCapabilities {
  const host = closed(value, "host", ["format", "host", "execution", "humanPause", "agents", "runners", "repositories", "secrets", "scopedSkills", "network", "hooks"]);
  if (host.format !== OPEN_FACTORY_HOST_CAPABILITIES_FORMAT) throw new TypeError(`host.format must be "${OPEN_FACTORY_HOST_CAPABILITIES_FORMAT}".`);
  const identity = closed(host.host, "host.host", ["name", "version"]);
  const execution = closed(host.execution, "host.execution", ["inline", "childRun"]);
  const network = closed(host.network, "host.network", ["denyAll", "allowHosts", "denyHosts"]);
  return {
    format: OPEN_FACTORY_HOST_CAPABILITIES_FORMAT,
    host: { name: text(identity.name, "host.host.name"), version: text(identity.version, "host.host.version") },
    execution: { inline: bool(execution.inline, "host.execution.inline"), childRun: bool(execution.childRun, "host.execution.childRun") },
    humanPause: bool(host.humanPause, "host.humanPause"),
    agents: unique(list(host.agents, "host.agents", (entry, at) => {
      const agent = closed(entry, at, ["harness", "models", "reasoningLevels", "auth"]);
      return {
        harness: agent.harness === null ? null : text(agent.harness, `${at}.harness`),
        models: list(agent.models, `${at}.models`, anyText, true),
        reasoningLevels: list(agent.reasoningLevels, `${at}.reasoningLevels`, text, true),
        auth: list(agent.auth, `${at}.auth`, oneOf(["secret", "environment"] as const), true),
      };
    }), (agent) => agent.harness, "host.agents harness"),
    runners: list(host.runners, "host.runners", text, true),
    repositories: list(host.repositories, "host.repositories", (entry, at) => {
      const repo = closed(entry, at, ["codeForge", "owner", "name"]);
      return { codeForge: text(repo.codeForge, `${at}.codeForge`), owner: text(repo.owner, `${at}.owner`), name: text(repo.name, `${at}.name`) };
    }, true),
    secrets: list(host.secrets, "host.secrets", text, true),
    scopedSkills: bool(host.scopedSkills, "host.scopedSkills"),
    network: { denyAll: bool(network.denyAll, "host.network.denyAll"), allowHosts: bool(network.allowHosts, "host.network.allowHosts"), denyHosts: bool(network.denyHosts, "host.network.denyHosts") },
    hooks: unique(list(host.hooks, "host.hooks", (entry, at) => {
      const hook = closed(entry, at, ["format", "sources", "deferred", "onAsk"]);
      return {
        format: text(hook.format, `${at}.format`),
        sources: list(hook.sources, `${at}.sources`, oneOf(["repository", "absolute-path"] as const), true),
        deferred: bool(hook.deferred, `${at}.deferred`),
        onAsk: list(hook.onAsk, `${at}.onAsk`, oneOf(["deny", "fail_run"] as const), true),
      };
    }), (hook) => hook.format, "host.hooks format"),
  };
}

function validateExpectation(value: unknown, where: string): FlowExpectation {
  const expectation = closed(value, where, ["id", "kind", "required", "description", "bundle_claim"], ["explore_hint"]);
  if (expectation.kind !== "trust.bundle") throw new TypeError(`${where}.kind must be "trust.bundle", the published Flow expectation kind.`);
  const claim = closed(expectation.bundle_claim, `${where}.bundle_claim`, ["claimType"], ["subjectType", "subjectId", "accepted_statuses"]);
  return {
    id: text(expectation.id, `${where}.id`),
    kind: "trust.bundle",
    required: bool(expectation.required, `${where}.required`),
    description: text(expectation.description, `${where}.description`),
    ...(expectation.explore_hint === undefined ? {} : { explore_hint: text(expectation.explore_hint, `${where}.explore_hint`) }),
    bundle_claim: {
      claimType: text(claim.claimType, `${where}.bundle_claim.claimType`),
      ...(claim.subjectType === undefined ? {} : { subjectType: text(claim.subjectType, `${where}.bundle_claim.subjectType`) }),
      ...(claim.subjectId === undefined ? {} : { subjectId: text(claim.subjectId, `${where}.bundle_claim.subjectId`) }),
      ...(claim.accepted_statuses === undefined ? {} : { accepted_statuses: list(claim.accepted_statuses, `${where}.bundle_claim.accepted_statuses`, text, true) }),
    },
  };
}

function record<T>(value: unknown, where: string, item: (entry: unknown, at: string) => T): Record<string, T> {
  if (!isObj(value)) throw new TypeError(`${where} must be an object.`);
  const out: Record<string, T> = Object.create(null);
  for (const [key, entry] of Object.entries(value)) out[key] = item(entry, `${where}.${key}`);
  return out;
}

function validateBindings(value: unknown): Required<OpenFactoryPlanBindings> {
  const bindings = closed(value ?? {}, "bindings", [], ["gates", "decisions", "evidence"]);
  return {
    gates: record(bindings.gates ?? {}, "bindings.gates", (stage, at) => record(stage, at, (gate, gateAt) => {
      const answers = list(closed(gate, gateAt, ["answers"]).answers, `${gateAt}.answers`, text, true);
      if (answers.length === 0) throw new TypeError(`${gateAt}.answers must not be empty.`);
      return { answers };
    })),
    decisions: record(bindings.decisions ?? {}, "bindings.decisions", (entry, at) => {
      const decision = closed(entry, at, ["gate", "routes"]);
      return {
        gate: text(decision.gate, `${at}.gate`),
        routes: record(decision.routes, `${at}.routes`, (route, routeAt) => {
          const bound = closed(route, routeAt, ["order", "target"]);
          if (!Number.isSafeInteger(bound.order) || (bound.order as number) < 0) throw new TypeError(`${routeAt}.order must be a non-negative integer.`);
          return { order: bound.order as number, target: text(bound.target, `${routeAt}.target`) };
        }),
      };
    }),
    evidence: record(bindings.evidence ?? {}, "bindings.evidence", (entry, at) => list(entry, at, validateExpectation)),
  };
}

// ------------------------------------------------------------------------------------------------
// Planning

function deepFreeze<T>(value: T): T {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value)) deepFreeze(child);
  }
  return value;
}

/** Copies the caller's files once, so the inspected bytes and the digested bytes are the same. */
function snapshot(files: Readonly<Record<string, string | Uint8Array>> | ReadonlyMap<string, string | Uint8Array>): Map<string, Uint8Array> {
  const encoder = new TextEncoder();
  const entries = files instanceof Map ? [...files.entries()] : Object.entries(files);
  // Anything else passes through unchanged for the inspector to refuse.
  return new Map(entries.map(([key, value]) => [key, typeof value === "string" ? encoder.encode(value) : value instanceof Uint8Array ? Uint8Array.from(value) : value as Uint8Array]));
}

class Planner {
  readonly diagnostics: OpenFactoryPlanDiagnostic[] = [];
  readonly secrets = new Set<string>();
  readonly prepared = new Map<string, OpenFactoryRepositoryBinding>();
  readonly hookDeferred = new Map<string, OpenFactoryRepositoryBinding>();

  constructor(readonly inventory: OpenFactoryInventory, readonly host: OpenFactoryHostCapabilities, readonly bindings: Required<OpenFactoryPlanBindings>) {}

  refuse(category: OpenFactoryPlanDiagnostic["category"], code: string, subject: string, message: string, hint: string, extra: Partial<OpenFactoryPlanDiagnostic> = {}): null {
    this.diagnostics.push({ category, code, subject, message, hint, ...extra });
    return null;
  }

  /** Resolves a repository reference against factory.yaml, which inspection already validated. */
  repository(ref: OpenFactoryRepositoryRef): OpenFactoryRepositoryBinding | null {
    const match = this.inventory.capabilities.repositories.find((repo) => repo.owner === ref.owner && repo.name === ref.name && (ref.codeForge === null || repo.codeForge === ref.codeForge));
    return match?.codeForge ? { codeForge: match.codeForge, owner: match.owner, name: match.name } : null;
  }

  requireRepository(repo: OpenFactoryRepositoryBinding, subject: string, why: string): void {
    if (!this.host.repositories.some((have) => have.codeForge === repo.codeForge && have.owner === repo.owner && have.name === repo.name)) {
      this.refuse("capability", "capability.repository", subject, `${why} needs ${repo.codeForge}:${repo.owner}/${repo.name} prepared, which the host does not declare.`, "Declare the repository in host.repositories only if the host can prepare it, or remove the requirement.", { rule: "SPEC §5.1" });
    }
  }

  requireSecret(name: string, subject: string, why: string): void {
    this.secrets.add(name);
    if (!this.host.secrets.includes(name)) this.refuse("capability", "capability.secret", subject, `${why} requests secret "${name}", which the host does not declare it can supply.`, "Declare the secret name in host.secrets only if the host will supply it at run time; planning never grants credentials.");
  }

  resolved<T>(setting: OpenFactoryEffective<T>, subject: string, field: string): T | undefined {
    if (setting.resolved) return setting.value;
    this.refuse("unsupported", "unsupported.unresolved-setting", subject, `${field} is unresolved: ${setting.reason}`, "Declare the setting locally; the planner never resolves shared components.");
    return undefined;
  }

  worker(worker: OpenFactoryWorker): OpenFactoryPlannedWorker | null {
    const subject = `worker:${worker.name}`;
    const start = this.diagnostics.length;
    const file = { file: worker.file };
    if (worker.extends !== null) this.refuse("unsupported", "unsupported.shared-worker", subject, `Worker ${worker.name} extends ${worker.extends}.`, "Shared workers are never fetched; define the worker locally.", { ...file, rule: "SPEC §4.1" });
    if (Object.keys(worker.params).length > 0) this.refuse("unsupported", "unsupported.worker-params", subject, `Worker ${worker.name} declares params, which only fill a shared worker's prompt.`, "Remove params from a local worker.", { ...file, rule: "SPEC §5.2" });
    const execution = worker.execution;

    // Model or harness identity: exact match against a declared host agent.
    let selection: OpenFactoryPlannedWorker["selection"] | null = null;
    const chosen = this.resolved(execution.selection, subject, "The model or harness selection");
    if (chosen?.kind === "model") {
      if (this.host.agents.some((agent) => agent.harness === null && agent.models.includes(chosen.model))) selection = { kind: "model", model: chosen.model, source: chosen.source };
      else this.refuse("capability", "capability.model", subject, `Worker ${worker.name} selects model "${chosen.model}" on the default harness, which the host does not declare.`, "List the exact model id under the host agent with harness null, or change the selection.", file);
    } else if (chosen?.kind === "harness") {
      const agent = this.host.agents.find((candidate) => candidate.harness === chosen.type);
      const label = chosen.type ?? "the default harness";
      if (chosen.mixesHarnessTypes) this.refuse("unsupported", "unsupported.mixed-harness", subject, `Worker ${worker.name} changes harness type but inherits settings from a different harness type.`, "Declare model, reasoningLevel and auth alongside harness.type; the spec does not say whether a type change discards inherited fields in this cascade.", { ...file, rule: "SPEC §4" });
      else if (chosen.model === null) this.refuse("unsupported", "unsupported.unresolved-setting", subject, `Worker ${worker.name} selects ${label} with no model.`, "Declare harness.model.", file);
      else if (!agent) this.refuse("capability", "capability.harness", subject, `Worker ${worker.name} selects ${label}, which the host does not declare.`, "Declare the harness in host.agents, or change the selection.", file);
      else if (!agent.models.includes(chosen.model)) this.refuse("capability", "capability.model", subject, `Worker ${worker.name} selects model "${chosen.model}" on ${label}, which the host does not declare.`, "List the exact model id for that harness, including \"\" for the environment default.", file);
      else if (chosen.reasoningLevel !== null && !agent.reasoningLevels.includes(chosen.reasoningLevel)) this.refuse("capability", "capability.reasoning-level", subject, `Worker ${worker.name} requests reasoning level "${chosen.reasoningLevel}" on ${label}.`, "Declare the reasoning level for that harness, or clear it.", file);
      else if (chosen.auth !== null && !agent.auth.includes(chosen.auth.source)) this.refuse("capability", "capability.harness-auth", subject, `Worker ${worker.name} requests ${chosen.auth.source} auth on ${label}.`, "Declare the auth source for that harness, or change it.", file);
      else selection = { kind: "harness", harness: chosen.type, model: chosen.model, reasoningLevel: chosen.reasoningLevel, auth: chosen.auth, sources: chosen.sources };
      if (chosen.auth?.source === "secret" && chosen.auth.secretName) this.requireSecret(chosen.auth.secretName, subject, `The harness auth of worker ${worker.name}`);
    }

    // Runner isolation: the host must provide the named runner exactly as declared.
    let runner: OpenFactoryPlannedWorker["runner"] = null;
    const runnerName = this.resolved(execution.runner, subject, "runner");
    if (typeof runnerName === "string") {
      const declared = this.inventory.runners.find((candidate) => candidate.name === runnerName);
      if (!declared) this.refuse("unsupported", "unsupported.unresolved-setting", subject, `Runner ${runnerName} is not in the inventory.`, "Add runners/<name>.yaml.", file);
      else {
        if (declared.computerUse) this.refuse("unsupported", "unsupported.computer-use", subject, `Runner ${runnerName} enables computer use.`, "Computer-use runners are outside this planner's subset.", { file: declared.file });
        if (!this.host.runners.includes(runnerName)) this.refuse("capability", "capability.runner", subject, `Worker ${worker.name} runs on runner ${runnerName}, which the host does not declare.`, "Declare the runner in host.runners only if the host provides it as its file declares.", { file: declared.file, rule: "SPEC §5.5" });
        if (declared.registryCredentialSecretName) this.requireSecret(declared.registryCredentialSecretName, subject, `The registry credential of runner ${runnerName}`);
        if (execution.runner.resolved) runner = { name: runnerName, file: declared.file, source: execution.runner.source };
      }
    }

    const secretNames = this.resolved(execution.secrets, subject, "secrets") ?? [];
    for (const name of secretNames) this.requireSecret(name, subject, `Worker ${worker.name}`);
    const mcp = this.resolved(execution.mcpServers, subject, "mcpServers") ?? [];
    if (mcp.length > 0) this.refuse("unsupported", "unsupported.mcp-servers", subject, `Worker ${worker.name} uses MCP servers ${mcp.map((server) => server.name).join(", ")}.`, "MCP servers are outside this planner's subset; clear them with mcpServers: {} to plan.", file);

    const repositories: OpenFactoryRepositoryBinding[] = [];
    for (const ref of this.resolved(execution.requiredRepos, subject, "requiredRepos") ?? []) {
      const repo = this.repository(ref);
      if (!repo) { this.refuse("unsupported", "unsupported.unresolved-setting", subject, `requiredRepos entry ${ref.owner}/${ref.name} has no single forge.`, "Declare codeForge.", file); continue; }
      repositories.push(repo);
      this.prepared.set(canonicalJson(repo), repo);
      this.requireRepository(repo, subject, `Worker ${worker.name}`);
    }

    const policy = this.resolved(execution.networkPolicy, subject, "networkPolicy");
    if (policy?.mode === "deny-all" && !this.host.network.denyAll) this.refuse("capability", "capability.network", subject, `Worker ${worker.name} must have all non-platform egress denied.`, "Declare host.network.denyAll only if the host enforces it.", { rule: "SPEC §5.1" });
    if (policy?.mode === "hosts" && policy.allowedHosts.length === 0 && (policy.emptyAllowlist || policy.deniedHosts.length === 0)) this.refuse("unbound", "unbound.network-policy", subject, `Worker ${worker.name} has an ambiguous empty host list.`, "Use {} to deny all non-platform egress, or list hosts.", { rule: "SPEC §5.1" });
    if (policy?.mode === "hosts" && policy.allowedHosts.length > 0 && !this.host.network.allowHosts) this.refuse("capability", "capability.network", subject, `Worker ${worker.name} may reach only ${policy.allowedHosts.join(", ")}.`, "Declare host.network.allowHosts only if the host enforces host allowlists.");
    if (policy?.mode === "hosts" && policy.deniedHosts.length > 0 && !this.host.network.denyHosts) this.refuse("capability", "capability.network", subject, `Worker ${worker.name} must not reach ${policy.deniedHosts.join(", ")}.`, "Declare host.network.denyHosts only if the host enforces host denylists.");

    const hooks: Array<OpenFactoryPlannedWorker["hooks"][number]> = [];
    for (const hook of execution.hooks) {
      const where = `${hook.origin} hook ${hook.format}:${hook.path}`;
      const profile = this.host.hooks.find((candidate) => candidate.format === hook.format);
      const kind = hook.repository ? "repository" : "absolute-path";
      if (!profile) this.refuse("capability", "capability.hook-format", subject, `Worker ${worker.name} runs ${where}, whose format the host does not enforce${hook.strict ? "" : " (strict: false does not permit ignoring it)"}.`, "Declare the hook format in host.hooks only if the host enforces it, or remove the hook.", { rule: "SPEC §4 Hook sources and enforcement" });
      else {
        if (!profile.sources.includes(kind)) this.refuse("capability", "capability.hook-source", subject, `The host does not load ${kind} hook sources for ${where}.`, `Declare "${kind}" in that hook profile's sources, or move the hook.`);
        if (hook.allowDeferred && !profile.deferred) this.refuse("capability", "capability.hook-deferred", subject, `The host does not load deferred hooks for ${where}.`, "Declare deferred loading for that hook profile, or remove allowDeferred.");
        if (!profile.onAsk.includes(hook.onAsk)) this.refuse("capability", "capability.hook-on-ask", subject, `The host cannot apply onAsk: ${hook.onAsk} for ${where}.`, "Declare that onAsk behavior for the hook profile.");
      }
      let repository: OpenFactoryRepositoryBinding | null = null;
      if (hook.repository) {
        repository = this.repository(hook.repository);
        if (!repository) { this.refuse("unsupported", "unsupported.unresolved-setting", subject, `The repository of ${where} has no single forge.`, "Declare codeForge."); continue; }
        this.requireRepository(repository, subject, where);
        if (hook.allowDeferred) this.hookDeferred.set(canonicalJson(repository), repository);
        else this.prepared.set(canonicalJson(repository), repository);
      }
      hooks.push({ format: hook.format, path: hook.path, repository, strict: hook.strict, onAsk: hook.onAsk, allowDeferred: hook.allowDeferred, origin: hook.origin });
    }

    if (worker.skills.length > 0 && !this.host.scopedSkills) this.refuse("capability", "capability.skills", subject, `Worker ${worker.name} sees skills ${worker.skills.map((skill) => skill.name).join(", ")}, and the host cannot scope skills per worker.`, "Declare host.scopedSkills only if each worker gets exactly its effective skills.", { rule: "SPEC §4 Skills Precedence" });

    if (this.diagnostics.length > start || !selection || !execution.secrets.resolved || !execution.requiredRepos.resolved || !execution.networkPolicy.resolved || !policy) return null;
    return {
      name: worker.name,
      file: worker.file,
      body: { sha256: worker.body.sha256, bytes: worker.body.bytes },
      selection,
      runner,
      secrets: { names: [...secretNames], source: execution.secrets.source },
      requiredRepos: { repositories, source: execution.requiredRepos.source },
      networkPolicy: { ...policy, source: execution.networkPolicy.source },
      hooks,
      skills: worker.skills.map((skill) => ({ name: skill.name, file: skill.file, scope: skill.scope, shadows: skill.shadows })),
    };
  }

  stage(stage: OpenFactoryBlueprintStage, scopeWorker: string): OpenFactoryPlannedStage | null {
    const subject = `stage:${stage.name}`;
    const start = this.diagnostics.length;
    if (stage.kind !== "leaf") return this.refuse("unsupported", stage.kind === "scope" ? "unsupported.nested-scope" : "unsupported.imported-scope", subject, `Stage ${stage.name} is ${stage.kind === "scope" ? "an inline nested scope" : "an imported scope"}.`, "This planner supports one root scope of leaf stages.", { rule: "SPEC §5.3" });
    if (stage.worker?.kind !== "local") return this.refuse("unsupported", "unsupported.shared-worker", subject, `Stage ${stage.name} is staffed by a shared worker.`, "Staff the stage with a local worker.", { rule: "SPEC §4.1" });
    const execution = stage.execution === "child-run" ? "child-run" : "inline";
    if (execution === "inline" && !this.host.execution.inline) this.refuse("capability", "capability.execution", subject, `Stage ${stage.name} runs inline in ${scopeWorker}'s session.`, "Declare host.execution.inline only if the host can run a stage in the scope worker's session.", { rule: "SPEC §5.3" });
    if (execution === "child-run" && !this.host.execution.childRun) this.refuse("capability", "capability.execution", subject, `Stage ${stage.name} dispatches ${stage.worker.name} as a child run of ${scopeWorker}.`, "Declare host.execution.childRun only if the host can dispatch child runs.", { rule: "SPEC §5.3" });

    let prompt: OpenFactoryPlannedStage["prompt"] | null = null;
    if (stage.prompt?.source === "inline") prompt = { source: "inline", text: stage.prompt.text };
    else if (stage.prompt?.source === "file" && stage.prompt.sha256 !== undefined && stage.prompt.bytes !== undefined) prompt = { source: "file", file: stage.prompt.file, sha256: stage.prompt.sha256, bytes: stage.prompt.bytes };
    else this.refuse("unsupported", "unsupported.unresolved-setting", subject, `Stage ${stage.name} has no readable prompt.`, "Give the stage an inline prompt or a readable prompt file.");

    const gateBindings: Record<string, { readonly answers: readonly string[] }> = this.bindings.gates[stage.name] ?? Object.create(null);
    for (const gate of Object.keys(gateBindings)) if (!stage.gates.some((candidate) => candidate.name === gate)) this.refuse("unbound", "unbound.gate-binding", subject, `bindings.gates.${stage.name}.${gate} names no gate of stage ${stage.name}.`, "Bind only gates the stage declares.");
    const pauses: OpenFactoryPlannedPause[] = [];
    for (const gate of stage.gates) {
      if (gate.when !== null) { this.refuse("unsupported", "unsupported.conditional-gate", subject, `Gate ${gate.name} opens only when: ${JSON.stringify(gate.when)}.`, "A prose condition is never executed as policy; make the gate unconditional or remove it.", { rule: "SPEC §5.3 Human gates" }); continue; }
      if (!this.host.humanPause) this.refuse("capability", "capability.human-pause", subject, `Gate ${gate.name} pauses the stage for a human response.`, "Declare host.humanPause only if the host can wait for an identified person.", { rule: "SPEC §5.3 Human gates" });
      pauses.push({ gate: gate.name, order: gate.order, prompt: gate.prompt, outputs: gate.outputs, answers: gateBindings[gate.name]?.answers ? [...gateBindings[gate.name]!.answers] : null });
    }

    const route = this.route(stage, pauses);
    const evidence = this.evidence(stage.name);
    if (this.diagnostics.length > start || !prompt || !route) return null;
    return { name: stage.name, displayName: stage.displayName, description: stage.description, worker: stage.worker.name, execution, inputs: stage.inputs, outputs: stage.outputs, prompt, evidence, pauses, route };
  }

  route(stage: OpenFactoryBlueprintStage, pauses: readonly OpenFactoryPlannedPause[]): OpenFactoryPlannedRoute | null {
    const subject = `stage:${stage.name}`;
    const decision = this.bindings.decisions[stage.name];
    const conditional = stage.edges.some((edge) => edge.when !== null);
    if (!conditional) {
      if (decision) return this.refuse("unbound", "unbound.decision-unused", subject, `bindings.decisions.${stage.name} binds a stage whose transition is unconditional.`, "Remove the decision binding.");
      return { kind: "always", target: stage.edges[0]!.target };
    }
    if (!decision) return this.refuse("unbound", "unbound.decision", subject, `Stage ${stage.name} routes by prose conditions (${stage.edges.map((edge) => JSON.stringify(edge.when)).join(", ")}).`, "Bind the routes to one of the stage's gates in bindings.decisions, or make the transition unconditional. Prose is never evaluated as policy.", { rule: "SPEC §5.3" });
    const pause = pauses.find((candidate) => candidate.gate === decision.gate);
    if (!pause) return this.refuse("unbound", "unbound.decision-gate", subject, `bindings.decisions.${stage.name}.gate names ${decision.gate}, which is not an unconditional gate of the stage.`, "Name an unconditional gate on the same stage.");
    if (!pause.answers) return this.refuse("unbound", "unbound.decision-answers", subject, `Gate ${decision.gate} has no closed answer vocabulary.`, `Bind its answers in bindings.gates.${stage.name}.${decision.gate}.`);
    const answers = new Set(pause.answers);
    const routed = Object.keys(decision.routes);
    if (routed.length !== answers.size || routed.some((answer) => !answers.has(answer))) return this.refuse("unbound", "unbound.decision-answers", subject, `The routes of stage ${stage.name} must map exactly the answers ${pause.answers.join(", ")}.`, "Give each answer exactly one route.");
    const edges = stage.edges.map((edge) => ({ order: edge.order, target: edge.target, when: edge.when ?? "", answers: [] as string[] }));
    for (const answer of pause.answers) {
      const bound = decision.routes[answer]!;
      const edge = edges.find((candidate) => candidate.order === bound.order);
      if (!edge || edge.target !== bound.target) return this.refuse("unbound", "unbound.decision-edge", subject, `Answer ${answer} names edge ${bound.order} -> ${bound.target}, which stage ${stage.name} does not declare.`, "Bind each answer to an authored edge by its order and target.");
      edge.answers.push(answer);
    }
    const unselected = edges.filter((edge) => edge.answers.length === 0);
    if (unselected.length > 0) return this.refuse("unbound", "unbound.decision-edge", subject, `No answer selects edge ${unselected.map((edge) => `${edge.order} -> ${edge.target}`).join(", ")} of stage ${stage.name}.`, "Every authored edge must stay reachable; bind at least one answer to each.");
    return { kind: "decision", gate: decision.gate, edges };
  }

  evidence(stage: string): FlowExpectation[] {
    const expectations = this.bindings.evidence[stage] ?? [];
    const ids = new Set<string>();
    for (const expectation of expectations) {
      if (ids.has(expectation.id)) this.refuse("unbound", "unbound.evidence-duplicate", `stage:${stage}`, `Evidence check ${expectation.id} is bound twice.`, "Give each check a unique id.");
      ids.add(expectation.id);
      if (!expectation.required) this.refuse("unsupported", "unsupported.optional-evidence", `stage:${stage}`, `Evidence check ${expectation.id} is optional.`, "Only required checks gate a stage here; remove optional checks from the binding.");
    }
    return expectations.map((expectation) => ({ ...expectation }));
  }
}

function flowExport(plan: Omit<OpenFactoryPlan, "flowDefinition" | "flowExport">, id: string | undefined): { definition: FlowDefinition | null; reasons: string[] } {
  if (id === undefined) return { definition: null, reasons: ["No Flow definition id was requested."] };
  const reasons: string[] = [];
  if (plan.unreachableStages.length > 0) reasons.push(`Disconnected stages (${plan.unreachableStages.join(", ")}) have no Flow step order.`);
  if (plan.stages.some((stage) => stage.pauses.length > 0)) reasons.push("Human pauses have no Flow definition form; a Flow gate would treat a response as evidence.");
  if (plan.stages.some((stage) => stage.route.kind === "decision")) reasons.push("Decision routes have no Flow definition form.");
  for (const stage of plan.stages) if (!FLOW_NAME.test(stage.name)) reasons.push(`Stage name ${JSON.stringify(stage.name)} is not a Flow step id.`);
  if (!plan.stages.some((stage) => stage.evidence.length > 0)) reasons.push("A Flow definition needs at least one gate, and no evidence is bound.");
  // The chain from the entry must visit every planned stage exactly once and finish at end.
  const order: string[] = [];
  let current: string = plan.entry;
  while (current !== "end" && !order.includes(current)) {
    order.push(current);
    const stage = plan.stages.find((candidate) => candidate.name === current);
    current = stage?.route.kind === "always" ? stage.route.target : "end";
  }
  if (current !== "end") reasons.push("The stage sequence loops; Flow steps are a sequence.");
  if (reasons.length > 0) return { definition: null, reasons };
  const steps = order.map((name, index) => ({ id: name, next: order[index + 1] ?? null }));
  const gates: FlowDefinition["gates"] = {};
  for (const stage of plan.stages) if (stage.evidence.length > 0) gates[`${stage.name}-evidence`] = { step: stage.name, expects: stage.evidence.map((expectation) => ({ ...expectation })) };
  return { definition: { id, version: plan.binding.configurationDigest, steps, gates }, reasons: [] };
}

/**
 * Plans one local run of the Factory in `files` (bytes keyed by Factory-relative POSIX path) for a
 * host that has declared what it can enforce. Resolves with `planned` and a frozen plan, or
 * `blocked` with diagnostics, for any project content. Throws only for malformed options.
 */
export async function planOpenFactoryFiles(
  files: Readonly<Record<string, string | Uint8Array>> | ReadonlyMap<string, string | Uint8Array>,
  options: OpenFactoryPlanOptions & OpenFactoryInspectionOptions,
): Promise<OpenFactoryPlanResult> {
  closed(options, "options", ["host"], ["bindings", "hostRevision", "maxStageAttempts", "flowDefinitionId", "limits"]);
  const host = validateHost(options.host);
  const bindings = validateBindings(options.bindings);
  const maxStageAttempts = options.maxStageAttempts ?? DEFAULT_OPEN_FACTORY_MAX_STAGE_ATTEMPTS;
  if (!Number.isSafeInteger(maxStageAttempts) || maxStageAttempts < 1 || maxStageAttempts > OPEN_FACTORY_MAX_STAGE_ATTEMPTS_CEILING) throw new TypeError(`maxStageAttempts must be an integer from 1 to ${OPEN_FACTORY_MAX_STAGE_ATTEMPTS_CEILING}.`);
  if (options.hostRevision !== undefined && (typeof options.hostRevision !== "string" || options.hostRevision.length === 0 || options.hostRevision.length > 256)) throw new TypeError("hostRevision must be a string of 1 to 256 characters.");
  if (options.flowDefinitionId !== undefined && (typeof options.flowDefinitionId !== "string" || !FLOW_NAME.test(options.flowDefinitionId))) throw new TypeError("flowDefinitionId must match the Flow definition name pattern ^[a-z0-9][a-z0-9._-]*$.");

  const bytes = snapshot(files);
  const inspection = await inspectOpenFactoryFiles(bytes, options.limits === undefined ? {} : { limits: options.limits });
  const blocked = (factoryDigest: string | null, diagnostics: OpenFactoryPlanDiagnostic[]): OpenFactoryPlanResult =>
    deepFreeze({ format: OPEN_FACTORY_PLAN_RESULT_FORMAT, status: "blocked", factoryDigest, plan: null, planDigest: null, diagnostics, inspection });

  if (inspection.status !== "complete" || !inspection.inventory) {
    const diagnostics: OpenFactoryPlanDiagnostic[] = inspection.diagnostics.filter((diagnostic) => diagnostic.severity === "error").map((diagnostic) => ({
      category: "inspection", code: `inspection.${diagnostic.code}`, message: diagnostic.message, hint: diagnostic.hint,
      ...(diagnostic.file === undefined ? {} : { file: diagnostic.file }), ...(diagnostic.pointer === undefined ? {} : { pointer: diagnostic.pointer }), ...(diagnostic.rule === undefined ? {} : { rule: diagnostic.rule }),
    }));
    if (diagnostics.length === 0) diagnostics.push({ category: "inspection", code: `inspection.${inspection.status}`, message: `Inspection is ${inspection.status}.`, hint: "Only a complete inspection can be planned." });
    return blocked(null, diagnostics);
  }

  let factoryDigest: string;
  try {
    factoryDigest = openFactoryFilesDigest(bytes);
  } catch (error) {
    return blocked(null, [{ category: "inspection", code: "inspection.path-digest", message: (error as Error).message, hint: "Supply only files whose paths contain no line breaks or NUL." }]);
  }

  const inventory = inspection.inventory;
  const planner = new Planner(inventory, host, bindings);
  const factoryOnly = (count: number, code: string, what: string, hint: string): void => { if (count > 0) planner.refuse("unsupported", code, "factory", `The Factory declares ${what}.`, hint); };
  factoryOnly(inventory.automations.length, "unsupported.automations", "automations, whose triggers a single local run does not dispatch", "Plan a Factory without automations; triggers are outside this planner's subset.");
  factoryOnly(inventory.webhooks.length, "unsupported.webhooks", "inbound webhooks", "Webhooks are outside this planner's subset.");
  factoryOnly(inventory.scorers.length, "unsupported.scorers", "scorers, which would evaluate planned work automatically", "Scorers are outside this planner's subset.");
  factoryOnly(inventory.benchmarks.length, "unsupported.benchmarks", "benchmark suites", "Benchmarks are outside this planner's subset.");
  factoryOnly(inventory.capabilities.integrations.length, "unsupported.integrations", `integrations (${inventory.capabilities.integrations.join(", ")})`, "Integrations are outside this planner's subset.");
  factoryOnly(Number(inventory.capabilities.cloudProviders.gcp !== null) + Number(inventory.capabilities.cloudProviders.aws !== null), "unsupported.cloud-providers", "cloud identity federation", "Cloud provider federation is outside this planner's subset; planning never grants credentials.");
  factoryOnly(inventory.capabilities.secrets.filter((secret) => secret.requestedBy.includes("factory")).length, "unsupported.factory-secrets", "top-level secrets, whose relation to runs the spec does not state", "Declare secrets under workerDefaults or a worker instead.");
  factoryOnly(inventory.capabilities.mcpServers.filter((server) => server.declaredBy === "factory").length, "unsupported.factory-mcp-servers", "top-level MCP servers", "MCP servers are outside this planner's subset.");

  const blueprint = inventory.blueprint;
  const root = blueprint?.root ?? null;
  if (!blueprint) planner.refuse("unsupported", "unsupported.no-blueprint", "factory", "The Factory has no blueprint to plan.", "Declare an inline blueprint; foreman-driven runs without one are outside this planner's subset.");
  else if (blueprint.source !== "inline" || !root || blueprint.hasUnresolvedImports) planner.refuse("unsupported", "unsupported.shared-blueprint", "blueprint", "The blueprint depends on a shared blueprint.", "Shared blueprints are never fetched; inline the graph.", { rule: "SPEC §5.3" });

  let rootWorker = "";
  let entry = "";
  const plannedWorkers = new Map<string, OpenFactoryPlannedWorker | null>();
  const planWorker = (name: string): void => {
    if (plannedWorkers.has(name)) return;
    const worker = inventory.workers.find((candidate) => candidate.name === name);
    plannedWorkers.set(name, worker ? planner.worker(worker) : planner.refuse("unsupported", "unsupported.unresolved-setting", `worker:${name}`, `Worker ${name} is not in the inventory.`, "Add the worker."));
  };
  const stages: OpenFactoryPlannedStage[] = [];
  const unreachableStages: string[] = [];
  if (root && blueprint?.source === "inline" && !blueprint.hasUnresolvedImports) {
    if (root.worker.kind !== "local") planner.refuse("unsupported", "unsupported.shared-worker", "blueprint", "The root scope is driven by a shared worker.", "Drive the root scope with the local foreman.", { rule: "SPEC §5.3" });
    else { rootWorker = root.worker.name; planWorker(rootWorker); }
    if (root.entry.length !== 1 || root.entry[0]!.when !== null) planner.refuse("unbound", "unbound.conditional-entry", "blueprint", `The blueprint enters by prose conditions (${root.entry.map((edge) => JSON.stringify(edge.when)).join(", ")}).`, "Give start.to a single stage; an entry has no gate whose answers could bind the choice.", { rule: "SPEC §5.3" });
    else entry = root.entry[0]!.target;
    for (const stage of root.stages) {
      if (!root.reachable.includes(stage.name)) { unreachableStages.push(stage.name); continue; }
      const planned = planner.stage(stage, rootWorker);
      if (stage.kind === "leaf" && stage.worker?.kind === "local") planWorker(stage.worker.name);
      if (planned) stages.push(planned);
    }
  }
  // Bindings must all apply to a planned stage; a stray binding is a misunderstanding, not a no-op.
  const plannedNames = new Set(stages.map((stage) => stage.name));
  const reachable = new Set(root?.reachable ?? []);
  for (const [kind, keyed] of [["gates", bindings.gates], ["decisions", bindings.decisions], ["evidence", bindings.evidence]] as const) {
    for (const stage of Object.keys(keyed)) if (!reachable.has(stage) && !plannedNames.has(stage)) planner.refuse("unbound", `unbound.${kind}-stage`, `stage:${stage}`, `bindings.${kind}.${stage} names no reachable stage of the root scope.`, "Bind only stages a run can enter.");
  }

  for (const repo of inventory.capabilities.repositories) {
    if (repo.deferred || !repo.codeForge) continue;
    const binding = { codeForge: repo.codeForge, owner: repo.owner, name: repo.name };
    planner.prepared.set(canonicalJson(binding), binding);
    planner.requireRepository(binding, "factory", "The Factory's attached, non-deferred repository");
  }

  if (planner.diagnostics.length > 0) return blocked(factoryDigest, planner.diagnostics);

  const byName = (a: { name: string }, b: { name: string }): number => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
  const repoKey = (repo: OpenFactoryRepositoryBinding): string => `${repo.codeForge}:${repo.owner}/${repo.name}`;
  const sortRepos = (repos: Iterable<OpenFactoryRepositoryBinding>): OpenFactoryRepositoryBinding[] => [...repos].sort((a, b) => (repoKey(a) < repoKey(b) ? -1 : repoKey(a) > repoKey(b) ? 1 : 0));
  const workers = [...plannedWorkers.values()].filter((worker): worker is OpenFactoryPlannedWorker => worker !== null).sort(byName);
  const deferred = new Map(planner.hookDeferred);
  for (const repo of inventory.capabilities.repositories) if (repo.deferred && repo.codeForge) deferred.set(canonicalJson({ codeForge: repo.codeForge, owner: repo.owner, name: repo.name }), { codeForge: repo.codeForge, owner: repo.owner, name: repo.name });
  for (const key of planner.prepared.keys()) deferred.delete(key);
  const extensions = [
    ...inventory.factory.extensions.map((key) => `factory:${key}`),
    ...workers.flatMap((worker) => (inventory.workers.find((candidate) => candidate.name === worker.name)?.extensions ?? []).map((key) => `worker:${worker.name}:${key}`)),
    ...workers.flatMap((worker) => worker.runner ? (inventory.runners.find((runner) => runner.name === worker.runner!.name)?.extensions ?? []).map((key) => `runner:${worker.runner!.name}:${key}`) : []),
  ];
  const capabilitiesDigest = digestOf(host);
  const bindingsDigest = digestOf(bindings);
  const core: Omit<OpenFactoryPlan, "flowDefinition" | "flowExport"> = {
    format: OPEN_FACTORY_PLAN_FORMAT,
    approval: "not-granted",
    binding: {
      factoryDigest,
      files: bytes.size,
      hostRevision: options.hostRevision ?? null,
      specVersion: inspection.spec.pin.specVersion,
      specRevision: inspection.spec.pin.revision,
      inspectionFormat: inspection.format,
      host: { ...host.host },
      capabilitiesDigest,
      bindingsDigest,
      configurationDigest: digestOf({ factoryDigest, capabilitiesDigest, bindingsDigest }),
    },
    factory: { name: inventory.factory.name, description: inventory.factory.description },
    rootWorker,
    entry,
    workers,
    stages,
    unreachableStages,
    repositories: { prepared: sortRepos(planner.prepared.values()), deferred: sortRepos(deferred.values()) },
    secrets: [...planner.secrets].sort(),
    uninterpretedExtensions: [...new Set(extensions)].sort(),
    bounds: { maxStageAttempts, maxTransitions: stages.length * maxStageAttempts },
  };
  const exported = flowExport(core, options.flowDefinitionId);
  const plan: OpenFactoryPlan = deepFreeze({ ...core, flowDefinition: exported.definition, flowExport: exported.definition ? { exported: true as const } : { exported: false as const, reasons: exported.reasons } });
  return deepFreeze({ format: OPEN_FACTORY_PLAN_RESULT_FORMAT, status: "planned", factoryDigest, plan, planDigest: openFactoryPlanDigest(plan), diagnostics: [], inspection });
}
