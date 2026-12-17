// Phase two: pure analysis of a collected snapshot. Every resource is validated against its pinned
// schema, then the cross-file invariants and inheritance rules SPEC.md states beyond JSON Schema
// are applied. Nothing here performs I/O, resolves a secret or fetches a shared component.
import type { FactorySnapshot, FileSlot, LoadedFile, NamedSlot } from "./collect.js";
import type { DiagnosticSink } from "./diagnostics.js";
import { loadPinnedOpenFactorySchemas, SchemaEvaluationBudgetError, type PinnedSchemaSet, type SchemaIssue } from "./schema-evaluator.js";
import { sha256 } from "./project-source.js";
import { OPEN_FACTORY_SPEC_VERSION, type OpenFactorySchemaFile } from "./spec-pin.js";
import type {
  OpenFactoryAutomation, OpenFactoryBenchmarkSuite, OpenFactoryBlueprint, OpenFactoryBlueprintEdge, OpenFactoryBlueprintGate,
  OpenFactoryBlueprintImport, OpenFactoryBlueprintScope, OpenFactoryBlueprintStage, OpenFactoryCapabilities,
  OpenFactoryEffective, OpenFactoryExecution, OpenFactoryHandoff, OpenFactoryHarnessAuth, OpenFactoryHookSource, OpenFactoryInspectionLimits,
  OpenFactoryInventory, OpenFactoryMcpServer, OpenFactoryModelSelection, OpenFactoryNetworkPolicy, OpenFactoryRepositoryRef, OpenFactoryRunner,
  OpenFactoryScorer, OpenFactorySettingSource, OpenFactorySkill, OpenFactoryTextDigest, OpenFactoryTrigger, OpenFactoryWebhook, OpenFactoryWorker,
  OpenFactoryWorkerReference, OpenFactoryWorkerRole,
} from "./types.js";
import { normalizeText, orderedKeys, parseStrictYaml, splitFrontmatter, type JsonValue, type YamlFailure } from "./yaml-document.js";

type Obj = { [key: string]: JsonValue };

const isObj = (value: unknown): value is Obj => typeof value === "object" && value !== null && !Array.isArray(value);
const str = (value: unknown): string | null => (typeof value === "string" ? value : null);
const text = (value: unknown): string | null => (typeof value === "string" ? value : null);
const strings = (value: unknown): string[] => (Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : []);
const has = (value: unknown, key: string): boolean => isObj(value) && Object.hasOwn(value, key);
const extensions = (value: unknown): string[] => (isObj(value) ? Object.keys(value).filter((key) => key.startsWith("x-")).sort() : []);
const resolved = <T>(value: T, source: OpenFactorySettingSource): OpenFactoryEffective<T> => ({ resolved: true, value, source });
const unresolved = <T>(reason: string): OpenFactoryEffective<T> => ({ resolved: false, reason });

const SHARED_WORKER_REF = /^warp\/[a-z0-9][a-z0-9_-]*\/[a-z0-9][a-z0-9_-]*@[^@\s][^@\r\n]*$/u;
const HTTP_TOKEN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
/** Credential-bearing request headers a delivery-ID header must not name (SPEC §5.6 names Authorization and Cookie). */
const CREDENTIAL_HEADERS = new Set(["authorization", "proxy-authorization", "cookie", "set-cookie", "x-api-key", "api-key", "x-auth-token", "x-access-token", "x-amz-security-token"]);
const ROLES = new Set<OpenFactoryWorkerRole>(["foreman", "triage", "spec", "implement", "review", "verify", "custom"]);

function digest(value: string): OpenFactoryTextDigest {
  const bytes = new TextEncoder().encode(value);
  return { sha256: sha256(bytes), bytes: bytes.byteLength };
}

function pointerOf(...segments: Array<string | number>): string {
  return segments.map((segment) => `/${String(segment).replace(/~/g, "~0").replace(/\//g, "~1")}`).join("");
}

const KEYWORD_HINTS: Record<string, string> = {
  additionalProperties: "Remove the key or fix its spelling. Runtime-specific data belongs under an \"x-\" extension key (SPEC §1).",
  required: "Add the missing property.",
  type: "Change the value to the expected type; quote values such as numbers or versions that must stay strings.",
  const: "Use the exact value the schema requires.",
  enum: "Use one of the listed values.",
  pattern: "Rewrite the value in the required form.",
  minLength: "Provide a non-empty value.",
  minItems: "Add the required entries.",
  uniqueItems: "Remove the duplicate entry.",
  minimum: "Raise the value to the allowed range.",
  maximum: "Lower the value to the allowed range.",
  propertyNames: "Rename the key.",
  false: "Remove this property; it is not allowed in this form.",
  dependentRequired: "Add the property this one depends on, or remove it.",
};

interface Parsed {
  readonly file: string;
  readonly data: Obj;
  readonly body: string | null;
  /** False when the document failed schema validation; it is then kept out of the inventory. */
  readonly valid: boolean;
  readonly loaded: LoadedFile;
}

interface WorkerRecord {
  readonly name: string;
  readonly file: string;
  /** Undefined when the file could not be read or parsed; the path still establishes identity. */
  readonly parsed?: Parsed;
  readonly skills: NamedSlot[];
}

interface Context {
  readonly sink: DiagnosticSink;
  readonly schemas: PinnedSchemaSet;
  readonly limits: OpenFactoryInspectionLimits;
  readonly snapshot: FactorySnapshot;
  readonly rejected: Array<{ file: string; kind: string }>;
}

export interface AnalysisResult {
  readonly declaredVersion: string | null;
  readonly versionSupported: boolean;
  readonly inventory: OpenFactoryInventory | null;
}

function addYamlFailures(context: Context, file: string, failures: readonly YamlFailure[]): void {
  for (const failure of failures) {
    const category = failure.code === "yaml.alias" || failure.code === "yaml.anchor" || failure.code === "yaml.tag" || failure.code === "yaml.directive" || failure.code === "yaml.complex-key"
      ? "unsupported"
      : failure.code === "yaml.node-limit" || failure.code === "yaml.depth-limit" || failure.code === "yaml.resource-exhaustion" ? "refused" : "invalid";
    const hint = failure.code === "yaml.duplicate-key"
      ? "Remove or rename the repeated key; duplicate mapping keys must be rejected (SPEC §3)."
      : failure.code === "yaml.multiple-documents"
        ? "Keep exactly one YAML document in the file (SPEC §3)."
        : category === "unsupported"
          ? "Write the value out in plain YAML; the inspector supports the JSON-compatible YAML subset."
          : category === "refused"
            ? "Simplify the document or raise maxYamlNodes / maxYamlDepth within their ceilings."
            : "Fix the YAML syntax at the reported position.";
    context.sink.add({ severity: "error", category, code: failure.code, file, message: failure.message, hint, ...(failure.line ? { line: failure.line } : {}), ...(failure.column ? { column: failure.column } : {}) });
  }
}

function addSchemaIssues(context: Context, file: string, issues: readonly SchemaIssue[]): void {
  for (const issue of issues) {
    const advice = KEYWORD_HINTS[issue.keyword] ?? "Adjust the value so exactly one allowed form applies.";
    context.sink.add({
      severity: "error",
      category: "invalid",
      code: `schema.${issue.keyword}`,
      file,
      pointer: issue.pointer || "/",
      message: `${issue.pointer || "(document)"}: ${issue.message}`,
      hint: issue.rule ? `${advice} Rule: ${issue.rule}` : advice,
      rule: issue.schemaPath,
    });
  }
}

function validate(context: Context, file: string, schema: OpenFactorySchemaFile, value: JsonValue): boolean {
  try {
    const issues = context.schemas.validate(schema, value, { maxIssues: 25 });
    addSchemaIssues(context, file, issues);
    return issues.length === 0;
  } catch (error) {
    if (!(error instanceof SchemaEvaluationBudgetError)) throw error;
    context.sink.add({ severity: "error", category: "refused", code: "limit.schema-steps", file, message: `${file} needed more schema evaluation steps than the inspector allows.`, hint: "Reduce the document's size or nesting." });
    return false;
  }
}

function parseYamlResource(context: Context, slot: NamedSlot, schema: OpenFactorySchemaFile, kind: string): Parsed | undefined {
  if (typeof slot.slot !== "object") return undefined;
  const result = parseStrictYaml(slot.slot.text, context.limits);
  if (!result.ok) {
    addYamlFailures(context, slot.file, result.failures);
    context.rejected.push({ file: slot.file, kind });
    return undefined;
  }
  const valid = validate(context, slot.file, schema, result.value);
  if (!isObj(result.value)) {
    context.rejected.push({ file: slot.file, kind });
    return undefined;
  }
  if (!valid) context.rejected.push({ file: slot.file, kind });
  return { file: slot.file, data: result.value, body: null, valid, loaded: slot.slot };
}

