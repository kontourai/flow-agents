// A deliberately small JSON Schema 2020-12 evaluator for the pinned Open Factory schemas.
//
// It knows exactly the keywords those schemas use. Loading a schema that contains any other keyword
// throws, so a future schema revision can never have one of its constraints silently ignored. Each
// pinned file is read from the package and must match its pinned sha256 before it is used.
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { flowAgentsPackageRoot } from "../lib/package-version.js";
import { OPEN_FACTORY_SPEC_PIN, type OpenFactorySchemaFile } from "./spec-pin.js";
import type { JsonValue } from "./yaml-document.js";

type Schema = boolean | { readonly [keyword: string]: unknown };

export interface SchemaIssue {
  /** JSON Pointer into the validated document. */
  readonly pointer: string;
  readonly keyword: string;
  readonly message: string;
  /** Location in the pinned schema, for example `factory.schema.json#/$defs/blueprint`. */
  readonly schemaPath: string;
  /** The nearest schema `description`, which usually states the rule in the spec's words. */
  readonly rule?: string;
}

const ANNOTATIONS = new Set(["$schema", "title", "description", "examples", "default"]);
const APPLICATOR_MAPS = new Set(["$defs", "properties", "patternProperties"]);
const SINGLE_SUBSCHEMA = new Set(["additionalProperties", "propertyNames", "items", "not", "if", "then", "else"]);
const SUBSCHEMA_LISTS = new Set(["oneOf", "anyOf", "allOf"]);
const ASSERTIONS = new Set(["type", "const", "enum", "required", "minItems", "uniqueItems", "minLength", "pattern", "minimum", "maximum", "minProperties", "dependentRequired", "$ref"]);
const SUPPORTED_TYPES = new Set(["object", "array", "string", "number", "integer", "boolean", "null"]);

/** Every keyword this evaluator implements. Anything else in a pinned schema is a load failure. */
export const SUPPORTED_SCHEMA_KEYWORDS: ReadonlySet<string> = new Set([...ANNOTATIONS, ...APPLICATOR_MAPS, ...SINGLE_SUBSCHEMA, ...SUBSCHEMA_LISTS, ...ASSERTIONS]);

export class OpenFactorySchemaLoadError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "OpenFactorySchemaLoadError";
  }
}

