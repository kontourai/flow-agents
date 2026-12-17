// Phase one: a bounded walk of the spec's directory layout. Nothing outside the named layout is
// listed, and only the files the inspector parses are read. Every refusal becomes a diagnostic.
import { decodeUtf8, safeRelativePath, sha256, type FactoryTreeAccess, type ReadResult } from "./project-source.js";
import type { DiagnosticSink } from "./diagnostics.js";
import type { OpenFactoryInspectionLimits } from "./types.js";
import { parseStrictYaml, type JsonValue, type YamlResult } from "./yaml-document.js";

export interface LoadedFile {
  readonly file: string;
  readonly text: string;
  readonly bytes: number;
  readonly sha256: string;
}

/** `failed` means a diagnostic was already reported for the file. */
export type FileSlot = LoadedFile | "missing" | "failed";

export interface NamedSlot {
  readonly name: string;
  readonly file: string;
  readonly slot: FileSlot;
}

export interface WorkerSlot extends NamedSlot {
  readonly skills: readonly NamedSlot[];
}

export interface SuiteSlot extends NamedSlot {
  readonly tasks: readonly NamedSlot[];
  /** False when the tasks directory could not be listed completely. */
  readonly tasksListed: boolean;
}

export interface FactorySnapshot {
  readonly factory: FileSlot;
  readonly factoryYaml: YamlResult | null;
  readonly workers: readonly WorkerSlot[];
  readonly sharedSkills: readonly NamedSlot[];
  readonly automations: readonly NamedSlot[];
  readonly runners: readonly NamedSlot[];
  readonly webhooks: readonly NamedSlot[];
  readonly scorers: readonly NamedSlot[];
  readonly benchmarks: readonly SuiteSlot[];
  /** Authored `prompt.file` value -> loaded file, or why it could not be. */
  readonly promptFiles: ReadonlyMap<string, FileSlot | "unsafe">;
  /** False when a count or byte limit stopped the walk early; absence then proves nothing. */
  readonly complete: boolean;
  readonly filesRead: number;
  readonly bytesRead: number;
}

const FS_HINT = "The inspector reads only regular files inside the Factory root and never follows symlinks (SPEC §2). Replace the entry with a regular file or directory.";

export class Collector {
  readonly #tree: FactoryTreeAccess;
  readonly #limits: OpenFactoryInspectionLimits;
  readonly #sink: DiagnosticSink;
  #entries = 0;
  #bytes = 0;
  #files = 0;
  #complete = true;
  #stopped = false;

  /** `complete` is false when the caller already knows part of the tree was withheld. */
  constructor(tree: FactoryTreeAccess, limits: OpenFactoryInspectionLimits, sink: DiagnosticSink, complete = true) {
    this.#tree = tree;
    this.#limits = limits;
    this.#sink = sink;
    this.#complete = complete;
  }

  #truncate(code: string, message: string): void {
    this.#complete = false;
    if (this.#stopped) return;
    this.#stopped = true;
    this.#sink.add({ severity: "error", category: "refused", code, message, hint: "Raise the limit within its ceiling if this project is trusted, or reduce the project; checks that need the unread content were not reported as violations." });
  }

