// Deterministic identities for plans: a files digest anyone can reproduce with sha256sum, and a
// canonical-JSON digest for plans, host capabilities and bindings.
import { createHash } from "node:crypto";

const sha256 = (bytes: Uint8Array | string): string => createHash("sha256").update(bytes).digest("hex");

/** JSON with object keys sorted by code point, no whitespace, and `undefined` members omitted. */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") {
    if (typeof value === "number" && !Number.isFinite(value)) throw new TypeError("Non-finite numbers have no canonical JSON form.");
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item === undefined ? null : item)).join(",")}]`;
  const keys = Object.keys(value).filter((key) => (value as Record<string, unknown>)[key] !== undefined).sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson((value as Record<string, unknown>)[key])}`).join(",")}}`;
}

export const digestOf = (value: unknown): string => `sha256:${sha256(canonicalJson(value))}`;

/**
 * sha256 over one `<sha256 of file bytes>  <path>\n` line per file, sorted by the UTF-8 bytes of
 * the path: the output of `sha256sum` over the files in `LC_ALL=C` path order, hashed again.
 * String contents are encoded as UTF-8, exactly as the inspector reads them.
 */
export function openFactoryFilesDigest(files: ReadonlyMap<string, Uint8Array>): string {
  const encoder = new TextEncoder();
  const entries = [...files.entries()].map(([file, bytes]) => {
    if (/[\n\r\0]/.test(file)) throw new TypeError(`File path ${JSON.stringify(file)} has no line-safe digest form.`);
    return { key: encoder.encode(file), line: `${sha256(bytes)}  ${file}\n` };
  });
  entries.sort((a, b) => Buffer.compare(a.key, b.key));
  return `sha256:${sha256(entries.map((entry) => entry.line).join(""))}`;
}