function parseMarkdownResource(context: Context, slot: NamedSlot, schema: OpenFactorySchemaFile | null, kind: string): Parsed | undefined {
  if (typeof slot.slot !== "object") return undefined;
  const normalized = normalizeText(slot.slot.text);
  const split = splitFrontmatter(normalized);
  if (!split) {
    context.sink.add({ severity: schema ? "error" : "warning", category: "invalid", code: "frontmatter.missing", file: slot.file, message: `${slot.file} must begin with a "---" line and close its frontmatter with another "---" line.`, hint: "Add the YAML frontmatter fences (SPEC §3); an empty block is an empty mapping." });
    if (schema) context.rejected.push({ file: slot.file, kind });
    return undefined;
  }
  const result = split.frontmatter.trim() === "" ? { ok: true as const, value: {} as JsonValue } : parseStrictYaml(split.frontmatter, context.limits, split.lineOffset);
  if (!result.ok) {
    addYamlFailures(context, slot.file, result.failures);
    if (schema) context.rejected.push({ file: slot.file, kind });
    return undefined;
  }
  const value = result.value === null ? {} : result.value;
  const valid = schema ? validate(context, slot.file, schema, value) : isObj(value);
  if (!isObj(value)) {
    if (!schema) context.sink.add({ severity: "warning", category: "invalid", code: "frontmatter.not-mapping", file: slot.file, message: `${slot.file} frontmatter must be a mapping.`, hint: "Write the frontmatter as key: value pairs." });
    if (schema) context.rejected.push({ file: slot.file, kind });
    return undefined;
  }
  if (!valid && schema) context.rejected.push({ file: slot.file, kind });
  return { file: slot.file, data: value, body: split.body, valid, loaded: slot.slot };
}

// ---------------------------------------------------------------------------------------------
// Effective settings (SPEC §4)

function authOf(value: unknown): OpenFactoryHarnessAuth | null {
  if (!isObj(value)) return null;
  const source = value.source === "secret" || value.source === "environment" ? value.source : null;
  return source ? { source, secretName: str(value.secretName) } : null;
}

function defaultSelection(defaults: Obj): OpenFactoryModelSelection | null {
  if (typeof defaults.model === "string") return { kind: "model", model: defaults.model, source: "workerDefaults" };
  if (isObj(defaults.harness)) {
    const harness = defaults.harness;
    const reasoning = typeof harness.reasoningLevel === "string" && harness.reasoningLevel !== "" ? harness.reasoningLevel : null;
    const auth = authOf(harness.auth);
    return {
      kind: "harness", type: str(harness.type), model: str(harness.model), reasoningLevel: reasoning, auth,
      sources: { type: "workerDefaults", model: "workerDefaults", reasoningLevel: reasoning ? "workerDefaults" : null, auth: auth ? "workerDefaults" : null },
      mixesHarnessTypes: false,
    };
  }
  return null;
}

/** Applies one override level. `model` replaces the selection; `harness` merges field by field. */
function applySelection(parent: OpenFactoryModelSelection, level: OpenFactorySettingSource, data: Obj): OpenFactoryModelSelection {
  if (typeof data.model === "string") return { kind: "model", model: data.model, source: level };
  if (!isObj(data.harness)) return parent;
  const harness = data.harness;
  const base = parent.kind === "harness"
    ? parent
    : { kind: "harness" as const, type: null, model: parent.model, reasoningLevel: null, auth: null, sources: { type: parent.source, model: parent.source, reasoningLevel: null, auth: null }, mixesHarnessTypes: false };
  const sources = { ...base.sources };
  let { type, model, reasoningLevel, auth } = base;
  const typeChanged = typeof harness.type === "string" && harness.type !== base.type;
  if (typeof harness.type === "string") { type = harness.type; sources.type = level; }
  if (typeof harness.model === "string") { model = harness.model; sources.model = level; }
  if (has(harness, "reasoningLevel")) {
    reasoningLevel = typeof harness.reasoningLevel === "string" && harness.reasoningLevel !== "" ? harness.reasoningLevel : null;
    sources.reasoningLevel = level;
  }
  if (has(harness, "auth")) { auth = authOf(harness.auth); sources.auth = level; }
  const inheritedAcross = typeChanged && (sources.model !== level || (reasoningLevel !== null && sources.reasoningLevel !== level) || (auth !== null && sources.auth !== level));
  return { kind: "harness", type, model, reasoningLevel, auth, sources, mixesHarnessTypes: base.mixesHarnessTypes || inheritedAcross };
}

function mcpServersOf(value: unknown): OpenFactoryMcpServer[] {
  if (!isObj(value)) return [];
  return orderedKeys(value).flatMap((name) => {
    const entry = value[name];
    if (!isObj(entry)) return [];
    let url: string | null = null;
    if (typeof entry.url === "string") {
      try {
        const parsed = new URL(entry.url.trim());
        url = `${parsed.protocol}//${parsed.host}${parsed.pathname}`;
      } catch {
        url = "(unparseable URL)";
      }
    }
    return [{
      name,
      transport: typeof entry.command === "string" ? "stdio" as const : "remote" as const,
      command: str(entry.command),
      args: strings(entry.args),
      url,
      envNames: isObj(entry.env) ? Object.keys(entry.env).sort() : [],
      headerNames: isObj(entry.headers) ? Object.keys(entry.headers).sort() : [],
    }];
  });
}

function repoRefsOf(value: unknown): OpenFactoryRepositoryRef[] {
  return Array.isArray(value) ? value.filter(isObj).map((item) => ({ owner: String(item.owner ?? ""), name: String(item.name ?? ""), codeForge: str(item.codeForge) })) : [];
}

function networkPolicyOf(value: unknown): OpenFactoryNetworkPolicy | null {
  if (!isObj(value)) return null;
  const allowedHosts = strings(value.allowedHosts);
  const deniedHosts = strings(value.deniedHosts);
  return {
    mode: !has(value, "allowedHosts") && !has(value, "deniedHosts") ? "deny-all" : "hosts",
    allowedHosts,
    ...(has(value, "allowedHosts") && allowedHosts.length === 0 ? { emptyAllowlist: true } : {}),
    deniedHosts,
  };
}

function hooksOf(value: unknown, origin: OpenFactoryHookSource["origin"]): OpenFactoryHookSource[] {
  if (!Array.isArray(value)) return [];
  return value.filter(isObj).map((hook) => ({
    format: String(hook.format ?? ""),
    path: String(hook.path ?? ""),
    repository: isObj(hook.repository) ? repoRefsOf([hook.repository])[0] : null,
    strict: hook.strict === true,
    onAsk: hook.onAsk === "fail_run" ? "fail_run" as const : "deny" as const,
    allowDeferred: hook.allowDeferred === true,
    origin,
  }));
}

function workerExecution(factory: Obj, worker: Obj, sharedBase: string | null): OpenFactoryExecution {
  const defaults = isObj(factory.workerDefaults) ? factory.workerDefaults : {};
  const fromBase = `inherited from shared worker ${sharedBase}, which the inspector does not fetch`;
  const base = defaultSelection(defaults);
  let selection: OpenFactoryEffective<OpenFactoryModelSelection>;
  if (typeof worker.model === "string") selection = resolved({ kind: "model", model: worker.model, source: "worker" }, "worker");
  else if (sharedBase) selection = unresolved(`Model or harness is ${fromBase}.`);
  else if (!base) selection = unresolved("workerDefaults declares neither model nor harness.");
  else {
    selection = resolved(applySelection(base, "worker", worker), isObj(worker.harness) ? "worker" : "workerDefaults");
  }
  const pick = <T>(key: string, read: (value: JsonValue) => T, fallback: T, inheritNull: boolean): OpenFactoryEffective<T> => {
    const declared = has(worker, key) && !(inheritNull && worker[key] === null);
    if (declared) return resolved(read(worker[key]), "worker");
    if (sharedBase) return unresolved(`${key} is ${fromBase}.`);
    if (has(defaults, key) && !(inheritNull && defaults[key] === null)) return resolved(read(defaults[key]), "workerDefaults");
    return resolved(fallback, "default");
  };
  let networkPolicy: OpenFactoryEffective<OpenFactoryNetworkPolicy>;
  const own = networkPolicyOf(worker.networkPolicy);
  const factoryPolicy = networkPolicyOf(factory.networkPolicy);
  if (own) networkPolicy = resolved(own, "worker");
  else if (sharedBase) networkPolicy = unresolved(`networkPolicy is ${fromBase}.`);
  else if (factoryPolicy) networkPolicy = resolved(factoryPolicy, "factory");
  else networkPolicy = resolved({ mode: "none", allowedHosts: [], deniedHosts: [] }, "default");
  const workerHooks = has(worker, "hooks") ? hooksOf(worker.hooks, "worker") : hooksOf(defaults.hooks, "workerDefaults");
  return {
    selection,
    runner: pick("runner", (value) => str(value), null, true),
    secrets: pick("secrets", strings, [] as string[], false),
    mcpServers: pick("mcpServers", mcpServersOf, [] as OpenFactoryMcpServer[], false),
    requiredRepos: has(worker, "requiredRepos") ? resolved(repoRefsOf(worker.requiredRepos), "worker") : sharedBase ? unresolved(`requiredRepos is ${fromBase}.`) : resolved([], "default"),
    networkPolicy,
    hooks: [...workerHooks, ...hooksOf(factory.hooks, "factory")],
  };
}

