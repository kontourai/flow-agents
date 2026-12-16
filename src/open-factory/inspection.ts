// `@kontourai/flow-agents/open-factory-inspection`: offline, read-only inspection of an Open
// Factory 0.2.0 project, for hosts that show what a factory asks for before anyone grants access.
//
// Inspection reads a bounded set of files from the spec's directory layout, validates them against
// the pinned upstream schemas and SPEC.md's cross-file rules, and returns names, references, prose
// and digests. It never executes anything, resolves secrets, makes network calls, fetches shared
// components, installs anything or writes, and its result never approves execution.
import * as path from "node:path";
import { analyzeSnapshot } from "./analyze.js";
import { Collector } from "./collect.js";
import { DiagnosticSink } from "./diagnostics.js";
import { DiskFactoryTree, MemoryFactoryTree, safeRelativePath } from "./project-source.js";
import { loadPinnedOpenFactorySchemas } from "./schema-evaluator.js";
import { OPEN_FACTORY_SPEC_PIN } from "./spec-pin.js";
import { OPEN_FACTORY_INSPECTION_FORMAT, type OpenFactoryInspection, type OpenFactoryInspectionLimits } from "./types.js";
import type { FactoryTreeAccess } from "./project-source.js";

export { OPEN_FACTORY_SPEC_PIN, OPEN_FACTORY_SPEC_VERSION } from "./spec-pin.js";
export type { OpenFactorySchemaFile, OpenFactorySpecPin } from "./spec-pin.js";
export { OpenFactorySchemaLoadError } from "./schema-evaluator.js";
export { OPEN_FACTORY_INSPECTION_FORMAT } from "./types.js";
export type * from "./types.js";

/** Defaults sized for hand-authored factories. */
export const DEFAULT_OPEN_FACTORY_INSPECTION_LIMITS: OpenFactoryInspectionLimits = Object.freeze({
  maxEntries: 5_000,
  maxFileBytes: 1024 * 1024,
  maxTotalBytes: 16 * 1024 * 1024,
  maxYamlNodes: 50_000,
  maxYamlDepth: 64,
  maxStages: 500,
  maxScopeDepth: 16,
  maxDiagnostics: 500,
});

/** Hard ceilings. A caller may lower any limit, and raise it only up to these values. */
export const OPEN_FACTORY_INSPECTION_LIMIT_CEILINGS: OpenFactoryInspectionLimits = Object.freeze({
  maxEntries: 50_000,
  maxFileBytes: 8 * 1024 * 1024,
  maxTotalBytes: 128 * 1024 * 1024,
  maxYamlNodes: 500_000,
  maxYamlDepth: 128,
  maxStages: 5_000,
  maxScopeDepth: 64,
  maxDiagnostics: 5_000,
});

export interface OpenFactoryInspectionOptions {
  readonly limits?: Partial<OpenFactoryInspectionLimits>;
}

function resolveLimits(partial: Partial<OpenFactoryInspectionLimits> | undefined): OpenFactoryInspectionLimits {
  const limits = { ...DEFAULT_OPEN_FACTORY_INSPECTION_LIMITS };
  for (const [key, value] of Object.entries(partial ?? {})) {
    if (!Object.hasOwn(DEFAULT_OPEN_FACTORY_INSPECTION_LIMITS, key)) throw new TypeError(`Unknown Open Factory inspection limit "${key}".`);
    const ceiling = OPEN_FACTORY_INSPECTION_LIMIT_CEILINGS[key as keyof OpenFactoryInspectionLimits];
    if (value === undefined) continue;
    if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1 || value > ceiling) throw new TypeError(`Open Factory inspection limit ${key} must be an integer from 1 to ${ceiling}.`);
    limits[key as keyof OpenFactoryInspectionLimits] = value;
  }
  return Object.freeze(limits);
}

