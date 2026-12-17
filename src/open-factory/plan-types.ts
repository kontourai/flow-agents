// Public types for `@kontourai/flow-agents/open-factory-plan`.
//
// A plan is a bounded, revision-bound description of one local run of an Open Factory 0.2.0
// blueprint that a host has declared it can enforce. It never grants access, credentials or
// approval. Human pauses and verified evidence are separate things in every type below.
import type { FlowDefinition, FlowExpectation } from "@kontourai/flow";
import type { OpenFactoryHarnessAuth, OpenFactoryHookSource, OpenFactoryInspection, OpenFactoryNetworkPolicy, OpenFactorySettingSource, OpenFactoryTextDigest } from "./types.js";

export type { FlowDefinition, FlowExpectation };

export const OPEN_FACTORY_PLAN_FORMAT = "kontourai.open-factory-plan.v1" as const;
export const OPEN_FACTORY_PLAN_RESULT_FORMAT = "kontourai.open-factory-plan-result.v1" as const;
export const OPEN_FACTORY_HOST_CAPABILITIES_FORMAT = "kontourai.open-factory-host-capabilities.v1" as const;
export const OPEN_FACTORY_RUN_FORMAT = "kontourai.open-factory-run.v1" as const;

/**
 * What a host can enforce, declared explicitly. Every list is an allowlist matched exactly; there
 * are no wildcards, and anything not declared is treated as unsupported.
 */
export interface OpenFactoryHostCapabilities {
  readonly format: typeof OPEN_FACTORY_HOST_CAPABILITIES_FORMAT;
  /** Recorded in the plan so a plan names the host it was checked against. */
  readonly host: { readonly name: string; readonly version: string };
  /** `inline` runs a stage in the scope worker's session; `childRun` dispatches a different worker. */
  readonly execution: { readonly inline: boolean; readonly childRun: boolean };
  /** Whether the host can pause a run until an identified human responds. */
  readonly humanPause: boolean;
  /**
   * Agent harnesses the host can run. `harness: null` is the host's default harness, which
   * `model: <id>` selects. A model of `""` must be listed to accept "the harness environment default".
   */
  readonly agents: ReadonlyArray<{
    readonly harness: string | null;
    readonly models: readonly string[];
    readonly reasoningLevels: readonly string[];
    readonly auth: ReadonlyArray<"secret" | "environment">;
  }>;
  /** Factory runner names the host provides exactly as their runner file declares them. */
  readonly runners: readonly string[];
  /** Repositories the host can prepare. `codeForge` is always explicit. */
  readonly repositories: ReadonlyArray<{ readonly codeForge: string; readonly owner: string; readonly name: string }>;
  /** Secret names the host can supply at run time. Values are never part of planning. */
  readonly secrets: readonly string[];
  /** Whether the host can give each worker exactly its effective skill set and nothing else. */
  readonly scopedSkills: boolean;
  /** Network policy modes the host can enforce. A Factory with no policy needs none of them. */
  readonly network: { readonly denyAll: boolean; readonly allowHosts: boolean; readonly denyHosts: boolean };
  /** Hook profiles the host enforces, for strict and non-strict sources alike (SPEC §4). */
  readonly hooks: ReadonlyArray<{
    readonly format: string;
    readonly sources: ReadonlyArray<"repository" | "absolute-path">;
    readonly deferred: boolean;
    readonly onAsk: ReadonlyArray<"deny" | "fail_run">;
  }>;
}

/**
 * Host-supplied meaning for things the spec leaves to prose. The planner never infers any of it.
 * Every binding must apply to a planned stage, gate or route; one that does not is refused.
 */
