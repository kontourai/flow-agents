// Strict, bounded YAML reading for Open Factory files.
//
// The YAML 1.2 core schema with duplicate-key rejection is parsed into a JSON-compatible value by
// a bounded walk of the document tree. Anchors, aliases, explicit tags, directives, merge keys
// and non-finite numbers are refused rather than interpreted, so no file can expand beyond its
// own bytes or reach a custom type constructor.
import { isAlias, isMap, isPair, isScalar, isSeq, parseDocument, type Document } from "yaml";

export type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue };

export interface YamlLimits {
  readonly maxYamlNodes: number;
  readonly maxYamlDepth: number;
}

export type YamlFailureCode =
  | "yaml.syntax"
  | "yaml.duplicate-key"
  | "yaml.multiple-documents"
  | "yaml.resource-exhaustion"
  | "yaml.alias"
  | "yaml.anchor"
  | "yaml.tag"
  | "yaml.directive"
  | "yaml.complex-key"
  | "yaml.non-finite-number"
  | "yaml.node-limit"
  | "yaml.depth-limit";

export interface YamlFailure {
  readonly code: YamlFailureCode;
  readonly message: string;
  readonly line?: number;
  readonly column?: number;
}

// Authored key order per converted mapping. JavaScript objects list integer-like keys first, but
// blueprint stages and gates are ordered by the author, so ordered readers use this instead.
const keyOrder = new WeakMap<object, readonly string[]>();

/** Keys of a converted mapping in authored order; falls back to Object.keys for other objects. */
export function orderedKeys(value: object): string[] {
  return [...(keyOrder.get(value) ?? Object.keys(value))];
}

export type YamlResult = { readonly ok: true; readonly value: JsonValue } | { readonly ok: false; readonly failures: readonly YamlFailure[] };

const PARSE_OPTIONS = {
  version: "1.2",
  schema: "core",
  strict: true,
  uniqueKeys: true,
  merge: false,
  prettyErrors: true,
  stringKeys: true,
  intAsBigInt: false,
} as const;

const ERROR_CODES: Record<string, YamlFailureCode> = {
  DUPLICATE_KEY: "yaml.duplicate-key",
  MULTIPLE_DOCS: "yaml.multiple-documents",
  RESOURCE_EXHAUSTION: "yaml.resource-exhaustion",
  NON_STRING_KEY: "yaml.complex-key",
};

function position(linePos: unknown, lineOffset: number): { line?: number; column?: number } {
  const first = Array.isArray(linePos) ? linePos[0] : undefined;
  if (!first || typeof first.line !== "number") return {};
  return { line: first.line + lineOffset, column: first.col };
}

function nodeLine(source: string, range: unknown, lineOffset: number): { line?: number } {
  if (!Array.isArray(range) || typeof range[0] !== "number") return {};
  let line = 1;
  for (let index = 0; index < range[0] && index < source.length; index++) if (source.charCodeAt(index) === 10) line++;
  return { line: line + lineOffset };
}

/**
 * Parses one YAML document. `lineOffset` shifts reported lines, so frontmatter errors point at the
 * line in the Markdown file rather than in the extracted block.
 */