export class SchemaEvaluationBudgetError extends Error {
  constructor() {
    super("Schema evaluation step budget exceeded.");
    this.name = "SchemaEvaluationBudgetError";
  }
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Throws unless every keyword at every schema position is one this evaluator implements. */
export function assertSupportedSchema(schema: unknown, where: string): void {
  if (typeof schema === "boolean") return;
  if (!isObject(schema)) throw new OpenFactorySchemaLoadError(`${where}: a schema must be an object or boolean.`);
  for (const [keyword, value] of Object.entries(schema)) {
    const at = `${where}/${keyword}`;
    if (ANNOTATIONS.has(keyword)) continue;
    if (APPLICATOR_MAPS.has(keyword)) {
      if (!isObject(value)) throw new OpenFactorySchemaLoadError(`${at}: expected an object of schemas.`);
      for (const [name, child] of Object.entries(value)) assertSupportedSchema(child, `${at}/${name}`);
      if (keyword === "patternProperties") for (const pattern of Object.keys(value)) compilePattern(pattern, at);
      continue;
    }
    if (SINGLE_SUBSCHEMA.has(keyword)) { assertSupportedSchema(value, at); continue; }
    if (SUBSCHEMA_LISTS.has(keyword)) {
      if (!Array.isArray(value) || value.length === 0) throw new OpenFactorySchemaLoadError(`${at}: expected a non-empty schema array.`);
      value.forEach((child, index) => assertSupportedSchema(child, `${at}/${index}`));
      continue;
    }
    if (!ASSERTIONS.has(keyword)) throw new OpenFactorySchemaLoadError(`${at}: unsupported JSON Schema keyword "${keyword}". The inspector refuses to ignore a constraint it cannot evaluate.`);
    if (keyword === "type") {
      const types = Array.isArray(value) ? value : [value];
      if (types.length === 0 || types.some((type) => typeof type !== "string" || !SUPPORTED_TYPES.has(type))) throw new OpenFactorySchemaLoadError(`${at}: unsupported type.`);
    }
    if (keyword === "pattern") compilePattern(String(value), at);
    if (keyword === "$ref" && (typeof value !== "string" || !/^(?:[a-z0-9-]+\.schema\.json)?#(?:\/[^/]+)*$/.test(value))) throw new OpenFactorySchemaLoadError(`${at}: unsupported $ref form "${String(value)}".`);
  }
}

const patternCache = new Map<string, RegExp>();
function compilePattern(pattern: string, where: string): RegExp {
  let compiled = patternCache.get(pattern);
  if (!compiled) {
    try {
      compiled = new RegExp(pattern, "u");
    } catch (error) {
      throw new OpenFactorySchemaLoadError(`${where}: invalid pattern: ${error instanceof Error ? error.message : String(error)}`);
    }
    patternCache.set(pattern, compiled);
  }
  return compiled;
}

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (isObject(value)) return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonical(value[key])}`).join(",")}}`;
  return JSON.stringify(value);
}

function typeMatches(type: string, value: unknown): boolean {
  switch (type) {
    case "null": return value === null;
    case "boolean": return typeof value === "boolean";
    case "string": return typeof value === "string";
    case "number": return typeof value === "number" && Number.isFinite(value);
    case "integer": return typeof value === "number" && Number.isInteger(value);
    case "array": return Array.isArray(value);
    case "object": return isObject(value);
    default: return false;
  }
}

function escapePointer(segment: string): string {
  return segment.replace(/~/g, "~0").replace(/\//g, "~1");
}

function describe(value: unknown): string {
  if (value === null) return "null";
  if (Array.isArray(value)) return "an array";
  if (typeof value === "number" && Number.isInteger(value)) return "an integer";
  return typeof value === "object" ? "an object" : `a ${typeof value}`;
}

interface Context {
  readonly file: OpenFactorySchemaFile;
  readonly schemaPath: string;
  readonly rule?: string;
}

export class PinnedSchemaSet {
  readonly #documents: ReadonlyMap<OpenFactorySchemaFile, Record<string, unknown>>;
  #budget = 0;

  constructor(documents: ReadonlyMap<OpenFactorySchemaFile, Record<string, unknown>>) {
    for (const [file, schema] of documents) assertSupportedSchema(schema, file);
    this.#documents = documents;
    // Every $ref must resolve now, not at the first document that happens to reach it.
    for (const [file, schema] of documents) this.#checkRefs(schema, file);
  }

  #checkRefs(schema: unknown, file: OpenFactorySchemaFile): void {
    if (!isObject(schema)) return;
    if (typeof schema.$ref === "string") this.#resolve(schema.$ref, file);
    for (const [keyword, value] of Object.entries(schema)) {
      if (APPLICATOR_MAPS.has(keyword) && isObject(value)) for (const child of Object.values(value)) this.#checkRefs(child, file);
      else if (SINGLE_SUBSCHEMA.has(keyword)) this.#checkRefs(value, file);
      else if (SUBSCHEMA_LISTS.has(keyword) && Array.isArray(value)) for (const child of value) this.#checkRefs(child, file);
    }
  }

  #resolve(ref: string, file: OpenFactorySchemaFile): { schema: Schema; file: OpenFactorySchemaFile; schemaPath: string } {
    const hash = ref.indexOf("#");
    const target = (hash > 0 ? ref.slice(0, hash) : file) as OpenFactorySchemaFile;
    const document = this.#documents.get(target);
    if (!document) throw new OpenFactorySchemaLoadError(`${file}: $ref "${ref}" names a schema outside the pinned set.`);
    let node: unknown = document;
    for (const segment of ref.slice(hash + 1).split("/").slice(1)) {
      const key = segment.replace(/~1/g, "/").replace(/~0/g, "~");
      node = isObject(node) ? node[key] : undefined;
    }
    if (typeof node !== "boolean" && !isObject(node)) throw new OpenFactorySchemaLoadError(`${file}: $ref "${ref}" does not resolve.`);
    return { schema: node as Schema, file: target, schemaPath: `${target}${ref.slice(hash)}` };
  }

  /** Validates one document against one pinned root schema. Returns at most `maxIssues` issues. */
  validate(file: OpenFactorySchemaFile, value: JsonValue, options: { maxIssues?: number; maxSteps?: number } = {}): SchemaIssue[] {
    const root = this.#documents.get(file);
    if (!root) throw new OpenFactorySchemaLoadError(`Unknown pinned schema ${file}.`);
    this.#budget = options.maxSteps ?? 200_000;
    const issues = this.#evaluate(root, value, "", { file, schemaPath: `${file}#`, rule: typeof root.description === "string" ? root.description : undefined });
    return issues.slice(0, options.maxIssues ?? 50);
  }