export interface OpenFactoryPlanBindings {
  /** Closed answer vocabularies for human gates, keyed by stage, then gate name. */
  readonly gates?: Readonly<Record<string, Readonly<Record<string, { readonly answers: readonly string[] }>>>>;
  /**
   * Ordered conditional routes bound to one gate's answers, keyed by stage. Each answer of that
   * gate selects exactly one edge, identified by its authored `order` and `target`, and every edge
   * must be selected by at least one answer. The `when` prose is kept verbatim and never evaluated.
   */
  readonly decisions?: Readonly<Record<string, { readonly gate: string; readonly routes: Readonly<Record<string, { readonly order: number; readonly target: string }>> }>>;
  /** Evidence a stage must have verified before its gates open, as published Flow expectations. */
  readonly evidence?: Readonly<Record<string, readonly FlowExpectation[]>>;
}

export interface OpenFactoryPlanOptions {
  readonly host: OpenFactoryHostCapabilities;
  readonly bindings?: OpenFactoryPlanBindings;
  /** A host-asserted label for the snapshot, such as a commit SHA. Recorded, never verified. */
  readonly hostRevision?: string;
  /** Attempts allowed per stage, including route-backs. Default 3, ceiling 100. */
  readonly maxStageAttempts?: number;
  /** Request a Flow definition export under this id; it is produced only when lossless. */
  readonly flowDefinitionId?: string;
}

/**
 * - `inspection`: the inspector did not report the snapshot `complete`.
 * - `unsupported`: valid Open Factory content outside this planner's subset.
 * - `capability`: the host did not declare that it can enforce a requirement.
 * - `unbound`: prose that needs explicit meaning has none, or a binding applies to nothing.
 */
export type OpenFactoryPlanDiagnosticCategory = "inspection" | "unsupported" | "capability" | "unbound";

export interface OpenFactoryPlanDiagnostic {
  readonly category: OpenFactoryPlanDiagnosticCategory;
  readonly code: string;
  readonly message: string;
  readonly hint: string;
  /** What the diagnostic is about, for example `stage:inspect` or `worker:foreman`. */
  readonly subject?: string;
  readonly file?: string;
  readonly pointer?: string;
  readonly rule?: string;
}

export interface OpenFactoryPlanResult {
  readonly format: typeof OPEN_FACTORY_PLAN_RESULT_FORMAT;
  readonly status: "planned" | "blocked";
  /** sha256 over the supplied files (see `openFactoryFilesDigest`); null when inspection was not complete. */
  readonly factoryDigest: string | null;
  readonly plan: OpenFactoryPlan | null;
  /** `openFactoryPlanDigest(plan)`, which a run state binds to; null when blocked. */
  readonly planDigest: string | null;
  readonly diagnostics: readonly OpenFactoryPlanDiagnostic[];
  readonly inspection: OpenFactoryInspection;
}

export interface OpenFactoryRepositoryBinding {
  readonly codeForge: string;
  readonly owner: string;
  readonly name: string;
}

export type OpenFactoryPlannedSelection =
  | { readonly kind: "model"; readonly model: string; readonly source: OpenFactorySettingSource }
  | {
    readonly kind: "harness";
    /** Null selects the host's default harness. */
    readonly harness: string | null;
    readonly model: string;
    readonly reasoningLevel: string | null;
    readonly auth: OpenFactoryHarnessAuth | null;
    readonly sources: { readonly type: OpenFactorySettingSource; readonly model: OpenFactorySettingSource; readonly reasoningLevel: OpenFactorySettingSource | null; readonly auth: OpenFactorySettingSource | null };
  };

export interface OpenFactoryPlannedWorker {
  readonly name: string;
  readonly file: string;
  readonly body: OpenFactoryTextDigest;
  readonly selection: OpenFactoryPlannedSelection;
  /** Null runs in the host's default environment. */
  readonly runner: { readonly name: string; readonly file: string; readonly source: OpenFactorySettingSource } | null;
  /** `source: "default"` means omitted everywhere; a cleared list keeps the level that cleared it. */
  readonly secrets: { readonly names: readonly string[]; readonly source: OpenFactorySettingSource };
  readonly requiredRepos: { readonly repositories: readonly OpenFactoryRepositoryBinding[]; readonly source: OpenFactorySettingSource };
  readonly networkPolicy: OpenFactoryNetworkPolicy & { readonly source: OpenFactorySettingSource };
  /** Effective worker hooks, then Factory hooks, in order. */
  readonly hooks: ReadonlyArray<Omit<OpenFactoryHookSource, "repository"> & { readonly repository: OpenFactoryRepositoryBinding | null }>;
  readonly skills: ReadonlyArray<{ readonly name: string; readonly file: string; readonly scope: "factory" | "worker"; readonly shadows: string | null }>;
}

