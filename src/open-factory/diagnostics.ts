import type { OpenFactoryDiagnostic, OpenFactoryDiagnosticCategory, OpenFactoryInspectionStatus } from "./types.js";

/** Collects diagnostics up to a cap; beyond it, diagnostics still count toward status and totals. */
export class DiagnosticSink {
  readonly #max: number;
  readonly kept: OpenFactoryDiagnostic[] = [];
  dropped = 0;
  errors = 0;
  warnings = 0;
  readonly byCategory: Record<OpenFactoryDiagnosticCategory, number> = { invalid: 0, unsupported: 0, unresolved: 0, refused: 0 };
  readonly errorCategories = new Set<OpenFactoryDiagnosticCategory>();
  readonly #seen = new Set<string>();

  constructor(max: number) {
    this.#max = max;
  }

  add(diagnostic: OpenFactoryDiagnostic): void {
    // The same rule failing at the same place twice adds nothing for a reader.
    const key = `${diagnostic.code}\u0000${diagnostic.file ?? ""}\u0000${diagnostic.pointer ?? ""}\u0000${diagnostic.message}`;
    if (this.#seen.has(key)) return;
    this.#seen.add(key);
    if (diagnostic.severity === "error") {
      this.errors++;
      this.errorCategories.add(diagnostic.category);
    } else this.warnings++;
    this.byCategory[diagnostic.category]++;
    if (this.kept.length < this.#max) this.kept.push(Object.freeze({ ...diagnostic }));
    else this.dropped++;
  }

  status(versionSupported: boolean): OpenFactoryInspectionStatus {
    if (!versionSupported) return "unsupported";
    if (this.errorCategories.has("invalid")) return "invalid";
    if (this.errorCategories.size > 0) return "incomplete";
    return "complete";
  }
}