  /** Entries of a layout directory; null when it does not exist, undefined when it could not be listed. */
  async list(relative: string): Promise<ReadonlyArray<{ name: string; kind: string }> | null | undefined> {
    if (this.#stopped) return undefined;
    const result = await this.#tree.list(relative, this.#limits.maxEntries - this.#entries);
    if (!result.ok) {
      if (result.reason === "missing") return null;
      if (result.reason === "not-directory") {
        this.#sink.add({ severity: "error", category: "invalid", code: "layout.not-directory", file: relative, message: `${relative} must be a directory.`, hint: "Move the file aside; this path is reserved for a directory in the Factory layout (SPEC §2)." });
        return undefined;
      }
      this.#sink.add({ severity: "error", category: "refused", code: result.reason === "symlink" ? "fs.symlink" : "fs.unreadable", file: relative, message: result.reason === "symlink" ? `${result.detail ?? relative} is a symlink and was not followed.` : `${relative} could not be listed (${result.detail ?? "error"}).`, hint: FS_HINT });
      this.#complete = false;
      return undefined;
    }
    this.#entries += result.entries.length;
    if (this.#entries > this.#limits.maxEntries) {
      this.#truncate("limit.entries", `The Factory tree has more than ${this.#limits.maxEntries} entries in its layout directories.`);
      return undefined;
    }
    return result.entries;
  }

  async read(relative: string): Promise<FileSlot> {
    if (this.#stopped) return "failed";
    const result: ReadResult = await this.#tree.read(relative, this.#limits.maxFileBytes);
    if (!result.ok) {
      if (result.reason === "missing") return "missing";
      const code = result.reason === "symlink" ? "fs.symlink" : result.reason === "too-large" ? "limit.file-bytes" : result.reason === "not-file" ? "fs.not-regular-file" : "fs.unreadable";
      const message = result.reason === "symlink"
        ? `${result.detail ?? relative} is a symlink and was not followed.`
        : result.reason === "too-large"
          ? `${relative} is larger than ${this.#limits.maxFileBytes} bytes.`
          : result.reason === "not-file"
            ? `${relative} is not a regular file (${result.detail ?? "special entry"}).`
            : `${relative} could not be read (${result.detail ?? "error"}).`;
      this.#sink.add({ severity: "error", category: "refused", code, file: relative, message, hint: result.reason === "too-large" ? "Shrink the file or raise maxFileBytes within its ceiling." : FS_HINT });
      this.#complete = false;
      return "failed";
    }
    if (this.#bytes + result.bytes.byteLength > this.#limits.maxTotalBytes) {
      this.#truncate("limit.total-bytes", `Reading ${relative} would exceed ${this.#limits.maxTotalBytes} total bytes.`);
      return "failed";
    }
    this.#bytes += result.bytes.byteLength;
    this.#files++;
    const text = decodeUtf8(result.bytes);
    if (text === undefined) {
      this.#sink.add({ severity: "error", category: "invalid", code: "encoding.utf8", file: relative, message: `${relative} is not valid UTF-8.`, hint: "Factory files are UTF-8 documents (SPEC §3). Re-save the file as UTF-8." });
      return "failed";
    }
    return { file: relative, text, bytes: result.bytes.byteLength, sha256: sha256(result.bytes) };
  }

  /** Reports a layout entry that should be a directory or file but is a symlink or special entry. */
  #refuseEntry(relative: string, kind: string): void {
    this.#sink.add({ severity: "error", category: "refused", code: kind === "symlink" ? "fs.symlink" : "fs.not-regular-file", file: relative, message: kind === "symlink" ? `${relative} is a symlink and was not followed.` : `${relative} is not a regular file or directory.`, hint: FS_HINT });
    this.#complete = false;
  }

  async #directoriesIn(relative: string): Promise<string[]> {
    const entries = await this.list(relative);
    if (!entries) return [];
    const names: string[] = [];
    for (const entry of entries) {
      if (entry.kind === "directory") names.push(entry.name);
      else if (entry.kind === "symlink" || entry.kind === "other") this.#refuseEntry(`${relative}/${entry.name}`, entry.kind);
    }
    return names;
  }

  async #yamlFilesIn(relative: string): Promise<NamedSlot[]> {
    return (await this.#yamlFilesListed(relative)).slots;
  }

  async #yamlFilesListed(relative: string): Promise<{ slots: NamedSlot[]; listed: boolean }> {
    const entries = await this.list(relative);
    if (!entries) return { slots: [], listed: entries === null };
    const slots: NamedSlot[] = [];
    for (const entry of entries) {
      const file = `${relative}/${entry.name}`;
      if (entry.kind === "symlink" || entry.kind === "other") { this.#refuseEntry(file, entry.kind); continue; }
      if (entry.kind !== "file") continue;
      if (!entry.name.endsWith(".yaml")) {
        if (entry.name.endsWith(".yml")) this.#sink.add({ severity: "warning", category: "invalid", code: "layout.yml-extension", file, message: `${file} uses .yml; the layout names ${relative}/<name>.yaml.`, hint: "Rename the file with a .yaml extension, or it will be ignored." });
        continue;
      }
      slots.push({ name: entry.name.slice(0, -".yaml".length), file, slot: await this.read(file) });
    }
    return { slots, listed: true };
  }