export interface OpenFactoryPlannedPause {
  readonly gate: string;
  readonly order: number;
  readonly prompt: string;
  /** The gate's response description, verbatim. */
  readonly outputs: string;
  /** A bound closed vocabulary, or null when any identified response satisfies the pause. */
  readonly answers: readonly string[] | null;
}

export type OpenFactoryPlannedRoute =
  | { readonly kind: "always"; readonly target: string }
  | {
    readonly kind: "decision";
    readonly gate: string;
    readonly edges: ReadonlyArray<{ readonly order: number; readonly target: string; readonly when: string; readonly answers: readonly string[] }>;
  };

export interface OpenFactoryPlannedStage {
  readonly name: string;
  readonly displayName: string | null;
  readonly description: string | null;
  readonly worker: string;
  readonly execution: "inline" | "child-run";
  readonly inputs: string | null;
  readonly outputs: string | null;
  readonly prompt: { readonly source: "inline"; readonly text: string } | ({ readonly source: "file"; readonly file: string } & OpenFactoryTextDigest);
  /** Verified by the host's evidence verifier before any pause opens. A human response never satisfies these. */
  readonly evidence: readonly FlowExpectation[];
  /** Unconditional human pauses, in authored order. */
  readonly pauses: readonly OpenFactoryPlannedPause[];
  readonly route: OpenFactoryPlannedRoute;
}

export interface OpenFactoryPlan {
  readonly format: typeof OPEN_FACTORY_PLAN_FORMAT;
  /** Always `"not-granted"`: a plan states what a host can enforce, not permission to run. */
  readonly approval: "not-granted";
  readonly binding: {
    readonly factoryDigest: string;
    readonly files: number;
    readonly hostRevision: string | null;
    readonly specVersion: string;
    readonly specRevision: string;
    readonly inspectionFormat: string;
    readonly host: { readonly name: string; readonly version: string };
    readonly capabilitiesDigest: string;
    readonly bindingsDigest: string;
    /** sha256 over the factory, capabilities and bindings digests; the Flow definition version. */
    readonly configurationDigest: string;
  };
  readonly factory: { readonly name: string; readonly description: string | null };
  readonly rootWorker: string;
  readonly entry: string;
  /** Workers that drive or staff a planned stage, by name. */
  readonly workers: readonly OpenFactoryPlannedWorker[];
  /** Stages reachable from the entry, in authored order. */
  readonly stages: readonly OpenFactoryPlannedStage[];
  /** Disconnected stages; only automations or benchmarks could enter them, and neither is planned. */
  readonly unreachableStages: readonly string[];
  readonly repositories: { readonly prepared: readonly OpenFactoryRepositoryBinding[]; readonly deferred: readonly OpenFactoryRepositoryBinding[] };
  /** Secret names the run needs the host to supply. */
  readonly secrets: readonly string[];
  /** `x-` keys the inspector reported, by owner. They are carried, not interpreted. */
  readonly uninterpretedExtensions: readonly string[];
  readonly bounds: { readonly maxStageAttempts: number; readonly maxTransitions: number };
  readonly flowDefinition: FlowDefinition | null;
  readonly flowExport: { readonly exported: true } | { readonly exported: false; readonly reasons: readonly string[] };
}

// ------------------------------------------------------------------------------------------------
// Runs

export type OpenFactoryRunStatus = "active" | "completed" | "failed" | "blocked" | "canceled";
export type OpenFactoryRunPhase = "work" | "evidence" | "pause";