function automationExecution(base: OpenFactoryExecution, automation: Obj): OpenFactoryExecution {
  let selection = base.selection;
  if (typeof automation.model === "string") selection = resolved({ kind: "model", model: automation.model, source: "automation" }, "automation");
  else if (isObj(automation.harness)) {
    selection = base.selection.resolved
      ? resolved(applySelection(base.selection.value, "automation", automation), "automation")
      : unresolved(`The automation's harness override merges with a worker selection that is unresolved: ${base.selection.reason}`);
  }
  const override = <T>(current: OpenFactoryEffective<T>, key: string, read: (value: JsonValue) => T, inheritNull: boolean): OpenFactoryEffective<T> =>
    has(automation, key) && !(inheritNull && automation[key] === null) ? resolved(read(automation[key]), "automation") : current;
  const extraRepos = repoRefsOf(automation.requiredRepos);
  return {
    selection,
    runner: override(base.runner, "runner", (value) => str(value), true),
    secrets: override(base.secrets, "secrets", strings, false),
    mcpServers: override(base.mcpServers, "mcpServers", mcpServersOf, false),
    requiredRepos: base.requiredRepos.resolved
      ? resolved([...base.requiredRepos.value, ...extraRepos], extraRepos.length ? "automation" : base.requiredRepos.source)
      : extraRepos.length ? unresolved(`${base.requiredRepos.reason} The automation adds ${extraRepos.length} more.`) : base.requiredRepos,
    networkPolicy: base.networkPolicy,
    hooks: base.hooks,
  };
}

// ---------------------------------------------------------------------------------------------
// Analysis