  async #markdownIn(relative: string, fileName: string): Promise<NamedSlot[]> {
    const slots: NamedSlot[] = [];
    for (const name of await this.#directoriesIn(relative)) {
      const file = `${relative}/${name}/${fileName}`;
      const slot = await this.read(file);
      slots.push({ name, file, slot });
    }
    return slots;
  }

  async #skillsIn(relative: string): Promise<NamedSlot[]> {
    const skills: NamedSlot[] = [];
    for (const name of await this.#directoriesIn(relative)) {
      const file = `${relative}/${name}/SKILL.md`;
      const slot = await this.read(file);
      if (slot === "missing") {
        this.#sink.add({ severity: "warning", category: "invalid", code: "skill.missing-file", file: `${relative}/${name}`, message: `${relative}/${name} has no SKILL.md.`, hint: "Add SKILL.md, or remove the directory; skills follow the SKILL.md directory convention (SPEC §4)." });
        continue;
      }
      skills.push({ name, file, slot });
    }
    return skills;
  }

  async collect(): Promise<FactorySnapshot> {
    const factory = await this.read("factory.yaml");
    let factoryYaml: YamlResult | null = null;
    if (typeof factory === "object") factoryYaml = parseStrictYaml(factory.text, this.#limits);

    const workers: WorkerSlot[] = [];
    for (const worker of await this.#markdownIn("workers", "worker.md")) {
      workers.push({ ...worker, skills: await this.#skillsIn(`workers/${worker.name}/skills`) });
    }
    const sharedSkills = await this.#skillsIn("skills");
    const automations = await this.#markdownIn("automations", "automation.md");
    const runners = await this.#yamlFilesIn("runners");
    const webhooks = await this.#yamlFilesIn("webhooks");
    const scorers = await this.#markdownIn("scorers", "scorer.md");
    const benchmarks: SuiteSlot[] = [];
    for (const name of await this.#directoriesIn("benchmarks")) {
      const file = `benchmarks/${name}/suite.yaml`;
      const slot = await this.read(file);
      const { slots: tasks, listed: tasksListed } = await this.#yamlFilesListed(`benchmarks/${name}/tasks`);
      benchmarks.push({ name, file, slot, tasks, tasksListed });
    }

    const promptFiles = new Map<string, FileSlot | "unsafe">();
    if (factoryYaml?.ok) {
      for (const authored of promptFileReferences(factoryYaml.value, this.#limits)) {
        if (promptFiles.has(authored)) continue;
        const relative = safeRelativePath(authored);
        promptFiles.set(authored, relative === undefined ? "unsafe" : await this.read(relative));
      }
    }
    return { factory, factoryYaml, workers, sharedSkills, automations, runners, webhooks, scorers, benchmarks, promptFiles, complete: this.#complete, filesRead: this.#files, bytesRead: this.#bytes };
  }
}

/** Every `prompt: { file }` string in an inline blueprint, bounded by the stage and depth limits. */
export function promptFileReferences(factory: JsonValue, limits: OpenFactoryInspectionLimits): string[] {
  const found: string[] = [];
  let stages = 0;
  const visit = (scope: unknown, depth: number): void => {
    if (depth > limits.maxScopeDepth || typeof scope !== "object" || scope === null || Array.isArray(scope)) return;
    const children = (scope as Record<string, unknown>).stages;
    if (typeof children !== "object" || children === null || Array.isArray(children)) return;
    for (const stage of Object.values(children)) {
      if (++stages > limits.maxStages) return;
      if (typeof stage !== "object" || stage === null || Array.isArray(stage)) continue;
      const prompt = (stage as Record<string, unknown>).prompt;
      if (typeof prompt === "object" && prompt !== null && !Array.isArray(prompt) && typeof (prompt as Record<string, unknown>).file === "string") found.push((prompt as Record<string, string>).file);
      visit(stage, depth + 1);
    }
  };
  if (typeof factory === "object" && factory !== null && !Array.isArray(factory)) visit((factory as Record<string, unknown>).blueprint, 0);
  return found;
}