  #evaluate(schema: Schema, value: unknown, pointer: string, context: Context): SchemaIssue[] {
    if (--this.#budget < 0) throw new SchemaEvaluationBudgetError();
    const issue = (keyword: string, message: string, at = pointer): SchemaIssue => ({ pointer: at, keyword, message, schemaPath: `${context.schemaPath}/${keyword}`, ...(context.rule ? { rule: context.rule } : {}) });
    if (schema === true) return [];
    if (schema === false) return [issue("false", pointer ? `${pointer.split("/").pop()?.replace(/~1/g, "/").replace(/~0/g, "~")} is not allowed here` : "no value is allowed here")];
    const rule = typeof schema.description === "string" ? schema.description : context.rule;
    const here: Context = { ...context, rule };
    const child = (keyword: string, extra = ""): Context => ({ file: here.file, schemaPath: `${here.schemaPath}/${keyword}${extra}`, rule });
    const issues: SchemaIssue[] = [];

    if (typeof schema.$ref === "string") {
      const resolved = this.#resolve(schema.$ref, here.file);
      const refRule = typeof resolved.schema === "object" && typeof resolved.schema.description === "string" ? resolved.schema.description : rule;
      issues.push(...this.#evaluate(resolved.schema, value, pointer, { file: resolved.file, schemaPath: resolved.schemaPath, rule: refRule }));
    }
    if (schema.type !== undefined) {
      const types = (Array.isArray(schema.type) ? schema.type : [schema.type]) as string[];
      if (!types.some((type) => typeMatches(type, value))) {
        issues.push(issue("type", `must be ${types.join(" or ")}, found ${describe(value)}`));
        return issues;
      }
    }
    if ("const" in schema && canonical(schema.const) !== canonical(value)) issues.push(issue("const", `must equal ${JSON.stringify(schema.const)}`));
    if (Array.isArray(schema.enum) && !schema.enum.some((option) => canonical(option) === canonical(value))) issues.push(issue("enum", `must be one of ${schema.enum.map((option) => JSON.stringify(option)).join(", ")}`));

    if (typeof value === "string") {
      if (typeof schema.minLength === "number" && [...value].length < schema.minLength) issues.push(issue("minLength", schema.minLength === 1 ? "must not be empty" : `must have at least ${schema.minLength} characters`));
      if (typeof schema.pattern === "string" && !compilePattern(schema.pattern, here.schemaPath).test(value)) issues.push(issue("pattern", `does not match the required form ${schema.pattern}`));
    }
    if (typeof value === "number") {
      if (typeof schema.minimum === "number" && value < schema.minimum) issues.push(issue("minimum", `must be >= ${schema.minimum}`));
      if (typeof schema.maximum === "number" && value > schema.maximum) issues.push(issue("maximum", `must be <= ${schema.maximum}`));
    }
    if (Array.isArray(value)) {
      if (typeof schema.minItems === "number" && value.length < schema.minItems) issues.push(issue("minItems", `must have at least ${schema.minItems} item${schema.minItems === 1 ? "" : "s"}`));
      if (schema.uniqueItems === true) {
        const seen = new Map<string, number>();
        value.forEach((item, index) => {
          const key = canonical(item);
          const first = seen.get(key);
          if (first !== undefined) issues.push(issue("uniqueItems", `duplicates item ${first}`, `${pointer}/${index}`));
          else seen.set(key, index);
        });
      }
      if (schema.items !== undefined) value.forEach((item, index) => issues.push(...this.#evaluate(schema.items as Schema, item, `${pointer}/${index}`, child("items"))));
    }
    if (isObject(value)) {
      const keys = Object.keys(value);
      if (Array.isArray(schema.required)) for (const name of schema.required as string[]) if (!Object.hasOwn(value, name)) issues.push(issue("required", `missing required property "${name}"`));
      if (typeof schema.minProperties === "number" && keys.length < schema.minProperties) issues.push(issue("minProperties", `must declare at least ${schema.minProperties} entr${schema.minProperties === 1 ? "y" : "ies"}`));
      if (isObject(schema.dependentRequired)) {
        for (const [name, needs] of Object.entries(schema.dependentRequired)) {
          if (!Object.hasOwn(value, name)) continue;
          for (const need of needs as string[]) if (!Object.hasOwn(value, need)) issues.push(issue("dependentRequired", `"${name}" requires "${need}"`));
        }
      }
      const properties = isObject(schema.properties) ? schema.properties : {};
      const patterns = isObject(schema.patternProperties) ? Object.entries(schema.patternProperties) : [];
      for (const key of keys) {
        const at = `${pointer}/${escapePointer(key)}`;
        if (schema.propertyNames !== undefined) {
          const nameIssues = this.#evaluate(schema.propertyNames as Schema, key, at, child("propertyNames"));
          if (nameIssues.length) issues.push(issue("propertyNames", `"${key}" is not an allowed name${nameIssues[0] ? `: ${nameIssues[0].message}` : ""}`, at));
        }
        let matched = false;
        if (Object.hasOwn(properties, key)) {
          matched = true;
          issues.push(...this.#evaluate(properties[key] as Schema, value[key], at, child("properties", `/${escapePointer(key)}`)));
        }
        for (const [pattern, sub] of patterns) {
          if (!compilePattern(pattern, here.schemaPath).test(key)) continue;
          matched = true;
          issues.push(...this.#evaluate(sub as Schema, value[key], at, child("patternProperties", `/${escapePointer(pattern)}`)));
        }
        if (!matched && schema.additionalProperties !== undefined) {
          if (schema.additionalProperties === false) issues.push(issue("additionalProperties", `unknown property "${key}"; only declared properties and "x-" extension keys are allowed`, at));
          else issues.push(...this.#evaluate(schema.additionalProperties as Schema, value[key], at, child("additionalProperties")));
        }
      }
    }

    if (Array.isArray(schema.allOf)) schema.allOf.forEach((sub, index) => issues.push(...this.#evaluate(sub as Schema, value, pointer, child("allOf", `/${index}`))));
    if (Array.isArray(schema.anyOf)) {
      const results = schema.anyOf.map((sub, index) => this.#evaluate(sub as Schema, value, pointer, child("anyOf", `/${index}`)));
      if (!results.some((result) => result.length === 0)) issues.push(issue("anyOf", "does not match any allowed form"));
    }
    if (Array.isArray(schema.oneOf)) {
      const results = schema.oneOf.map((sub, index) => this.#evaluate(sub as Schema, value, pointer, child("oneOf", `/${index}`)));
      const passing = results.filter((result) => result.length === 0).length;
      if (passing !== 1) {
        // A single near miss is the most actionable explanation; otherwise state the rule.
        const ranked = results.map((result, index) => ({ result, index })).sort((a, b) => a.result.length - b.result.length);
        const detail = passing === 0 && ranked.length > 1 && ranked[0].result.length < ranked[1].result.length ? `; closest form: ${ranked[0].result[0]?.message}` : "";
        issues.push(issue("oneOf", passing === 0 ? `does not match any allowed form${detail}` : `matches ${passing} mutually exclusive forms; exactly one is allowed`));
      }
    }
    if (schema.not !== undefined && this.#evaluate(schema.not as Schema, value, pointer, child("not")).length === 0) issues.push(issue("not", "uses a combination that is not allowed"));
    if (schema.if !== undefined) {
      const holds = this.#evaluate(schema.if as Schema, value, pointer, child("if")).length === 0;
      const branch = holds ? schema.then : schema.else;
      if (branch !== undefined) issues.push(...this.#evaluate(branch as Schema, value, pointer, child(holds ? "then" : "else")));
    }
    return issues;
  }
}

let cached: PinnedSchemaSet | undefined;

/** Reads the shipped pinned schemas once, verifying each file's sha256 against the pin. */
export function loadPinnedOpenFactorySchemas(root = flowAgentsPackageRoot()): PinnedSchemaSet {
  if (cached && root === flowAgentsPackageRoot()) return cached;
  const directory = path.join(root, OPEN_FACTORY_SPEC_PIN.schemaDirectory);
  const documents = new Map<OpenFactorySchemaFile, Record<string, unknown>>();
  for (const [file, digest] of Object.entries(OPEN_FACTORY_SPEC_PIN.schemas) as [OpenFactorySchemaFile, string][]) {
    let bytes: Buffer;
    try {
      bytes = fs.readFileSync(path.join(directory, file));
    } catch (error) {
      throw new OpenFactorySchemaLoadError(`Pinned Open Factory schema ${file} is missing from ${directory}: ${error instanceof Error ? error.message : String(error)}`);
    }
    const actual = createHash("sha256").update(bytes).digest("hex");
    if (actual !== digest) throw new OpenFactorySchemaLoadError(`Pinned Open Factory schema ${file} has sha256 ${actual}, expected ${digest}. Restore the upstream bytes; do not edit pinned schemas.`);
    const parsed = JSON.parse(bytes.toString("utf8")) as unknown;
    if (!isObject(parsed)) throw new OpenFactorySchemaLoadError(`Pinned Open Factory schema ${file} is not an object.`);
    documents.set(file, parsed);
  }
  const set = new PinnedSchemaSet(documents);
  if (root === flowAgentsPackageRoot()) cached = set;
  return set;
}
