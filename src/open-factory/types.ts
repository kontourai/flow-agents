// Public result types for `@kontourai/flow-agents/open-factory-inspection`.
//
// The result is a read-only description of what an Open Factory 0.2.0 project declares. It carries
// names, references, prose and digests, never secret values, and it never approves execution.
import type { OpenFactorySpecPin } from "./spec-pin.js";
import type { JsonValue } from "./yaml-document.js";

export type { JsonValue };

export const OPEN_FACTORY_INSPECTION_FORMAT = "kontourai.open-factory-inspection.v1" as const;

/**
 * - `invalid`: the project violates the pinned spec or schemas.
 * - `unsupported`: valid Open Factory content outside what this inspector supports (including other spec versions).
 * - `unresolved`: the project names something only a runtime can resolve, such as a hosted shared component.
 * - `refused`: the inspector would not read something (symlink, special file, path escape, size or count limit).
 */
export type OpenFactoryDiagnosticCategory = "invalid" | "unsupported" | "unresolved" | "refused";

export interface OpenFactoryDiagnostic {
  readonly severity: "error" | "warning";
  readonly category: OpenFactoryDiagnosticCategory;
  /** Stable machine-readable code, for example `schema.additionalProperties` or `blueprint.end-unreachable`. */
  readonly code: string;
  readonly message: string;
  /** What the author or host can do next. */
  readonly hint: string;
  /** Factory-relative POSIX path of the file concerned. */
  readonly file?: string;
  /** JSON Pointer into the file's YAML document or frontmatter. */
  readonly pointer?: string;
  readonly line?: number;
  readonly column?: number;
  /** The SPEC.md section or pinned schema location that states the rule. */
  readonly rule?: string;
}

/**
 * - `complete`: every declared resource was read, validated and resolved locally.
 * - `incomplete`: nothing invalid was found, but something is unresolved, unsupported or refused; the inventory has gaps.
 * - `invalid`: at least one `invalid` error. The inventory, when present, is for diagnosis only.
 * - `unsupported`: the project declares a spec version other than 0.2.0; no inventory is produced.
 */
export type OpenFactoryInspectionStatus = "complete" | "incomplete" | "invalid" | "unsupported";

export interface OpenFactoryInspectionLimits {
  /** Directory entries listed across the whole walk. */
  readonly maxEntries: number;
  /** Bytes of any one file. */
  readonly maxFileBytes: number;
  /** Bytes read across all files. */
  readonly maxTotalBytes: number;
  readonly maxYamlNodes: number;
  readonly maxYamlDepth: number;
  /** Blueprint stages across all scopes. */
  readonly maxStages: number;
  /** Blueprint scope nesting depth. */
  readonly maxScopeDepth: number;
  /** Diagnostics retained; further diagnostics are counted, not kept. */
  readonly maxDiagnostics: number;
}

export interface OpenFactoryInspection {
  readonly format: typeof OPEN_FACTORY_INSPECTION_FORMAT;
  readonly status: OpenFactoryInspectionStatus;
  /** Always `"not-granted"`. Inspection never approves execution, provider grants or gate enforcement. */
  readonly executionApproval: "not-granted";
  readonly spec: {
    /** `schemaVersion` as declared in factory.yaml, or null when absent or not a string. */
    readonly declaredVersion: string | null;
    readonly supportedVersion: OpenFactorySpecPin["specVersion"];
    readonly pin: OpenFactorySpecPin;
  };
  readonly limits: OpenFactoryInspectionLimits;
  readonly summary: {
    readonly errors: number;
    readonly warnings: number;
    readonly byCategory: Readonly<Record<OpenFactoryDiagnosticCategory, number>>;
    /** Diagnostics beyond `limits.maxDiagnostics` that were counted but not kept. */
    readonly droppedDiagnostics: number;
    readonly filesRead: number;
    readonly bytesRead: number;
  };
  readonly diagnostics: readonly OpenFactoryDiagnostic[];
  readonly inventory: OpenFactoryInventory | null;
}

/** Where an effective setting came from in the inheritance chain. */
export type OpenFactorySettingSource = "factory" | "workerDefaults" | "worker" | "automation" | "scorerDefaults" | "scorer" | "benchmark" | "default";

/**
 * An effective setting: resolved locally, or dependent on a shared component the inspector does not fetch.
 * For a resolved value, `source` is the deepest level that set it.
 */
export type OpenFactoryEffective<T> =
  | { readonly resolved: true; readonly value: T; readonly source: OpenFactorySettingSource }
  | { readonly resolved: false; readonly reason: string };

export interface OpenFactoryHarnessAuth {
  readonly source: "secret" | "environment";
  readonly secretName: string | null;
}

