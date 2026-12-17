// Bounded, read-only access to an Open Factory tree, from disk or from caller-supplied bytes.
//
// Only paths the spec's directory layout names are listed or read. Symlinks are never followed:
// every path segment is checked with lstat, and files open with O_NOFOLLOW | O_NONBLOCK, then are
// checked again by descriptor so a swapped entry, FIFO or device is refused rather than read.
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";

export type EntryKind = "file" | "directory" | "symlink" | "other";

export type ListResult =
  | { readonly ok: true; readonly entries: ReadonlyArray<{ readonly name: string; readonly kind: EntryKind }> }
  | { readonly ok: false; readonly reason: "missing" | "not-directory" | "symlink" | "unreadable"; readonly detail?: string };

export type ReadResult =
  | { readonly ok: true; readonly bytes: Uint8Array }
  | { readonly ok: false; readonly reason: "missing" | "not-file" | "symlink" | "too-large" | "unreadable"; readonly detail?: string };

/** The two operations the inspector needs. Paths are factory-relative POSIX paths already checked by `safeRelativePath`. */
export interface FactoryTreeAccess {
  list(relative: string, remaining: number): Promise<ListResult>;
  read(relative: string, maxBytes: number): Promise<ReadResult>;
}

/**
 * Normalizes an authored factory-relative path. Returns undefined for absolute paths, backslashes,
 * NUL bytes, empty or `.` segments, and any `..` that leaves the root.
 */
export function safeRelativePath(candidate: string): string | undefined {
  if (!candidate || candidate.includes("\0") || candidate.includes("\\") || candidate.startsWith("/") || /^[A-Za-z]:/.test(candidate)) return undefined;
  const normalized = path.posix.normalize(candidate);
  if (normalized === "." || normalized === ".." || normalized.startsWith("../") || normalized.startsWith("/")) return undefined;
  if (normalized.split("/").some((segment) => segment === "" || segment === "." || segment === "..")) return undefined;
  return normalized;
}

const O_NOFOLLOW = fs.constants.O_NOFOLLOW ?? 0;
const O_NONBLOCK = fs.constants.O_NONBLOCK ?? 0;

function kindOf(stat: fs.Stats | fs.Dirent): EntryKind {
  if (stat.isSymbolicLink()) return "symlink";
  if (stat.isDirectory()) return "directory";
  if (stat.isFile()) return "file";
  return "other";
}

function errorCode(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException | undefined)?.code;
}

/** Disk access rooted at an existing directory. The root itself may sit below symlinked parents. */
export class DiskFactoryTree implements FactoryTreeAccess {
  readonly #root: string;

  constructor(root: string) {
    this.#root = root;
  }