export function parseStrictYaml(source: string, limits: YamlLimits, lineOffset = 0): YamlResult {
  let document: Document.Parsed;
  try {
    document = parseDocument(source, PARSE_OPTIONS);
  } catch (error) {
    return { ok: false, failures: [{ code: "yaml.syntax", message: `YAML could not be parsed: ${error instanceof Error ? error.message : String(error)}` }] };
  }
  const failures: YamlFailure[] = [];
  const seenCodes = new Set<string>();
  for (const problem of [...document.errors, ...document.warnings]) {
    const code = ERROR_CODES[problem.code] ?? (problem.code === "TAG_RESOLVE_FAILED" ? "yaml.tag" : "yaml.syntax");
    // A pathological input can yield thousands of repeated errors; the first of each kind is enough.
    if (seenCodes.has(code)) continue;
    seenCodes.add(code);
    failures.push({ code, message: problem.message.split("\n")[0], ...position(problem.linePos, lineOffset) });
  }
  if (failures.length) return { ok: false, failures };
  const tagHandles = Object.keys(document.directives?.tags ?? {}).filter((handle) => handle !== "!!");
  if (document.directives?.yaml?.explicit || tagHandles.length) {
    return { ok: false, failures: [{ code: "yaml.directive", message: "YAML directives (%YAML, %TAG) are not supported; Open Factory files are plain YAML 1.2 documents." }] };
  }

  let nodes = 0;
  const fail = (failure: YamlFailure): never => { throw Object.assign(new Error(failure.message), { failure }); };
  const convert = (node: unknown, depth: number): JsonValue => {
    if (++nodes > limits.maxYamlNodes) fail({ code: "yaml.node-limit", message: `YAML document has more than ${limits.maxYamlNodes} nodes.` });
    if (depth > limits.maxYamlDepth) fail({ code: "yaml.depth-limit", message: `YAML document nests deeper than ${limits.maxYamlDepth} levels.` });
    if (node === null || node === undefined) return null;
    if (isAlias(node)) fail({ code: "yaml.alias", message: `YAML aliases (*${node.source}) are not supported; repeat the value instead.`, ...nodeLine(source, node.range, lineOffset) });
    const typed = node as { anchor?: string; tag?: string; range?: unknown };
    if (typed.anchor) fail({ code: "yaml.anchor", message: `YAML anchors (&${typed.anchor}) are not supported; repeat the value instead.`, ...nodeLine(source, typed.range, lineOffset) });
    if (typed.tag) fail({ code: "yaml.tag", message: `Explicit YAML tags (${typed.tag}) are not supported; use plain or quoted scalars.`, ...nodeLine(source, typed.range, lineOffset) });
    if (isScalar(node)) {
      const value = node.value;
      if (value === null || typeof value === "string" || typeof value === "boolean") return value;
      if (typeof value === "number") {
        if (!Number.isFinite(value)) fail({ code: "yaml.non-finite-number", message: "Non-finite numbers (.nan, .inf) are not JSON-compatible.", ...nodeLine(source, node.range, lineOffset) });
        return value;
      }
      return fail({ code: "yaml.tag", message: `Unsupported scalar type ${typeof value}.`, ...nodeLine(source, node.range, lineOffset) });
    }
    if (isSeq(node)) return node.items.map((item) => convert(item, depth + 1));
    if (isMap(node)) {
      const out: { [key: string]: JsonValue } = {};
      const order: string[] = [];
      keyOrder.set(out, order);
      for (const pair of node.items) {
        if (!isPair(pair)) fail({ code: "yaml.syntax", message: "Malformed mapping entry." });
        const key = pair.key;
        if (!isScalar(key) || typeof key.value !== "string") fail({ code: "yaml.complex-key", message: "Mapping keys must be plain strings.", ...nodeLine(source, (key as { range?: unknown } | null)?.range, lineOffset) });
        const keyNode = key as { value: string; anchor?: string; tag?: string; range?: unknown };
        if (keyNode.anchor || keyNode.tag) fail({ code: keyNode.anchor ? "yaml.anchor" : "yaml.tag", message: "Mapping keys must not carry anchors or tags.", ...nodeLine(source, keyNode.range, lineOffset) });
        nodes++;
        order.push(keyNode.value);
        // defineProperty keeps "__proto__" an ordinary own key instead of a prototype assignment.
        Object.defineProperty(out, keyNode.value, { value: convert(pair.value, depth + 1), enumerable: true, writable: true, configurable: true });
      }
      return out;
    }
    return fail({ code: "yaml.syntax", message: "Unsupported YAML node." });
  };
  try {
    return { ok: true, value: convert(document.contents, 0) };
  } catch (error) {
    const failure = (error as { failure?: YamlFailure }).failure;
    if (failure) return { ok: false, failures: [failure] };
    return { ok: false, failures: [{ code: "yaml.resource-exhaustion", message: `YAML document could not be converted: ${error instanceof Error ? error.message : String(error)}` }] };
  }
}

export interface Frontmatter {
  readonly frontmatter: string;
  /** Number of lines before the frontmatter content (the opening fence), for error positions. */
  readonly lineOffset: number;
  readonly body: string;
}

/** Normalizes CRLF/CR to LF and drops one leading byte-order mark. */
export function normalizeText(text: string): string {
  return text.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
}

/**
 * Splits `---` fenced frontmatter from a raw Markdown body. The file must start with the opening
 * fence and contain a matching closing fence. Returns undefined when either fence is missing.
 */
export function splitFrontmatter(normalized: string): Frontmatter | undefined {
  const lines = normalized.split("\n");
  if (!/^---[ \t]*$/.test(lines[0] ?? "")) return undefined;
  for (let index = 1; index < lines.length; index++) {
    if (/^---[ \t]*$/.test(lines[index])) {
      return { frontmatter: lines.slice(1, index).join("\n"), lineOffset: 1, body: lines.slice(index + 1).join("\n") };
    }
  }
  return undefined;
}