export function analyzeSnapshot(snapshot: FactorySnapshot, sink: DiagnosticSink, limits: OpenFactoryInspectionLimits, schemas = loadPinnedOpenFactorySchemas()): AnalysisResult {
  const context: Context = { sink, schemas, limits, snapshot, rejected: [] };
  const missing = (file: string, message: string, hint: string, rule: string, pointer?: string): void => {
    // Absence proves nothing when the walk stopped early or skipped content.
    if (snapshot.complete) sink.add({ severity: "error", category: "invalid", code: "reference.missing", file, message, hint, rule, ...(pointer ? { pointer } : {}) });
    else sink.add({ severity: "error", category: "refused", code: "reference.unverified", file, message: `${message} (not verifiable: the walk was incomplete)`, hint, rule, ...(pointer ? { pointer } : {}) });
  };

  if (snapshot.factory === "missing") {
    sink.add({ severity: "error", category: "invalid", code: "factory.missing", file: "factory.yaml", message: "No factory.yaml at the Factory root.", hint: "Point the inspector at the directory that contains factory.yaml; exactly one is required (SPEC §2).", rule: "SPEC §2" });
    return { declaredVersion: null, versionSupported: true, inventory: null };
  }
  if (snapshot.factory === "failed" || !snapshot.factoryYaml) return { declaredVersion: null, versionSupported: true, inventory: null };
  if (!snapshot.factoryYaml.ok) {
    addYamlFailures(context, "factory.yaml", snapshot.factoryYaml.failures);
    return { declaredVersion: null, versionSupported: true, inventory: null };
  }
  const factoryValue = snapshot.factoryYaml.value;
  if (!isObj(factoryValue)) {
    sink.add({ severity: "error", category: "invalid", code: "factory.not-mapping", file: "factory.yaml", message: "factory.yaml must be a single YAML mapping.", hint: "Write factory.yaml as key: value pairs (SPEC §3).", rule: "SPEC §3" });
    return { declaredVersion: null, versionSupported: true, inventory: null };
  }
  const factory: Obj = factoryValue;
  const declaredVersion = str(factory.schemaVersion);
  if (declaredVersion !== OPEN_FACTORY_SPEC_VERSION) {
    if (declaredVersion === null) {
      sink.add({ severity: "error", category: "invalid", code: "factory.schema-version", file: "factory.yaml", pointer: "/schemaVersion", message: has(factory, "schemaVersion") ? "schemaVersion must be a quoted string." : "factory.yaml does not declare schemaVersion.", hint: `Declare schemaVersion: "${OPEN_FACTORY_SPEC_VERSION}" (SPEC §1).`, rule: "SPEC §1" });
      return { declaredVersion: null, versionSupported: true, inventory: null };
    }
    sink.add({ severity: "error", category: "unsupported", code: "factory.unsupported-version", file: "factory.yaml", pointer: "/schemaVersion", message: `schemaVersion "${declaredVersion}" is not supported; this inspector supports exactly "${OPEN_FACTORY_SPEC_VERSION}".`, hint: declaredVersion === "0.1" ? "Migrate the project to Open Factory 0.2.0; v0.1 uses different schemas and no hooks (SPEC §1)." : "Use an inspector built for that version; tools must select the schema for the declared version (SPEC §1).", rule: "SPEC §1" });
    return { declaredVersion, versionSupported: false, inventory: null };
  }
  validate(context, "factory.yaml", "factory.schema.json", factory);

  // ---- Factory: forges and repositories (§5.1)
  const codeForges = strings(factory.codeForges);
  const repositories = Array.isArray(factory.repositories) ? factory.repositories.filter(isObj) : [];
  const repos = repositories.map((repo, index) => ({
    owner: String(repo.owner ?? ""), name: String(repo.name ?? ""),
    codeForge: str(repo.codeForge) ?? (codeForges.length === 1 ? codeForges[0] : null),
    deferred: repo.deferred === true, index,
  }));
  if (codeForges.length > 1) {
    repositories.forEach((repo, index) => {
      if (!has(repo, "codeForge")) sink.add({ severity: "error", category: "invalid", code: "factory.repository-forge", file: "factory.yaml", pointer: pointerOf("repositories", index), message: `Repository ${String(repo.owner)}/${String(repo.name)} must declare codeForge because codeForges lists ${codeForges.length} forges.`, hint: `Add codeForge (one of ${codeForges.join(", ")}).`, rule: "SPEC §5.1" });
    });
  }
  const requesters = new Map<number, Set<string>>();
  const checkRepoRef = (file: string, pointer: string, ref: Obj, requester: string): void => {
    const owner = str(ref.owner);
    const name = str(ref.name);
    if (!owner || !name) return;
    const forge = str(ref.codeForge);
    const candidates = repos.filter((repo) => repo.owner === owner && repo.name === name && (forge === null || repo.codeForge === forge));
    if (candidates.length === 0) {
      sink.add({ severity: "error", category: "invalid", code: "reference.repository", file, pointer, message: `${owner}/${name}${forge ? ` on ${forge}` : ""} is not a repository declared in factory.yaml.`, hint: "Declare the repository under repositories in factory.yaml, or fix the owner, name or codeForge.", rule: "SPEC §5.1" });
      return;
    }
    if (candidates.length > 1) {
      sink.add({ severity: "error", category: "invalid", code: "reference.repository-ambiguous", file, pointer, message: `${owner}/${name} exists on more than one forge.`, hint: "Add codeForge to disambiguate the repository.", rule: "SPEC §5.1" });
      return;
    }
    if (!requesters.has(candidates[0].index)) requesters.set(candidates[0].index, new Set());
    requesters.get(candidates[0].index)!.add(requester);
  };
  const checkHooks = (file: string, base: string, hooks: unknown): void => {
    if (!Array.isArray(hooks)) return;
    hooks.forEach((hook, index) => {
      if (!isObj(hook) || typeof hook.path !== "string") return;
      const pointer = `${base}/${index}`;
      if (isObj(hook.repository)) {
        checkRepoRef(file, `${pointer}/repository`, hook.repository, `hooks:${file}`);
        if (hook.path.includes("\\") || hook.path.startsWith("/") || hook.path.split("/").includes("..")) {
          sink.add({ severity: "error", category: "invalid", code: "hooks.repository-path", file, pointer: `${pointer}/path`, message: `Hook path "${hook.path}" must be relative to the repository root, use "/" separators and contain no ".." segment.`, hint: "Rewrite the path relative to the repository root.", rule: "SPEC §4 Hook sources" });
        }
      } else if (!(hook.path.startsWith("/") || /^[A-Za-z]:[\\/]/.test(hook.path) || hook.path.startsWith("\\\\"))) {
        sink.add({ severity: "error", category: "invalid", code: "hooks.absolute-path", file, pointer: `${pointer}/path`, message: `Hook path "${hook.path}" has no repository, so it must be absolute for the runner's OS.`, hint: "Add repository, or give an absolute path.", rule: "SPEC §4 Hook sources" });
      }
    });
  };
  checkHooks("factory.yaml", "/hooks", factory.hooks);
  const workerDefaults = isObj(factory.workerDefaults) ? factory.workerDefaults : {};
  checkHooks("factory.yaml", "/workerDefaults/hooks", workerDefaults.hooks);

  // ---- Runners (§5.5) and webhooks (§5.6)
  const runnerNames = new Set(snapshot.runners.map((runner) => runner.name));
  const runners: OpenFactoryRunner[] = [];
  for (const slot of snapshot.runners) {
    const parsed = parseYamlResource(context, slot, "runner.schema.json", "runner");
    if (!parsed?.valid) continue;
    const data = parsed.data;
    const platform = isObj(data.platform) ? data.platform : {};
    const linux = isObj(platform.linux) ? platform.linux : {};
    const mac = isObj(platform.mac) ? platform.mac : {};
    const shape = isObj(data.instanceShape) ? data.instanceShape : null;
    runners.push({
      name: slot.name, file: slot.file, description: text(data.description),
      os: platform.os === "macos" || platform.os === "windows" ? platform.os : "linux",
      arch: platform.arch === "x86_64" || platform.arch === "aarch64" ? platform.arch : null,
      dockerImage: str(linux.dockerImage), registryCredentialSecretName: str(linux.registryCredentialSecretName), macVersion: str(mac.version),
      instanceShape: shape ? { vcpus: Number(shape.vcpus), memoryGb: Number(shape.memoryGb) } : null,
      computerUse: isObj(data.capabilities) && data.capabilities.computerUse === true,
      setupCommands: Array.isArray(data.setupCommands) ? data.setupCommands.map((command) => (typeof command === "string" ? command : null)) : [],
      extensions: extensions(data),
    });
  }
  const checkRunner = (file: string, pointer: string, value: unknown): void => {
    if (typeof value === "string" && !runnerNames.has(value)) missing(file, `Runner "${value}" has no runners/${value}.yaml.`, `Add runners/${value}.yaml or fix the runner name.`, "SPEC §5.2", pointer);
  };
  checkRunner("factory.yaml", "/workerDefaults/runner", workerDefaults.runner);
  const scorerDefaults = isObj(factory.scorerDefaults) ? factory.scorerDefaults : {};
  checkRunner("factory.yaml", "/scorerDefaults/runner", scorerDefaults.runner);

  const webhooks: OpenFactoryWebhook[] = [];
  for (const slot of snapshot.webhooks) {
    const parsed = parseYamlResource(context, slot, "webhook.schema.json", "webhook");
    if (!parsed) continue;
    const header = str(parsed.data.deliveryIdHeader);
    let valid = parsed.valid;
    if (header !== null && (!HTTP_TOKEN.test(header) || CREDENTIAL_HEADERS.has(header.toLowerCase()))) {
      valid = false;
      sink.add({ severity: "error", category: "invalid", code: "webhook.delivery-id-header", file: slot.file, pointer: "/deliveryIdHeader", message: HTTP_TOKEN.test(header) ? `deliveryIdHeader "${header}" names a credential-bearing header.` : `deliveryIdHeader "${header}" is not a valid HTTP header name.`, hint: "Name the sender's delivery or idempotency header, never a credential header such as Authorization or Cookie.", rule: "SPEC §5.6" });
      if (parsed.valid) context.rejected.push({ file: slot.file, kind: "webhook" });
    }
    if (!valid) continue;
    const authMode = parsed.data.authMode === "url-token" || parsed.data.authMode === "signature" ? parsed.data.authMode : "token";
    webhooks.push({ name: slot.name, file: slot.file, authMode, signatureScheme: str(parsed.data.signatureScheme), secretName: String(parsed.data.secretName), deliveryIdHeader: header, enabled: parsed.data.enabled !== false });
  }

  // ---- Workers (§5.2)
  const workers: WorkerRecord[] = [];
  for (const slot of snapshot.workers) {
    if (slot.slot === "missing") {
      sink.add({ severity: "warning", category: "invalid", code: "worker.missing-file", file: `workers/${slot.name}`, message: `workers/${slot.name} has no worker.md, so it does not define a worker.`, hint: `Add workers/${slot.name}/worker.md or remove the directory (SPEC §2).` });
      continue;
    }
    workers.push({ name: slot.name, file: slot.file, parsed: parseMarkdownResource(context, slot, "worker.schema.json", "worker"), skills: [...slot.skills] });
  }
  const workerNames = new Set(workers.map((worker) => worker.name));
  const hasBlueprint = isObj(factory.blueprint);

  const roleOf = (worker: WorkerRecord): OpenFactoryEffective<OpenFactoryWorkerRole> => {
    const data = worker.parsed?.data;
    if (!data) return unresolved("The worker file could not be read or parsed.");
    if (typeof data.workerRole === "string" && ROLES.has(data.workerRole as OpenFactoryWorkerRole)) return resolved(data.workerRole as OpenFactoryWorkerRole, "worker");
    if (has(data, "workerRole")) return resolved("custom", has(data, "workerRole") && data.workerRole === null ? "worker" : "default");
    if (typeof data.extends === "string") return unresolved(`workerRole is inherited from shared worker ${data.extends}, which the inspector does not fetch.`);
    return resolved("custom", "default");
  };
  const roles = new Map(workers.map((worker) => [worker.name, roleOf(worker)]));
  const foremen = workers.filter((worker) => { const role = roles.get(worker.name)!; return role.resolved && role.value === "foreman"; });
  const unknownRoles = workers.filter((worker) => !roles.get(worker.name)!.resolved);
  const foremanName = foremen.length === 1 ? foremen[0].name : null;

  for (const worker of workers) {
    const data = worker.parsed?.data;
    if (!data) continue;
    checkRunner(worker.file, "/runner", data.runner);
    checkHooks(worker.file, "/hooks", data.hooks);
    if (Array.isArray(data.requiredRepos)) data.requiredRepos.forEach((ref, index) => { if (isObj(ref)) checkRepoRef(worker.file, `/requiredRepos/${index}`, ref, `worker:${worker.name}`); });
    if (has(data, "spawnableBy")) {
      if (hasBlueprint) sink.add({ severity: "error", category: "invalid", code: "worker.spawnable-by-with-blueprint", file: worker.file, pointer: "/spawnableBy", message: "spawnableBy must not be declared when factory.yaml defines a blueprint.", hint: "Remove spawnableBy; the blueprint graph determines spawning.", rule: "SPEC §5.2" });
      strings(data.spawnableBy).forEach((name, index) => { if (!workerNames.has(name)) missing(worker.file, `spawnableBy names "${name}", which is not a worker in workers/.`, "Use a worker directory name.", "SPEC §5.2", `/spawnableBy/${index}`); });
    }
  }

  // ---- Skills (§4 Skills Precedence)
  const readSkill = (slot: NamedSlot, scope: "factory" | "worker", worker: string | null): OpenFactorySkill | undefined => {
    if (typeof slot.slot !== "object") return undefined;
    const parsed = parseMarkdownResource(context, slot, null, "skill");
    const declared = parsed ? str(parsed.data.name) : null;
    if (declared && declared !== slot.name) sink.add({ severity: "warning", category: "invalid", code: "skill.name-mismatch", file: slot.file, pointer: "/name", message: `Skill name "${declared}" differs from its directory "${slot.name}".`, hint: "Rename the directory or the skill so they match; precedence uses the skill name." });
    const directory = slot.file.slice(0, -"/SKILL.md".length);
    return { name: declared ?? slot.name, directory, file: slot.file, scope, worker, description: parsed ? text(parsed.data.description) : null };
  };
  const sharedSkills = snapshot.sharedSkills.map((slot) => readSkill(slot, "factory", null)).filter((skill): skill is OpenFactorySkill => !!skill);
  const allSkills: OpenFactorySkill[] = [...sharedSkills];

  // ---- Blueprint (§5.3)
  const blueprint = hasBlueprint ? analyzeBlueprint(context, factory.blueprint as Obj, workers, roles, foremanName, missing) : null;
  const stageNames = new Set(blueprint?.stageNames ?? []);
  const sharedInUse = workers.some((worker) => typeof worker.parsed?.data.extends === "string") || !!blueprint?.hasUnresolvedImports;
  if (foremen.length > 1) {
    sink.add({ severity: "error", category: "invalid", code: "workers.multiple-foremen", file: foremen[1].file, pointer: "/workerRole", message: `More than one foreman: ${foremen.map((worker) => worker.name).join(", ")}.`, hint: "Keep workerRole: foreman on exactly one worker.", rule: "SPEC §5.2" });
  } else if (foremen.length === 0) {
    if (unknownRoles.length || sharedInUse) sink.add({ severity: "error", category: "unresolved", code: "workers.foreman-unresolved", message: "No local worker declares workerRole: foreman; the foreman may come from a shared component the inspector does not fetch.", hint: "Resolve the shared components in a runtime, or declare workerRole: foreman on one local worker.", rule: "SPEC §5.2" });
    else if (workers.length === 0 && snapshot.complete) sink.add({ severity: "error", category: "invalid", code: "workers.none", message: "The Factory defines no workers.", hint: "Add workers/<name>/worker.md with workerRole: foreman.", rule: "SPEC §5.2" });
    else if (snapshot.complete) sink.add({ severity: "error", category: "invalid", code: "workers.no-foreman", message: "No worker declares workerRole: foreman.", hint: "Set workerRole: foreman on the worker that drives the Factory.", rule: "SPEC §5.2" });
  }

  // ---- Worker inventory
  const inventoryWorkers: OpenFactoryWorker[] = [];
  const executions = new Map<string, OpenFactoryExecution>();
  for (const worker of workers) {
    const data = worker.parsed?.data;
    const ownSkills = worker.skills.map((slot) => readSkill(slot, "worker", worker.name)).filter((skill): skill is OpenFactorySkill => !!skill);
    allSkills.push(...ownSkills);
    if (!data) continue;
    const extendsRef = str(data.extends);
    const execution = workerExecution(factory, data, extendsRef);
    executions.set(worker.name, execution);
    if (!worker.parsed?.valid) continue;
    const ownNames = new Set(ownSkills.map((skill) => skill.name));
    const visible = [
      ...ownSkills.map((skill) => ({ ...skill, shadows: sharedSkills.find((shared) => shared.name === skill.name)?.file ?? null })),
      ...sharedSkills.filter((skill) => !ownNames.has(skill.name)).map((skill) => ({ ...skill, shadows: null })),
    ];
    const body = worker.parsed.body ?? "";
    let spawnableBy: OpenFactoryWorker["spawnableBy"];
    if (hasBlueprint) spawnableBy = resolved({ mode: "blueprint", workers: [] }, "factory");
    else if (Array.isArray(data.spawnableBy)) spawnableBy = resolved(data.spawnableBy.length === 0 ? { mode: "none", workers: [] } : { mode: "allowlist", workers: strings(data.spawnableBy) }, "worker");
    else if (extendsRef) spawnableBy = unresolved(`spawnableBy may be inherited from shared worker ${extendsRef}.`);
    else spawnableBy = resolved({ mode: "foreman-only", workers: foremanName ? [foremanName] : [] }, "default");
    inventoryWorkers.push({
      name: worker.name, file: worker.file, description: text(data.description), extends: extendsRef,
      role: roles.get(worker.name)!, params: isObj(data.params) ? data.params : {},
      spawnableBy, execution, skills: visible,
      body: { ...digest(body), role: body.trim() === "" ? "empty" : extendsRef ? "additional-instructions" : "prompt" },
      extensions: extensions(data),
    });
    if (extendsRef) sink.add({ severity: "error", category: "unresolved", code: "worker.shared-base", file: worker.file, pointer: "/extends", message: `Worker ${worker.name} extends shared worker ${extendsRef}; its prompt and inherited settings are not inspected.`, hint: "Resolve shared components in a runtime that supports them before granting access; settings it supplies are reported as unresolved.", rule: "SPEC §4.1" });
  }
  const skillNames = new Map<string, string>();
  for (const skill of sharedSkills) {
    const previous = skillNames.get(skill.name);
    if (previous) sink.add({ severity: "warning", category: "invalid", code: "skill.duplicate-name", file: skill.file, message: `Factory-wide skill "${skill.name}" is declared by both ${previous} and ${skill.file}.`, hint: "Give each skill a unique name." });
    else skillNames.set(skill.name, skill.file);
  }

  // ---- Automations (§5.4)
  const automations: OpenFactoryAutomation[] = [];
  for (const slot of snapshot.automations) {
    if (slot.slot === "missing") {
      sink.add({ severity: "warning", category: "invalid", code: "automation.missing-file", file: `automations/${slot.name}`, message: `automations/${slot.name} has no automation.md.`, hint: `Add automations/${slot.name}/automation.md or remove the directory.` });
      continue;
    }
    const parsed = parseMarkdownResource(context, slot, "automation.schema.json", "automation");
    if (!parsed) continue;
    const data = parsed.data;
    let ok = parsed.valid;
    const fail = (code: string, pointer: string, message: string, hint: string, rule = "SPEC §5.4"): void => {
      ok = false;
      sink.add({ severity: "error", category: "invalid", code, file: slot.file, pointer, message, hint, rule });
    };
    let target: OpenFactoryAutomation["target"];
    if (typeof data.stage === "string") {
      target = { kind: "stage", stage: data.stage };
      if (!hasBlueprint) fail("automation.stage-without-blueprint", "/stage", `Automation targets stage "${data.stage}" but factory.yaml has no blueprint.`, "Add a blueprint, or target a worker.");
      else if (!stageNames.has(data.stage)) {
        if (blueprint?.hasUnresolvedImports) sink.add({ severity: "error", category: "unresolved", code: "automation.stage-unresolved", file: slot.file, pointer: "/stage", message: `Stage "${data.stage}" is not in the local blueprint graph; it may be supplied by a shared import.`, hint: "Resolve shared blueprint imports in a runtime to confirm the stage.", rule: "SPEC §5.3" });
        else fail("automation.unknown-stage", "/stage", `Automation targets stage "${data.stage}", which is not a blueprint stage.`, "Use the name of an existing blueprint stage.");
      }
    } else if (typeof data.worker === "string") {
      target = { kind: "worker", worker: data.worker, defaulted: false };
      if (!workerNames.has(data.worker)) missing(slot.file, `Automation targets worker "${data.worker}", which is not in workers/.`, "Use a worker directory name.", "SPEC §5.4", "/worker");
    } else target = { kind: "worker", worker: foremanName, defaulted: true };
    checkRunner(slot.file, "/runner", data.runner);
    if (Array.isArray(data.requiredRepos)) data.requiredRepos.forEach((ref, index) => { if (isObj(ref)) checkRepoRef(slot.file, `/requiredRepos/${index}`, ref, `automation:${slot.name}`); });
    const triggers: OpenFactoryTrigger[] = (Array.isArray(data.triggers) ? data.triggers : []).filter(isObj).map((trigger) => ({
      provider: String(trigger.provider ?? ""), event: String(trigger.event ?? ""),
      filter: has(trigger, "filter") ? trigger.filter : null,
      schedule: isObj(trigger.schedule) ? { name: typeof trigger.schedule.name === "string" && trigger.schedule.name !== "" ? trigger.schedule.name : null, cron: String(trigger.schedule.cron ?? "") } : null,
    }));
    if (triggers.filter((trigger) => trigger.schedule && trigger.schedule.name === null).length > 1) fail("automation.unnamed-schedules", "/triggers", "More than one inline schedule omits schedule.name.", "Name every schedule but one.");
    const names = triggers.flatMap((trigger) => (trigger.schedule?.name ? [trigger.schedule.name] : []));
    if (new Set(names).size !== names.length) sink.add({ severity: "warning", category: "invalid", code: "automation.duplicate-schedule-name", file: slot.file, pointer: "/triggers", message: "Two schedules share a name, so their identities collide.", hint: "Give each schedule a distinct name." });
    if (!ok) { if (parsed.valid) context.rejected.push({ file: slot.file, kind: "automation" }); continue; }
    const workerTarget = target.kind === "worker" ? target.worker : null;
    const base = workerTarget ? executions.get(workerTarget) : undefined;
    automations.push({
      name: slot.name, file: slot.file, displayName: str(data.displayName), enabled: data.enabled !== false, target, triggers,
      execution: target.kind === "stage" ? null : base ? automationExecution(base, data) : null,
      prompt: digest(parsed.body ?? ""), extensions: extensions(data),
    });
  }

  // ---- Scorers (§5.7)
  const scorers: OpenFactoryScorer[] = [];
  const scorerNames = new Map<string, string>();
  for (const slot of snapshot.scorers) {
    if (slot.slot === "missing") {
      sink.add({ severity: "warning", category: "invalid", code: "scorer.missing-file", file: `scorers/${slot.name}`, message: `scorers/${slot.name} has no scorer.md.`, hint: `Add scorers/${slot.name}/scorer.md or remove the directory.` });
      continue;
    }
    const parsed = parseMarkdownResource(context, slot, "scorer.schema.json", "scorer");
    if (!parsed) continue;
    const data = parsed.data;
    let ok = parsed.valid;
    const fail = (code: string, pointer: string, message: string, hint: string): void => {
      ok = false;
      sink.add({ severity: "error", category: "invalid", code, file: slot.file, pointer, message, hint, rule: "SPEC §5.7" });
    };
    const name = str(data.name);
    if (name) {
      const previous = scorerNames.get(name);
      if (previous) fail("scorer.duplicate-name", "/name", `Scorer name "${name}" is already used by ${previous}.`, "Scorer names must be unique across the Factory.");
      else scorerNames.set(name, slot.file);
    }
    if ((parsed.body ?? "").trim() === "") fail("scorer.empty-rubric", "", "The scorer's Markdown body (its rubric) is empty.", "Write the evaluation rubric after the closing frontmatter fence.");
    const passingScore = typeof data.passingScore === "number" ? data.passingScore : NaN;
    const labels = (Array.isArray(data.labels) ? data.labels : []).filter(isObj).map((label) => ({ value: String(label.value ?? ""), score: Number(label.score), description: text(label.description), passing: Number(label.score) >= passingScore }));
    if (new Set(labels.map((label) => label.value)).size !== labels.length) fail("scorer.duplicate-label", "/labels", "Label values must be unique.", "Rename the repeated label value.");
    if (labels.length >= 2 && Number.isFinite(passingScore) && (!labels.some((label) => label.passing) || labels.every((label) => label.passing))) fail("scorer.label-range", "/labels", "Labels must include at least one passing (score >= passingScore) and one failing (score < passingScore) label.", "Adjust label scores or passingScore.");
    strings(data.workers).forEach((worker, index) => { if (!workerNames.has(worker)) missing(slot.file, `Scorer targets worker "${worker}", which is not in workers/.`, "Use a worker directory name.", "SPEC §5.7", `/workers/${index}`); });
    if (Array.isArray(data.stages)) {
      if (!hasBlueprint) fail("scorer.stages-without-blueprint", "/stages", "Scorer targets stages but factory.yaml has no blueprint.", "Add a blueprint, or target workers or scopeMode: task.");
      else strings(data.stages).forEach((stage, index) => {
        if (stageNames.has(stage)) return;
        if (blueprint?.hasUnresolvedImports) sink.add({ severity: "error", category: "unresolved", code: "scorer.stage-unresolved", file: slot.file, pointer: `/stages/${index}`, message: `Stage "${stage}" is not in the local blueprint graph; it may come from a shared import.`, hint: "Resolve shared blueprint imports to confirm the stage.", rule: "SPEC §5.3" });
        else fail("scorer.unknown-stage", `/stages/${index}`, `Scorer targets stage "${stage}", which is not a blueprint stage.`, "Use an existing stage name.");
      });
    }
    checkRunner(slot.file, "/runner", data.runner);
    if (!ok) { if (parsed.valid) context.rejected.push({ file: slot.file, kind: "scorer" }); continue; }
    const inherit = <T>(key: string, read: (value: JsonValue) => T, fallback: T, inheritNull: boolean): OpenFactoryEffective<T> => {
      if (has(data, key) && !(inheritNull && data[key] === null)) return resolved(read(data[key]), "scorer");
      if (has(scorerDefaults, key) && !(inheritNull && scorerDefaults[key] === null)) return resolved(read(scorerDefaults[key]), "scorerDefaults");
      return resolved(fallback, "default");
    };
    scorers.push({
      name: name ?? slot.name, slug: slot.name, file: slot.file, description: text(data.description),
      target: Array.isArray(data.workers) ? { kind: "workers", workers: strings(data.workers) } : Array.isArray(data.stages) ? { kind: "stages", stages: strings(data.stages) } : { kind: "task" },
      output: "classification", labels, passingScore, samplingRate: typeof data.samplingRate === "number" ? data.samplingRate : 100,
      model: inherit("model", (value) => str(value), null, true),
      runner: inherit("runner", (value) => str(value), null, true),
      secrets: inherit("secrets", strings, [] as string[], false),
      mcpServers: inherit("mcpServers", mcpServersOf, [] as OpenFactoryMcpServer[], false),
      rubric: digest(parsed.body ?? ""),
    });
  }

  // ---- Benchmarks (§5.8)
  const benchmarks: OpenFactoryBenchmarkSuite[] = [];
  const suiteNames = new Map<string, string>();
  for (const suite of snapshot.benchmarks) {
    if (suite.slot === "missing") {
      sink.add({ severity: suite.tasks.length ? "error" : "warning", category: "invalid", code: "benchmark.missing-suite", file: `benchmarks/${suite.name}`, message: `benchmarks/${suite.name} has no suite.yaml.`, hint: "Add suite.yaml listing the suite's tasks, or remove the directory.", rule: "SPEC §5.8" });
      continue;
    }
    const parsed = parseYamlResource(context, suite, "benchmark-suite.schema.json", "benchmark-suite");
    const tasks = suite.tasks.map((task) => ({ task, parsed: parseYamlResource(context, task, "benchmark-task.schema.json", "benchmark-task") }));
    if (!parsed) continue;
    const data = parsed.data;
    let ok = parsed.valid && tasks.every((task) => task.parsed?.valid);
    const fail = (code: string, pointer: string, message: string, hint: string): void => {
      ok = false;
      sink.add({ severity: "error", category: "invalid", code, file: suite.file, pointer, message, hint, rule: "SPEC §5.8" });
    };
    const name = str(data.name);
    if (name) {
      const previous = suiteNames.get(name);
      if (previous) fail("benchmark.duplicate-name", "/name", `Suite name "${name}" is already used by ${previous}.`, "Suite names must be unique across the Factory.");
      else suiteNames.set(name, suite.file);
    }
    if (typeof data.worker === "string" && !workerNames.has(data.worker)) missing(suite.file, `Suite targets worker "${data.worker}", which is not in workers/.`, "Use a worker directory name.", "SPEC §5.8", "/worker");
    if (typeof data.stage === "string") {
      if (!hasBlueprint) fail("benchmark.stage-without-blueprint", "/stage", "Suite targets a stage but factory.yaml has no blueprint.", "Add a blueprint, or target a worker or scopeMode: task.");
      else if (!stageNames.has(data.stage)) {
        if (blueprint?.hasUnresolvedImports) sink.add({ severity: "error", category: "unresolved", code: "benchmark.stage-unresolved", file: suite.file, pointer: "/stage", message: `Stage "${data.stage}" is not in the local blueprint graph; it may come from a shared import.`, hint: "Resolve shared blueprint imports to confirm the stage.", rule: "SPEC §5.3" });
        else fail("benchmark.unknown-stage", "/stage", `Suite targets stage "${data.stage}", which is not a blueprint stage.`, "Use an existing stage name.");
      }
    }
    const listed = strings(data.tasks);
    const files = new Set(suite.tasks.map((task) => task.name));
    listed.forEach((slug, index) => { if (!files.has(slug)) missing(suite.file, `Task "${slug}" has no benchmarks/${suite.name}/tasks/${slug}.yaml.`, "Add the task file or remove the slug.", "SPEC §5.8", `/tasks/${index}`); });
    if (suite.tasksListed) for (const task of suite.tasks) if (!listed.includes(task.name)) fail("benchmark.unlisted-task", "/tasks", `Task file ${task.file} is not listed in tasks.`, `Add "${task.name}" to tasks in suite.yaml or remove the file.`);
    const configurations = (Array.isArray(data.configurations) ? data.configurations : []).filter(isObj);
    const configNames = configurations.map((configuration) => String(configuration.name ?? ""));
    if (new Set(configNames).size !== configNames.length) fail("benchmark.duplicate-configuration", "/configurations", "Configuration names must be unique within the suite.", "Rename the repeated configuration.");
    configurations.forEach((configuration, index) => {
      (Array.isArray(configuration.workers) ? configuration.workers : []).filter(isObj).forEach((override, position) => {
        if (typeof override.worker === "string" && !workerNames.has(override.worker)) missing(suite.file, `Configuration "${String(configuration.name)}" overrides worker "${override.worker}", which is not in workers/.`, "Use a worker directory name.", "SPEC §5.8", `/configurations/${index}/workers/${position}/worker`);
      });
    });
    if (isObj(data.correctnessScorer) && typeof data.correctnessScorer.runner === "string" && !runnerNames.has(data.correctnessScorer.runner)) {
      sink.add({ severity: "warning", category: "unresolved", code: "benchmark.correctness-runner", file: suite.file, pointer: "/correctnessScorer/runner", message: `correctnessScorer.runner "${data.correctnessScorer.runner}" has no runners/ file; the spec does not say whether it must.`, hint: "Add the runner file if it is a Factory runner." });
    }
    if (!ok) { if (parsed.valid) context.rejected.push({ file: suite.file, kind: "benchmark-suite" }); continue; }
    const correctness = isObj(data.correctnessScorer) ? { runner: str(data.correctnessScorer.runner), model: str(data.correctnessScorer.model) } : null;
    benchmarks.push({
      slug: suite.name, name: name ?? suite.name, file: suite.file, description: text(data.description),
      target: typeof data.worker === "string" ? { kind: "worker", worker: data.worker } : typeof data.stage === "string" ? { kind: "stage", stage: data.stage } : { kind: "task" },
      correctnessScorer: correctness,
      configurations: configurations.map((configuration) => ({
        name: String(configuration.name),
        workers: (Array.isArray(configuration.workers) ? configuration.workers : []).filter(isObj).map((override) => ({
          worker: String(override.worker),
          selection: typeof override.model === "string"
            ? { kind: "model" as const, model: override.model, source: "benchmark" as const }
            : { kind: "harness" as const, type: str((override.harness as Obj).type), model: str((override.harness as Obj).model), reasoningLevel: null, auth: authOf((override.harness as Obj).auth), sources: { type: "benchmark" as const, model: "benchmark" as const, reasoningLevel: null, auth: has(override.harness, "auth") ? "benchmark" as const : null }, mixesHarnessTypes: false },
        })),
      })),
      tasks: listed.flatMap((slug) => {
        const entry = tasks.find((task) => task.task.name === slug);
        const task = entry?.parsed?.data;
        if (!entry || !task) return [];
        return [{
          slug, file: entry.task.file, title: String(task.title), tags: strings(task.tags),
          startingRepoRefs: (Array.isArray(task.startingRepoRefs) ? task.startingRepoRefs : []).map((ref) => {
            if (typeof ref === "string") {
              const match = /^([^\s/:@]+):([^\s/:@]+(?:\/[^\s/:@]+)*)\/([^\s/:@]+)@([0-9a-fA-F]{40})$/.exec(ref);
              return match ? { codeForge: match[1], owner: match[2], repo: match[3], ref: match[4] } : { codeForge: "", owner: "", repo: "", ref: "" };
            }
            const object = isObj(ref) ? ref : {};
            return { codeForge: String(object.codeForge ?? ""), owner: String(object.owner ?? ""), repo: String(object.repo ?? ""), ref: String(object.ref ?? "") };
          }),
          prompt: digest(String(task.prompt)), successCriteria: digest(String(task.successCriteria)),
        }];
      }),
    });
  }

  // ---- Requested capabilities
  const secretRequests = new Map<string, Set<string>>();
  const requestSecret = (name: string | null, by: string): void => {
    if (!name) return;
    if (!secretRequests.has(name)) secretRequests.set(name, new Set());
    secretRequests.get(name)!.add(by);
  };
  strings(factory.secrets).forEach((name) => requestSecret(name, "factory"));
  strings(workerDefaults.secrets).forEach((name) => requestSecret(name, "workerDefaults"));
  strings(scorerDefaults.secrets).forEach((name) => requestSecret(name, "scorerDefaults"));
  const harnessAuthSecret = (value: unknown, by: string): void => { if (isObj(value) && isObj(value.harness) && isObj(value.harness.auth)) requestSecret(str(value.harness.auth.secretName), `${by} harness auth`); };
  harnessAuthSecret(workerDefaults, "workerDefaults");
  for (const worker of workers) {
    const data = worker.parsed?.data;
    if (!data) continue;
    strings(data.secrets).forEach((name) => requestSecret(name, `worker:${worker.name}`));
    harnessAuthSecret(data, `worker:${worker.name}`);
  }
  for (const automation of snapshot.automations) {
    const parsedAutomation = automations.find((item) => item.file === automation.file);
    if (!parsedAutomation?.execution?.secrets.resolved || parsedAutomation.execution.secrets.source !== "automation") continue;
    parsedAutomation.execution.secrets.value.forEach((name) => requestSecret(name, `automation:${automation.name}`));
  }
  for (const scorer of scorers) if (scorer.secrets.resolved && scorer.secrets.source === "scorer") scorer.secrets.value.forEach((name) => requestSecret(name, `scorer:${scorer.slug}`));
  for (const runner of runners) requestSecret(runner.registryCredentialSecretName, `runner:${runner.name} registry`);
  for (const webhook of webhooks) requestSecret(webhook.secretName, `webhook:${webhook.name}`);
  for (const suite of benchmarks) for (const configuration of suite.configurations) for (const override of configuration.workers) if (override.selection.kind === "harness" && override.selection.auth?.secretName) requestSecret(override.selection.auth.secretName, `benchmark:${suite.slug}/${configuration.name} harness auth`);

  const mcpDeclarations: Array<OpenFactoryMcpServer & { declaredBy: string }> = [];
  const declareMcp = (value: unknown, by: string): void => { for (const server of mcpServersOf(value)) mcpDeclarations.push({ ...server, declaredBy: by }); };
  declareMcp(factory.mcpServers, "factory");
  declareMcp(workerDefaults.mcpServers, "workerDefaults");
  declareMcp(scorerDefaults.mcpServers, "scorerDefaults");
  for (const worker of workers) if (worker.parsed) declareMcp(worker.parsed.data.mcpServers, `worker:${worker.name}`);
  for (const automation of automations) if (automation.execution?.mcpServers.resolved && automation.execution.mcpServers.source === "automation") automation.execution.mcpServers.value.forEach((server) => mcpDeclarations.push({ ...server, declaredBy: `automation:${automation.name}` }));
  for (const scorer of scorers) if (scorer.mcpServers.resolved && scorer.mcpServers.source === "scorer") scorer.mcpServers.value.forEach((server) => mcpDeclarations.push({ ...server, declaredBy: `scorer:${scorer.slug}` }));

  const hookDeclarations: OpenFactoryCapabilities["hooks"][number][] = [];
  const declareHooks = (value: unknown, by: string): void => { for (const { origin: _origin, ...hook } of hooksOf(value, "factory")) hookDeclarations.push({ ...hook, declaredBy: by }); };
  declareHooks(factory.hooks, "factory");
  declareHooks(workerDefaults.hooks, "workerDefaults");
  for (const worker of workers) if (worker.parsed) declareHooks(worker.parsed.data.hooks, `worker:${worker.name}`);

  const policies: Array<OpenFactoryNetworkPolicy & { declaredBy: string }> = [];
  const factoryPolicy = networkPolicyOf(factory.networkPolicy);
  if (factoryPolicy) policies.push({ ...factoryPolicy, declaredBy: "factory" });
  for (const worker of workers) { const policy = networkPolicyOf(worker.parsed?.data.networkPolicy); if (policy) policies.push({ ...policy, declaredBy: `worker:${worker.name}` }); }

  const cloud = isObj(factory.cloudProviders) ? factory.cloudProviders : {};
  const gcp = isObj(cloud.gcp) ? cloud.gcp : null;
  const aws = isObj(cloud.aws) ? cloud.aws : null;
  const capabilities: OpenFactoryCapabilities = {
    repositories: repos.map((repo) => ({ owner: repo.owner, name: repo.name, codeForge: repo.codeForge, deferred: repo.deferred, requiredBy: [...(requesters.get(repo.index) ?? [])].sort() })),
    secrets: [...secretRequests].map(([name, by]) => ({ name, requestedBy: [...by].sort() })).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0)),
    mcpServers: mcpDeclarations,
    hooks: hookDeclarations,
    networkPolicies: policies,
    cloudProviders: {
      gcp: gcp ? { projectNumber: String(gcp.projectNumber ?? ""), serviceAccountEmail: str(gcp.serviceAccountEmail), workloadIdentityFederationPoolId: String(gcp.workloadIdentityFederationPoolId ?? ""), workloadIdentityFederationProviderId: String(gcp.workloadIdentityFederationProviderId ?? "") } : null,
      aws: aws ? { roleArn: String(aws.roleArn ?? "") } : null,
    },
    integrations: (Array.isArray(factory.integrations) ? factory.integrations : []).filter(isObj).map((integration) => String(integration.type ?? "")),
    computerUseRunners: runners.filter((runner) => runner.computerUse).map((runner) => runner.name),
    inboundWebhooks: webhooks.filter((webhook) => webhook.enabled).map((webhook) => webhook.name),
    triggers: automations.flatMap((automation) => automation.triggers.map((trigger) => ({ ...trigger, automation: automation.name, enabled: automation.enabled }))),
  };

  return {
    declaredVersion,
    versionSupported: true,
    inventory: {
      factory: { name: String(factory.name ?? ""), description: text(factory.description), codeForges, extensions: extensions(factory) },
      workers: inventoryWorkers,
      skills: allSkills,
      blueprint,
      automations,
      runners,
      webhooks,
      scorers,
      benchmarks,
      capabilities,
      rejectedFiles: context.rejected,
    },
  };
}

