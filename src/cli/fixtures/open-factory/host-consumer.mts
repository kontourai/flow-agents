// Compiled by src/cli/open-factory-inspection.test.mjs: a downstream host consumes the subpath's
// result types without reaching into package internals.
import {
  inspectOpenFactoryFiles,
  inspectOpenFactoryProject,
  OPEN_FACTORY_SPEC_PIN,
  type OpenFactoryDiagnostic,
  type OpenFactoryEffective,
  type OpenFactoryInspection,
  type OpenFactoryModelSelection,
} from "@kontourai/flow-agents/open-factory-inspection";

function describeSelection(selection: OpenFactoryEffective<OpenFactoryModelSelection>): string {
  if (!selection.resolved) return `unresolved: ${selection.reason}`;
  const value = selection.value;
  return value.kind === "model" ? `model ${value.model}` : `harness ${value.type ?? "runtime default"} / ${value.model ?? "default model"}`;
}

export async function summarize(root: string): Promise<string[]> {
  const result: OpenFactoryInspection = await inspectOpenFactoryProject(root, { limits: { maxFileBytes: 512 * 1024 } });
  // The literal type makes an approval check impossible to get wrong.
  const approval: "not-granted" = result.executionApproval;
  const blocking: OpenFactoryDiagnostic[] = result.diagnostics.filter((diagnostic) => diagnostic.severity === "error");
  const lines = [`${result.status} (${approval}) against ${OPEN_FACTORY_SPEC_PIN.revision}`, ...blocking.map((diagnostic) => `${diagnostic.code}: ${diagnostic.hint}`)];
  for (const worker of result.inventory?.workers ?? []) lines.push(`${worker.name}: ${describeSelection(worker.execution.selection)}`);
  for (const secret of result.inventory?.capabilities.secrets ?? []) lines.push(`secret ${secret.name} <- ${secret.requestedBy.join(", ")}`);
  const memory = await inspectOpenFactoryFiles({ "factory.yaml": new Uint8Array() });
  lines.push(memory.status);
  return lines;
}
