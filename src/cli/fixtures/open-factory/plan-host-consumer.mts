// Compiled by src/cli/open-factory-plan.test.mjs: a downstream host plans a Factory snapshot and
// drives the run through the subpath's public types alone.
import {
  advanceOpenFactoryRun,
  OPEN_FACTORY_HOST_CAPABILITIES_FORMAT,
  planOpenFactoryFiles,
  startOpenFactoryRun,
  type OpenFactoryHostCapabilities,
  type OpenFactoryPlanDiagnostic,
  type OpenFactoryRunHost,
  type OpenFactoryRunState,
} from "@kontourai/flow-agents/open-factory-plan";

const capabilities: OpenFactoryHostCapabilities = {
  format: OPEN_FACTORY_HOST_CAPABILITIES_FORMAT,
  host: { name: "example-host", version: "0.1.0" },
  execution: { inline: true, childRun: false },
  humanPause: true,
  agents: [{ harness: null, models: ["auto"], reasoningLevels: [], auth: [] }],
  runners: [],
  repositories: [],
  secrets: [],
  scopedSkills: false,
  network: { denyAll: true, allowHosts: false, denyHosts: false },
  hooks: [],
};

const host: OpenFactoryRunHost = {
  async runStage({ stage }) { return stage.execution === "inline" ? { status: "completed", output: null } : { status: "failed", reason: "child runs are not wired" }; },
  async verifyEvidence() { return { status: "pending" }; },
  async requestHumanResponse({ pause }) { return pause.answers ? { status: "pending" } : { status: "canceled", by: "host", reason: "no vocabulary" }; },
};

export async function planAndRun(files: Record<string, Uint8Array>): Promise<OpenFactoryRunState | OpenFactoryPlanDiagnostic[]> {
  const result = await planOpenFactoryFiles(files, { host: capabilities, hostRevision: "0123456789abcdef0123456789abcdef01234567" });
  if (result.status === "blocked" || !result.plan) return [...result.diagnostics];
  // The literal type makes an approval check impossible to get wrong.
  const approval: "not-granted" = result.plan.approval;
  void approval;
  return advanceOpenFactoryRun(result.plan, startOpenFactoryRun(result.plan), host);
}