  /** lstat each segment below the root; returns the final stat or a refusal reason. */
  async #walk(relative: string): Promise<{ ok: true; stat: fs.Stats; absolute: string } | { ok: false; reason: "missing" | "symlink" | "unreadable"; detail?: string }> {
    let absolute = this.#root;
    let stat: fs.Stats;
    try {
      stat = await fs.promises.lstat(absolute);
    } catch (error) {
      return { ok: false, reason: errorCode(error) === "ENOENT" ? "missing" : "unreadable", detail: errorCode(error) };
    }
    if (stat.isSymbolicLink()) return { ok: false, reason: "symlink", detail: "Factory root" };
    const segments = relative ? relative.split("/") : [];
    for (let index = 0; index < segments.length; index++) {
      absolute = path.join(absolute, segments[index]);
      try {
        stat = await fs.promises.lstat(absolute);
      } catch (error) {
        return errorCode(error) === "ENOENT" || errorCode(error) === "ENOTDIR" ? { ok: false, reason: "missing" } : { ok: false, reason: "unreadable", detail: errorCode(error) };
      }
      if (stat.isSymbolicLink()) return { ok: false, reason: "symlink", detail: segments.slice(0, index + 1).join("/") };
      if (index < segments.length - 1 && !stat.isDirectory()) return { ok: false, reason: "missing" };
    }
    return { ok: true, stat, absolute };
  }

  async list(relative: string, remaining: number): Promise<ListResult> {
    const walked = await this.#walk(relative);
    if (!walked.ok) return walked;
    if (!walked.stat.isDirectory()) return { ok: false, reason: "not-directory" };
    try {
      // Let the collector diagnose the first excess entry without buffering
      // an entire oversized directory. The iterator closes the handle on break.
      const entries: Array<{ name: string; kind: EntryKind }> = [];
      for await (const entry of await fs.promises.opendir(walked.absolute)) {
        entries.push({ name: entry.name, kind: kindOf(entry) });
        if (entries.length > remaining) break;
      }
      return { ok: true, entries: entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0)) };
    } catch (error) {
      return { ok: false, reason: "unreadable", detail: errorCode(error) };
    }
  }

  async read(relative: string, maxBytes: number): Promise<ReadResult> {
    const walked = await this.#walk(relative);
    if (!walked.ok) return walked;
    if (!walked.stat.isFile()) return { ok: false, reason: "not-file", detail: kindOf(walked.stat) };
    if (walked.stat.size > maxBytes) return { ok: false, reason: "too-large", detail: String(walked.stat.size) };
    let handle: fs.promises.FileHandle | undefined;
    try {
      handle = await fs.promises.open(walked.absolute, fs.constants.O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
      const opened = await handle.stat();
      if (!opened.isFile() || opened.dev !== walked.stat.dev || opened.ino !== walked.stat.ino) return { ok: false, reason: "not-file", detail: "changed while reading" };
      const buffer = Buffer.alloc(Math.min(maxBytes, opened.size) + 1);
      let length = 0;
      while (length < buffer.length) {
        const { bytesRead } = await handle.read(buffer, length, buffer.length - length, length);
        if (bytesRead === 0) break;
        length += bytesRead;
      }
      if (length !== opened.size || (await handle.stat()).size !== opened.size) return { ok: false, reason: "unreadable", detail: "size changed while reading" };
      if (length > maxBytes) return { ok: false, reason: "too-large", detail: `>${maxBytes}` };
      return { ok: true, bytes: buffer.subarray(0, length) };
    } catch (error) {
      return errorCode(error) === "ELOOP" ? { ok: false, reason: "symlink", detail: relative } : { ok: false, reason: "unreadable", detail: errorCode(error) };
    } finally {
      await handle?.close();
    }
  }
}

/** In-memory access over caller-supplied files. Invalid keys are reported by the caller, not silently kept. */
export class MemoryFactoryTree implements FactoryTreeAccess {
  readonly #files = new Map<string, Uint8Array>();
  readonly #directories = new Map<string, Map<string, EntryKind>>();

  constructor(files: ReadonlyMap<string, Uint8Array>) {
    this.#directories.set("", new Map());
    for (const [relative, bytes] of files) {
      this.#files.set(relative, bytes);
      const segments = relative.split("/");
      for (let index = 0; index < segments.length; index++) {
        const parent = segments.slice(0, index).join("/");
        const kind: EntryKind = index === segments.length - 1 ? "file" : "directory";
        if (!this.#directories.has(parent)) this.#directories.set(parent, new Map());
        const existing = this.#directories.get(parent)!.get(segments[index]);
        // A name used as both a file and a directory cannot exist on disk; treat it as unreadable.
        this.#directories.get(parent)!.set(segments[index], existing && existing !== kind ? "other" : kind);
        if (kind === "directory" && !this.#directories.has(segments.slice(0, index + 1).join("/"))) this.#directories.set(segments.slice(0, index + 1).join("/"), new Map());
      }
    }
  }

  async list(relative: string): Promise<ListResult> {
    const directory = this.#directories.get(relative);
    if (!directory) return { ok: false, reason: this.#files.has(relative) ? "not-directory" : "missing" };
    return { ok: true, entries: [...directory].map(([name, kind]) => ({ name, kind })).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0)) };
  }

  async read(relative: string, maxBytes: number): Promise<ReadResult> {
    const bytes = this.#files.get(relative);
    if (!bytes) return { ok: false, reason: this.#directories.has(relative) ? "not-file" : "missing" };
    if (bytes.byteLength > maxBytes) return { ok: false, reason: "too-large", detail: String(bytes.byteLength) };
    return { ok: true, bytes };
  }
}

export function sha256(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false });

/** Strict UTF-8 decoding; undefined when the bytes are not valid UTF-8. */
export function decodeUtf8(bytes: Uint8Array): string | undefined {
  try {
    return decoder.decode(bytes);
  } catch {
    return undefined;
  }
}