export type OpenFactoryModelSelection =
  | {
    /** `model: <id>` shorthand: the runtime's default agent harness with this model. */
    readonly kind: "model";
    readonly model: string;
    readonly source: OpenFactorySettingSource;
  }
  | {
    readonly kind: "harness";
    /** Null when the harness type is the runtime default, inherited from a `model` shorthand. */
    readonly type: string | null;
    /** Empty string defers to the harness environment default; null means none was set. */
    readonly model: string | null;
    readonly reasoningLevel: string | null;
    readonly auth: OpenFactoryHarnessAuth | null;
    readonly sources: {
      readonly type: OpenFactorySettingSource;
      readonly model: OpenFactorySettingSource;
      readonly reasoningLevel: OpenFactorySettingSource | null;
      readonly auth: OpenFactorySettingSource | null;
    };
    /** True when the type was overridden but other fields were inherited from a different harness type. */
    readonly mixesHarnessTypes: boolean;
  };

export interface OpenFactoryRepositoryRef {
  readonly owner: string;
  readonly name: string;
  readonly codeForge: string | null;
}

export interface OpenFactoryMcpServer {
  readonly name: string;
  readonly transport: "stdio" | "remote";
  readonly command: string | null;
  readonly args: readonly string[];
  /** Scheme, host and path only; credentials, query and fragment are removed. */
  readonly url: string | null;
  /** Names only. Values are never returned. */
  readonly envNames: readonly string[];
  /** Names only. Values are never returned. */
  readonly headerNames: readonly string[];
}

export interface OpenFactoryHookSource {
  readonly format: string;
  readonly path: string;
  readonly repository: OpenFactoryRepositoryRef | null;
  readonly strict: boolean;
  readonly onAsk: "deny" | "fail_run";
  readonly allowDeferred: boolean;
  /** Which declaration contributed this hook to the effective list. */
  readonly origin: "worker" | "workerDefaults" | "factory";
}

export interface OpenFactoryNetworkPolicy {
  /** `deny-all` for `{}` (all non-platform egress denied); `none` when no policy applies. */
  readonly mode: "none" | "deny-all" | "hosts";
  readonly allowedHosts: readonly string[];
  /** Preserve an explicit empty allowlist even when the policy also supplies a denylist. */
  readonly emptyAllowlist?: true;
  readonly deniedHosts: readonly string[];
}

export interface OpenFactoryExecution {
  readonly selection: OpenFactoryEffective<OpenFactoryModelSelection>;
  readonly runner: OpenFactoryEffective<string | null>;
  readonly secrets: OpenFactoryEffective<readonly string[]>;
  readonly mcpServers: OpenFactoryEffective<readonly OpenFactoryMcpServer[]>;
  readonly requiredRepos: OpenFactoryEffective<readonly OpenFactoryRepositoryRef[]>;
  readonly networkPolicy: OpenFactoryEffective<OpenFactoryNetworkPolicy>;
  /** Effective worker hooks followed by Factory-level hooks, in order. */
  readonly hooks: readonly OpenFactoryHookSource[];
}

export interface OpenFactoryTextDigest {
  readonly sha256: string;
  readonly bytes: number;
}

export type OpenFactoryWorkerRole = "foreman" | "triage" | "spec" | "implement" | "review" | "verify" | "custom";

export interface OpenFactorySkill {
  readonly name: string;
  readonly directory: string;
  readonly file: string;
  readonly scope: "factory" | "worker";
  readonly worker: string | null;
  readonly description: string | null;
}

export interface OpenFactoryWorker {
  readonly name: string;
  readonly file: string;
  readonly description: string | null;
  /** The shared worker reference this worker extends, which the inspector does not fetch. */
  readonly extends: string | null;
  readonly role: OpenFactoryEffective<OpenFactoryWorkerRole>;
  readonly params: Readonly<Record<string, JsonValue>>;
  readonly spawnableBy: OpenFactoryEffective<{ readonly mode: "foreman-only" | "none" | "allowlist" | "blueprint"; readonly workers: readonly string[] }>;
  readonly execution: OpenFactoryExecution;
  /** Skills this worker sees after worker-scoped skills take precedence over Factory-wide ones. */
  readonly skills: ReadonlyArray<OpenFactorySkill & { readonly shadows: string | null }>;
  /** The Markdown body: the prompt, or `additional_instructions` for a worker that extends a shared one. */
  readonly body: OpenFactoryTextDigest & { readonly role: "prompt" | "additional-instructions" | "empty" };
  readonly extensions: readonly string[];
}

export type OpenFactoryWorkerReference = { readonly kind: "local"; readonly name: string } | { readonly kind: "shared"; readonly reference: string };