async function inspect(tree: FactoryTreeAccess, limits: OpenFactoryInspectionLimits, sink: DiagnosticSink, complete = true): Promise<OpenFactoryInspection> {
  // Load (and digest-check) the pinned schemas before touching the project, so a damaged install
  // fails loudly instead of producing an unvalidated inventory.
  const schemas = loadPinnedOpenFactorySchemas();
  const snapshot = await new Collector(tree, limits, sink, complete).collect();
  const analysis = analyzeSnapshot(snapshot, sink, limits, schemas);
  return Object.freeze({
    format: OPEN_FACTORY_INSPECTION_FORMAT,
    status: sink.status(analysis.versionSupported),
    executionApproval: "not-granted" as const,
    spec: { declaredVersion: analysis.declaredVersion, supportedVersion: OPEN_FACTORY_SPEC_PIN.specVersion, pin: OPEN_FACTORY_SPEC_PIN },
    limits,
    summary: {
      errors: sink.errors,
      warnings: sink.warnings,
      byCategory: { ...sink.byCategory },
      droppedDiagnostics: sink.dropped,
      filesRead: snapshot.filesRead,
      bytesRead: snapshot.bytesRead,
    },
    diagnostics: Object.freeze([...sink.kept]),
    inventory: analysis.inventory,
  });
}

/**
 * Inspects the Factory rooted at `root`, an absolute path to the directory containing factory.yaml.
 * Resolves with a result for any project content, including hostile content; rejects only for
 * caller errors (a relative root, unknown or out-of-range limits) or a damaged package install.
 */
export async function inspectOpenFactoryProject(root: string, options: OpenFactoryInspectionOptions = {}): Promise<OpenFactoryInspection> {
  if (typeof root !== "string" || !path.isAbsolute(root)) throw new TypeError("inspectOpenFactoryProject requires an absolute Factory root path.");
  const limits = resolveLimits(options.limits);
  const sink = new DiagnosticSink(limits.maxDiagnostics);
  return inspect(new DiskFactoryTree(path.resolve(root)), limits, sink);
}

/**
 * Inspects caller-supplied files keyed by Factory-relative POSIX path, for a host that already holds
 * the bytes (for example from a Git object or an upload). Keys that are absolute, contain `..`,
 * backslashes or empty segments, or are not in normalized form are refused with a diagnostic.
 */
export async function inspectOpenFactoryFiles(
  files: Readonly<Record<string, string | Uint8Array>> | ReadonlyMap<string, string | Uint8Array>,
  options: OpenFactoryInspectionOptions = {},
): Promise<OpenFactoryInspection> {
  const limits = resolveLimits(options.limits);
  const sink = new DiagnosticSink(limits.maxDiagnostics);
  const accepted = new Map<string, Uint8Array>();
  let complete = true;
  const entries = files instanceof Map ? [...files.entries()] : Object.entries(files);
  if (entries.length > limits.maxEntries) {
    complete = false;
    sink.add({ severity: "error", category: "refused", code: "limit.entries", message: `More than ${limits.maxEntries} files were supplied.`, hint: "Supply only the Factory's files, or raise maxEntries within its ceiling." });
  }
  const encoder = new TextEncoder();
  for (const [key, value] of entries.slice(0, limits.maxEntries)) {
    const normalized = typeof key === "string" ? safeRelativePath(key) : undefined;
    if (normalized === undefined || normalized !== key) {
      complete = false;
      sink.add({ severity: "error", category: "refused", code: "input.path", file: String(key), message: `Supplied path "${String(key)}" is not a normalized relative path inside the Factory root.`, hint: "Key files by their Factory-relative POSIX path, for example workers/foreman/worker.md." });
      continue;
    }
    if (typeof value === "string") accepted.set(key, encoder.encode(value));
    else if (value instanceof Uint8Array) accepted.set(key, value);
    else {
      complete = false;
      sink.add({ severity: "error", category: "refused", code: "input.content", file: key, message: `Supplied content for ${key} is neither a string nor bytes.`, hint: "Pass file contents as a string or Uint8Array." });
    }
  }
  return inspect(new MemoryFactoryTree(accepted), limits, sink, complete);
}