export type OpenFactoryRunRecord =
  | { readonly type: "stage-started"; readonly stage: string; readonly attempt: number }
  | { readonly type: "stage-completed"; readonly stage: string; readonly attempt: number; readonly output: string | null }
  | { readonly type: "stage-failed"; readonly stage: string; readonly attempt: number; readonly reason: string }
  | { readonly type: "evidence-verified"; readonly stage: string; readonly attempt: number; readonly check: string; readonly verdict: "pass" | "fail"; readonly verifier: string; readonly ref: string }
  | { readonly type: "human-responded"; readonly stage: string; readonly attempt: number; readonly gate: string; readonly answer: string; readonly responder: string; readonly note: string | null }
  | { readonly type: "routed"; readonly from: string; readonly attempt: number; readonly to: string; readonly via: { readonly kind: "always" } | { readonly kind: "decision"; readonly gate: string; readonly answer: string; readonly order: number } }
  | { readonly type: "budget-exceeded"; readonly stage: string; readonly attempts: number }
  | { readonly type: "canceled"; readonly stage: string | null; readonly attempt: number | null; readonly by: string; readonly reason: string };

export interface OpenFactoryRunState {
  readonly format: typeof OPEN_FACTORY_RUN_FORMAT;
  readonly planDigest: string;
  readonly status: OpenFactoryRunStatus;
  /** Where the run is; null once it is terminal. `index` counts evidence checks or pauses within a phase. */
  readonly cursor: { readonly stage: string; readonly attempt: number; readonly phase: OpenFactoryRunPhase; readonly index: number } | null;
  /** Set while the host reports the current step pending; cleared by any progress. */
  readonly waiting: { readonly on: OpenFactoryRunPhase; readonly stage: string; readonly attempt: number; readonly since: number } | null;
  readonly attempts: Readonly<Record<string, number>>;
  readonly transitions: number;
  /** Append-only. Failed attempts, route-backs, responses and cancellation are all kept. */
  readonly history: readonly OpenFactoryRunRecord[];
}

export type OpenFactoryRunEvent =
  | { readonly type: "wait"; readonly stage: string; readonly attempt: number }
  | { readonly type: "stage-completed"; readonly stage: string; readonly attempt: number; readonly output?: string | null }
  | { readonly type: "stage-failed"; readonly stage: string; readonly attempt: number; readonly reason: string }
  | { readonly type: "evidence-verified"; readonly stage: string; readonly attempt: number; readonly check: string; readonly verdict: "pass" | "fail"; readonly verifier: string; readonly ref: string }
  | { readonly type: "human-responded"; readonly stage: string; readonly attempt: number; readonly gate: string; readonly answer: string; readonly responder: string; readonly note?: string | null }
  | { readonly type: "cancel"; readonly by: string; readonly reason: string };

export type OpenFactoryRunEventResult =
  | { readonly accepted: true; readonly state: OpenFactoryRunState }
  | { readonly accepted: false; readonly code: string; readonly message: string; readonly state: OpenFactoryRunState };

/** What a host does for each step. Returning `pending` leaves the run waiting at that step. */
export interface OpenFactoryRunHost {
  runStage(request: { readonly stage: OpenFactoryPlannedStage; readonly worker: OpenFactoryPlannedWorker; readonly scopeWorker: string; readonly attempt: number; readonly binding: OpenFactoryPlan["binding"] }):
    Promise<{ readonly status: "pending" } | { readonly status: "completed"; readonly output?: string | null } | { readonly status: "failed"; readonly reason: string }>;
  verifyEvidence(request: { readonly stage: string; readonly attempt: number; readonly expectation: FlowExpectation; readonly binding: OpenFactoryPlan["binding"] }):
    Promise<{ readonly status: "pending" } | { readonly status: "verified"; readonly verdict: "pass" | "fail"; readonly verifier: string; readonly ref: string }>;
  requestHumanResponse(request: { readonly stage: string; readonly attempt: number; readonly pause: OpenFactoryPlannedPause; readonly binding: OpenFactoryPlan["binding"] }):
    Promise<{ readonly status: "pending" } | { readonly status: "responded"; readonly answer: string; readonly responder: string; readonly note?: string | null } | { readonly status: "canceled"; readonly by: string; readonly reason: string }>;
}