export interface OpenFactoryBlueprintEdge {
  readonly target: string;
  /** The natural-language condition, verbatim; null for an unconditional transition. */
  readonly when: string | null;
  readonly order: number;
}

export interface OpenFactoryBlueprintGate {
  readonly name: string;
  readonly when: string | null;
  readonly prompt: string;
  readonly outputs: string;
  readonly order: number;
}

export interface OpenFactoryBlueprintImport {
  readonly reference: string;
  readonly params: Readonly<Record<string, JsonValue>>;
  readonly staffing: Readonly<Record<string, string>>;
  readonly workers: Readonly<Record<string, string>>;
  readonly gateOverrides: Readonly<Record<string, JsonValue>>;
}

export interface OpenFactoryBlueprintStage {
  readonly name: string;
  readonly displayName: string | null;
  readonly description: string | null;
  readonly kind: "leaf" | "scope" | "import";
  /** Null for an imported scope, whose worker comes from the shared blueprint. */
  readonly worker: OpenFactoryWorkerReference | null;
  /** `inline` when the stage worker is the scope worker; `child-run` otherwise; `imported` for an imported scope. */
  readonly execution: "inline" | "child-run" | "imported";
  readonly inputs: string | null;
  readonly outputs: string | null;
  readonly prompt: { readonly source: "inline"; readonly text: string } | ({ readonly source: "file"; readonly file: string } & Partial<OpenFactoryTextDigest>) | null;
  readonly gates: readonly OpenFactoryBlueprintGate[];
  readonly edges: readonly OpenFactoryBlueprintEdge[];
  readonly scope: OpenFactoryBlueprintScope | null;
  readonly import: OpenFactoryBlueprintImport | null;
}

export interface OpenFactoryBlueprintScope {
  /** Stage names from the root to this scope; empty for the root scope. */
  readonly path: readonly string[];
  readonly worker: OpenFactoryWorkerReference;
  readonly entry: readonly OpenFactoryBlueprintEdge[];
  /** Stages in declaration order. */
  readonly stages: readonly OpenFactoryBlueprintStage[];
  /** Stages reachable from the entry, in breadth-first order. Disconnected stages are permitted. */
  readonly reachable: readonly string[];
  readonly endReachable: boolean;
}

export interface OpenFactoryHandoff {
  readonly stage: string;
  readonly scopePath: readonly string[];
  readonly from: OpenFactoryWorkerReference;
  readonly to: OpenFactoryWorkerReference;
  readonly inputs: string | null;
  readonly outputs: string | null;
}

export interface OpenFactoryBlueprint {
  /** `shared` when the whole root graph comes from `blueprint.extends`, which the inspector does not fetch. */
  readonly source: "inline" | "shared";
  readonly import: OpenFactoryBlueprintImport | null;
  readonly root: OpenFactoryBlueprintScope | null;
  readonly stageNames: readonly string[];
  /** Child-run dispatches: a stage whose worker differs from its scope's worker. */
  readonly handoffs: readonly OpenFactoryHandoff[];
  /** True when an imported scope or root extension leaves part of the graph to a runtime. */
  readonly hasUnresolvedImports: boolean;
}

export interface OpenFactoryTrigger {
  readonly provider: string;
  readonly event: string;
  readonly filter: JsonValue | null;
  readonly schedule: { readonly name: string | null; readonly cron: string } | null;
}

export interface OpenFactoryAutomation {
  readonly name: string;
  readonly file: string;
  readonly displayName: string | null;
  readonly enabled: boolean;
  /** A defaulted worker target is the foreman; `worker` is null when no single local foreman is known. */
  readonly target: { readonly kind: "worker"; readonly worker: string | null; readonly defaulted: boolean } | { readonly kind: "stage"; readonly stage: string };
  readonly triggers: readonly OpenFactoryTrigger[];
  /** Effective execution for worker targets; null for stage targets (which run as the stage's worker without overrides) and when the target worker is not inspectable. */
  readonly execution: OpenFactoryExecution | null;
  readonly prompt: OpenFactoryTextDigest;
  readonly extensions: readonly string[];
}

export interface OpenFactoryRunner {
  readonly name: string;
  readonly file: string;
  readonly description: string | null;
  readonly os: "linux" | "macos" | "windows";
  readonly arch: "x86_64" | "aarch64" | null;
  readonly dockerImage: string | null;
  readonly registryCredentialSecretName: string | null;
  readonly macVersion: string | null;
  readonly instanceShape: { readonly vcpus: number; readonly memoryGb: number } | null;
  readonly computerUse: boolean;
  /** Declared sandbox setup commands, verbatim. They are never run by the inspector. */
  readonly setupCommands: ReadonlyArray<string | null>;
  readonly extensions: readonly string[];
}