// ---------------------------------------------------------------------------------------------
// Blueprint graph (§5.3)

function analyzeBlueprint(
  context: Context,
  blueprint: Obj,
  workers: readonly WorkerRecord[],
  roles: ReadonlyMap<string, OpenFactoryEffective<OpenFactoryWorkerRole>>,
  foremanName: string | null,
  missing: (file: string, message: string, hint: string, rule: string, pointer?: string) => void,
): OpenFactoryBlueprint {
  const { sink, limits, snapshot } = context;
  const file = "factory.yaml";
  const workerNames = new Set(workers.map((worker) => worker.name));
  const stageNames: string[] = [];
  const seen = new Map<string, string>();
  const handoffs: OpenFactoryHandoff[] = [];
  let unresolvedImports = false;
  let stageCount = 0;
  let stopped = false;

  const referenceOf = (value: unknown, pointer: string): OpenFactoryWorkerReference | null => {
    if (typeof value !== "string") return null;
    if (SHARED_WORKER_REF.test(value)) {
      unresolvedImports = true;
      sink.add({ severity: "error", category: "unresolved", code: "blueprint.shared-worker", file, pointer, message: `Stage worker ${value} is a shared worker the inspector does not fetch.`, hint: "Resolve shared components in a runtime before granting access.", rule: "SPEC §4.1" });
      return { kind: "shared", reference: value };
    }
    if (!workerNames.has(value)) missing(file, `Blueprint names worker "${value}", which is not in workers/.`, "Use a local worker directory name or a shared worker reference.", "SPEC §5.3", pointer);
    return { kind: "local", name: value };
  };
  const same = (a: OpenFactoryWorkerReference | null, b: OpenFactoryWorkerReference | null): boolean =>
    !!a && !!b && a.kind === b.kind && (a.kind === "local" ? a.name === (b as { name: string }).name : a.reference === (b as { reference: string }).reference);
  const key = (reference: OpenFactoryWorkerReference): string => (reference.kind === "local" ? `local:${reference.name}` : `shared:${reference.reference}`);
  const importOf = (node: Obj): OpenFactoryBlueprintImport => ({
    reference: String(node.extends),
    params: isObj(node.params) ? node.params : {},
    staffing: isObj(node.staffing) ? Object.fromEntries(Object.entries(node.staffing).filter((entry): entry is [string, string] => typeof entry[1] === "string")) : {},
    workers: isObj(node.workers) ? Object.fromEntries(Object.entries(node.workers).filter((entry): entry is [string, string] => typeof entry[1] === "string")) : {},
    gateOverrides: isObj(node.gateOverrides) ? node.gateOverrides : {},
  });
  const checkImport = (node: Obj, pointer: string): OpenFactoryBlueprintImport => {
    const imported = importOf(node);
    unresolvedImports = true;
    sink.add({ severity: "error", category: "unresolved", code: "blueprint.shared-import", file, pointer: `${pointer}/extends`, message: `${pointer || "The blueprint"} extends shared blueprint ${imported.reference}; its stages, transitions, gates and prompts are not inspected.`, hint: "Resolve shared blueprints in a runtime before granting access; checks against the expanded graph are deferred to it.", rule: "SPEC §5.3 Extending a shared blueprint" });
    for (const [stage, worker] of Object.entries(imported.staffing)) if (!SHARED_WORKER_REF.test(worker) && !workerNames.has(worker)) missing(file, `staffing.${stage} names worker "${worker}", which is not in workers/.`, "Use a local worker directory name or a shared worker reference.", "SPEC §5.3", `${pointer}/staffing/${stage}`);
    for (const [shared, local] of Object.entries(imported.workers)) {
      if (!workerNames.has(local)) { missing(file, `workers["${shared}"] names local worker "${local}", which is not in workers/.`, "Use a local worker that extends the same shared component.", "SPEC §5.3", `${pointer}/workers`); continue; }
      const base = workers.find((worker) => worker.name === local)?.parsed?.data.extends;
      if (typeof base === "string" && base.split("@")[0] !== shared) sink.add({ severity: "error", category: "invalid", code: "blueprint.replacement-mismatch", file, pointer: `${pointer}/workers`, message: `Local worker "${local}" extends ${base}, not ${shared}.`, hint: "A replacement must extend the same shared component it replaces.", rule: "SPEC §5.3" });
      else if (typeof base !== "string" && workers.find((worker) => worker.name === local)?.parsed) sink.add({ severity: "error", category: "invalid", code: "blueprint.replacement-mismatch", file, pointer: `${pointer}/workers`, message: `Local worker "${local}" does not extend ${shared}.`, hint: "A replacement must extend the same shared component it replaces.", rule: "SPEC §5.3" });
    }
    return imported;
  };
  const edgesOf = (value: unknown): OpenFactoryBlueprintEdge[] => {
    if (typeof value === "string") return [{ target: value, when: null, order: 0 }];
    if (!Array.isArray(value)) return [];
    return value.filter(isObj).map((edge, order) => ({ target: String(edge.stage ?? ""), when: str(edge.when), order }));
  };

  const scopeOf = (node: Obj, path: string[], pointer: string, ancestors: readonly string[], depth: number): OpenFactoryBlueprintScope => {
    const worker = referenceOf(node.worker, `${pointer}/worker`) ?? { kind: "local" as const, name: "" };
    const stagesNode = isObj(node.stages) ? node.stages : {};
    const names = orderedKeys(stagesNode);
    const siblings = new Set(names);
    const stages: OpenFactoryBlueprintStage[] = [];
    const entry = edgesOf(isObj(node.start) ? node.start.to : undefined);
    entry.forEach((edge) => {
      if (edge.target === "end") sink.add({ severity: "error", category: "invalid", code: "blueprint.start-to-end", file, pointer: `${pointer}/start/to`, message: `${path.length ? `Scope ${path.join("/")}` : "The root scope"} starts directly at end.`, hint: "start.to must name a stage in the same scope.", rule: "SPEC §5.3" });
      else if (!siblings.has(edge.target)) sink.add({ severity: "error", category: "invalid", code: "blueprint.unknown-target", file, pointer: `${pointer}/start/to`, message: `start.to names "${edge.target}", which is not a stage in this scope.`, hint: "Target a sibling stage; edges cannot cross scopes.", rule: "SPEC §5.3" });
    });
    for (const name of names) {
      if (stopped) break;
      if (++stageCount > limits.maxStages) {
        stopped = true;
        sink.add({ severity: "error", category: "refused", code: "limit.stages", file, message: `The blueprint has more than ${limits.maxStages} stages.`, hint: "Raise maxStages within its ceiling, or simplify the blueprint." });
        break;
      }
      const stagePointer = `${pointer}/stages/${name.replace(/~/g, "~0").replace(/\//g, "~1")}`;
      const stage = isObj(stagesNode[name]) ? stagesNode[name] as Obj : {};
      const previous = seen.get(name);
      if (previous !== undefined) sink.add({ severity: "error", category: "invalid", code: "blueprint.duplicate-stage", file, pointer: stagePointer, message: `Stage name "${name}" is already used at ${previous}.`, hint: "Stage names must be unique across the whole blueprint, including nested scopes.", rule: "SPEC §5.3" });
      else { seen.set(name, stagePointer); stageNames.push(name); }

      const kind: OpenFactoryBlueprintStage["kind"] = typeof stage.extends === "string" ? "import" : isObj(stage.stages) || isObj(stage.start) ? "scope" : "leaf";
      const stageWorker = kind === "import" ? null : referenceOf(stage.worker, `${stagePointer}/worker`);
      if (stageWorker && depth > 0 && foremanName && stageWorker.kind === "local" && stageWorker.name === foremanName) {
        sink.add({ severity: "error", category: "invalid", code: "blueprint.foreman-nested", file, pointer: `${stagePointer}/worker`, message: `The root foreman "${foremanName}" is staffed inside nested scope ${path.join("/")}.`, hint: "Staff nested scopes with other workers; the root foreman must not appear inside a nested scope.", rule: "SPEC §5.3" });
      }
      let prompt: OpenFactoryBlueprintStage["prompt"] = null;
      if (typeof stage.prompt === "string") prompt = { source: "inline", text: stage.prompt };
      else if (isObj(stage.prompt) && typeof stage.prompt.file === "string") {
        const authored = stage.prompt.file;
        const slot: FileSlot | "unsafe" | undefined = snapshot.promptFiles.get(authored);
        if (slot === "unsafe") {
          sink.add({ severity: "error", category: "invalid", code: "blueprint.prompt-path", file, pointer: `${stagePointer}/prompt/file`, message: `Prompt file "${authored}" is not a relative path inside the Factory root.`, hint: "Use a relative path with \"/\" separators that stays inside the root, conventionally stages/<name>.md.", rule: "SPEC §5.3" });
          prompt = { source: "file", file: authored };
        } else if (slot === "missing" || slot === undefined) {
          missing(file, `Prompt file "${authored}" does not exist.`, "Create the file or fix the path.", "SPEC §5.3", `${stagePointer}/prompt/file`);
          prompt = { source: "file", file: authored };
        } else if (slot === "failed") prompt = { source: "file", file: authored };
        else prompt = { source: "file", file: slot.file, sha256: slot.sha256, bytes: slot.bytes };
      }
      const gatesNode = isObj(stage.gates) ? stage.gates : {};
      const gates: OpenFactoryBlueprintGate[] = orderedKeys(gatesNode).map((gate, order) => {
        const value = isObj(gatesNode[gate]) ? gatesNode[gate] as Obj : {};
        return { name: gate, when: str(value.when), prompt: String(value.prompt ?? ""), outputs: String(value.outputs ?? ""), order };
      });
      const edges = edgesOf(stage.to);
      edges.forEach((edge) => {
        if (edge.target !== "end" && !siblings.has(edge.target)) sink.add({ severity: "error", category: "invalid", code: "blueprint.unknown-target", file, pointer: `${stagePointer}/to`, message: `Stage "${name}" transitions to "${edge.target}", which is not a stage in the same scope or end.`, hint: "Target a sibling stage or end; edges cannot cross scopes.", rule: "SPEC §5.3" });
      });
      const execution = kind === "import" ? "imported" : same(stageWorker, worker) ? "inline" : "child-run";
      if (execution === "child-run" && stageWorker) handoffs.push({ stage: name, scopePath: path, from: worker, to: stageWorker, inputs: text(stage.inputs), outputs: text(stage.outputs) });
      let scope: OpenFactoryBlueprintScope | null = null;
      let imported: OpenFactoryBlueprintImport | null = null;
      if (kind === "import") imported = checkImport(stage, stagePointer);
      if (kind === "scope" && stageWorker) {
        if (ancestors.includes(key(stageWorker)) || same(stageWorker, worker)) {
          sink.add({ severity: "error", category: "invalid", code: "blueprint.containment-cycle", file, pointer: `${stagePointer}/worker`, message: `Scope "${name}" is staffed by ${stageWorker.kind === "local" ? stageWorker.name : stageWorker.reference}, which already contains it.`, hint: "Worker containment must be acyclic: staff the nested scope with a worker that does not enclose it.", rule: "SPEC §5.3" });
        }
        if (depth + 1 > limits.maxScopeDepth) {
          stopped = true;
          sink.add({ severity: "error", category: "refused", code: "limit.scope-depth", file, pointer: stagePointer, message: `Blueprint scopes nest deeper than ${limits.maxScopeDepth}.`, hint: "Raise maxScopeDepth within its ceiling, or flatten the blueprint." });
        } else scope = scopeOf(stage, [...path, name], stagePointer, [...ancestors, key(worker)], depth + 1);
      }
      stages.push({
        name, displayName: str(stage.displayName), description: text(stage.description), kind, worker: stageWorker, execution,
        inputs: text(stage.inputs), outputs: text(stage.outputs), prompt, gates, edges, scope, import: imported,
      });
    }
    // Reachability: breadth-first over sibling edges from the entry (each stage visited once).
    const byName = new Map(stages.map((stage) => [stage.name, stage]));
    const reachable: string[] = [];
    const queue = entry.map((edge) => edge.target).filter((target) => byName.has(target));
    const visited = new Set<string>();
    let endReachable = false;
    while (queue.length) {
      const current = queue.shift()!;
      if (visited.has(current)) continue;
      visited.add(current);
      reachable.push(current);
      for (const edge of byName.get(current)!.edges) {
        if (edge.target === "end") endReachable = true;
        else if (byName.has(edge.target) && !visited.has(edge.target)) queue.push(edge.target);
      }
    }
    if (!endReachable && !stopped) sink.add({ severity: "error", category: "invalid", code: "blueprint.end-unreachable", file, pointer: pointer || "/blueprint", message: `${path.length ? `Scope ${path.join("/")}` : "The root scope"} cannot reach end from start.`, hint: "Add a transition to end from a stage reachable from start; every scope must be able to finish.", rule: "SPEC §5.3" });
    return { path, worker, entry, stages, reachable, endReachable };
  };

  if (typeof blueprint.extends === "string") {
    const imported = checkImport(blueprint, "/blueprint");
    return { source: "shared", import: imported, root: null, stageNames, handoffs, hasUnresolvedImports: true };
  }
  const root = scopeOf(blueprint, [], "/blueprint", [], 0);
  if (root.worker.kind === "local" && root.worker.name) {
    const role = roles.get(root.worker.name);
    if (role?.resolved && role.value !== "foreman") sink.add({ severity: "error", category: "invalid", code: "blueprint.root-not-foreman", file, pointer: "/blueprint/worker", message: `The root scope's worker "${root.worker.name}" is not the foreman.`, hint: "Set blueprint.worker to the foreman worker.", rule: "SPEC §5.3" });
    if (role && !role.resolved) sink.add({ severity: "error", category: "unresolved", code: "blueprint.root-foreman-unresolved", file, pointer: "/blueprint/worker", message: `Whether "${root.worker.name}" is the foreman depends on a shared component.`, hint: "Resolve shared components to confirm the root worker is the foreman.", rule: "SPEC §5.3" });
  }
  return { source: "inline", import: null, root, stageNames, handoffs, hasUnresolvedImports: unresolvedImports };
}