export interface OpenFactoryWebhook {
  readonly name: string;
  readonly file: string;
  readonly authMode: "token" | "url-token" | "signature";
  readonly signatureScheme: string | null;
  readonly secretName: string;
  readonly deliveryIdHeader: string | null;
  readonly enabled: boolean;
}

export interface OpenFactoryScorer {
  readonly name: string;
  readonly slug: string;
  readonly file: string;
  readonly description: string | null;
  readonly target: { readonly kind: "workers"; readonly workers: readonly string[] } | { readonly kind: "stages"; readonly stages: readonly string[] } | { readonly kind: "task" };
  readonly output: "classification";
  readonly labels: ReadonlyArray<{ readonly value: string; readonly score: number; readonly description: string | null; readonly passing: boolean }>;
  readonly passingScore: number;
  readonly samplingRate: number;
  readonly model: OpenFactoryEffective<string | null>;
  readonly runner: OpenFactoryEffective<string | null>;
  readonly secrets: OpenFactoryEffective<readonly string[]>;
  readonly mcpServers: OpenFactoryEffective<readonly OpenFactoryMcpServer[]>;
  readonly rubric: OpenFactoryTextDigest;
}

export interface OpenFactoryBenchmarkTask {
  readonly slug: string;
  readonly file: string;
  readonly title: string;
  readonly tags: readonly string[];
  readonly startingRepoRefs: ReadonlyArray<{ readonly codeForge: string; readonly owner: string; readonly repo: string; readonly ref: string }>;
  readonly prompt: OpenFactoryTextDigest;
  readonly successCriteria: OpenFactoryTextDigest;
}

export interface OpenFactoryBenchmarkSuite {
  readonly slug: string;
  readonly name: string;
  readonly file: string;
  readonly description: string | null;
  readonly target: { readonly kind: "worker"; readonly worker: string } | { readonly kind: "stage"; readonly stage: string } | { readonly kind: "task" };
  readonly correctnessScorer: { readonly runner: string | null; readonly model: string | null } | null;
  readonly configurations: ReadonlyArray<{
    readonly name: string;
    readonly workers: ReadonlyArray<{ readonly worker: string; readonly selection: OpenFactoryModelSelection }>;
  }>;
  readonly tasks: readonly OpenFactoryBenchmarkTask[];
}

export interface OpenFactoryCapabilities {
  readonly repositories: ReadonlyArray<OpenFactoryRepositoryRef & { readonly deferred: boolean; readonly requiredBy: readonly string[] }>;
  /** Secret names and who asks for them. Values are never read. */
  readonly secrets: ReadonlyArray<{ readonly name: string; readonly requestedBy: readonly string[] }>;
  readonly mcpServers: ReadonlyArray<OpenFactoryMcpServer & { readonly declaredBy: string }>;
  readonly hooks: ReadonlyArray<Omit<OpenFactoryHookSource, "origin"> & { readonly declaredBy: string }>;
  readonly networkPolicies: ReadonlyArray<OpenFactoryNetworkPolicy & { readonly declaredBy: string }>;
  readonly cloudProviders: {
    readonly gcp: { readonly projectNumber: string; readonly serviceAccountEmail: string | null; readonly workloadIdentityFederationPoolId: string; readonly workloadIdentityFederationProviderId: string } | null;
    readonly aws: { readonly roleArn: string } | null;
  };
  readonly integrations: readonly string[];
  readonly computerUseRunners: readonly string[];
  readonly inboundWebhooks: readonly string[];
  readonly triggers: ReadonlyArray<OpenFactoryTrigger & { readonly automation: string; readonly enabled: boolean }>;
}

export interface OpenFactoryInventory {
  readonly factory: {
    readonly name: string;
    readonly description: string | null;
    readonly codeForges: readonly string[];
    readonly extensions: readonly string[];
  };
  readonly workers: readonly OpenFactoryWorker[];
  readonly skills: readonly OpenFactorySkill[];
  readonly blueprint: OpenFactoryBlueprint | null;
  readonly automations: readonly OpenFactoryAutomation[];
  readonly runners: readonly OpenFactoryRunner[];
  readonly webhooks: readonly OpenFactoryWebhook[];
  readonly scorers: readonly OpenFactoryScorer[];
  readonly benchmarks: readonly OpenFactoryBenchmarkSuite[];
  readonly capabilities: OpenFactoryCapabilities;
  /** Files that exist in the layout but were left out of the inventory because of an error diagnostic. */
  readonly rejectedFiles: ReadonlyArray<{ readonly file: string; readonly kind: string }>;
}
