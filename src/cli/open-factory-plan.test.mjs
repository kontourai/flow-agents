// Open Factory 0.2.0 run planning through the exported package subpath (#1671). Plans are built
// from snapshots with the public inspector, checked against explicit host capabilities, and run
// with a recording host. The station-review fixture is Station's example Factory, copied verbatim
// from kontourai/station at 7568ff8a4ab7a2faa05a7dc6a82e608e1b4e6dc3 (factory.yaml and the
// foreman worker). The routed fixture adds child runs, evidence, a decision route-back, hooks,
// skills, a runner, secrets and a disconnected stage.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import test from "node:test";
import Ajv2020 from "ajv/dist/2020.js";
import { validateDefinitionWithDiagnostics } from "@kontourai/flow";
import {
  OPEN_FACTORY_HOST_CAPABILITIES_FORMAT,
  OPEN_FACTORY_PLAN_FORMAT,
  OPEN_FACTORY_PLAN_RESULT_FORMAT,
  OPEN_FACTORY_RUN_FORMAT,
  OpenFactoryRunRefusal,
  advanceOpenFactoryRun,
  applyOpenFactoryRunEvent,
  openFactoryFilesDigest,
  openFactoryPlanDigest,
  planOpenFactoryFiles,
  startOpenFactoryRun,
} from "@kontourai/flow-agents/open-factory-plan";

const repoRoot = path.resolve(import.meta.dirname, "../..");
const fixtures = path.join(import.meta.dirname, "fixtures/open-factory");

function readTree(root) {
  const files = {};
  const visit = (relative) => {
    for (const entry of fs.readdirSync(path.join(root, relative), { withFileTypes: true })) {
      const child = relative ? `${relative}/${entry.name}` : entry.name;
      if (entry.isDirectory()) visit(child);
      else files[child] = fs.readFileSync(path.join(root, child), "utf8");
    }
  };
  visit("");
  return files;
}

const station = readTree(path.join(fixtures, "plan/station-review"));
const routed = readTree(path.join(fixtures, "plan/routed"));
const publicFormat = readTree(path.join(fixtures, "public-format"));
const edit = (files, file, from, to) => {
  assert.ok(files[file].includes(from), `${file} contains ${JSON.stringify(from)}`);
  return { ...files, [file]: files[file].replace(from, to) };
};
const codes = (result) => result.diagnostics.map((diagnostic) => diagnostic.code);

const stationHost = () => ({
  format: OPEN_FACTORY_HOST_CAPABILITIES_FORMAT,
  host: { name: "recording-host", version: "1.0.0" },
  execution: { inline: true, childRun: false },
  humanPause: true,
  agents: [{ harness: null, models: ["auto"], reasoningLevels: [], auth: [] }],
  runners: [],
  repositories: [{ codeForge: "github", owner: "kontourai", name: "station" }],
  secrets: [],
  scopedSkills: false,
  network: { denyAll: true, allowHosts: false, denyHosts: false },
  hooks: [],
});
const stationBindings = { gates: { inspect: { maintainer_decision: { answers: ["approve", "revise", "cancel"] } } } };

const routedHost = () => ({
  format: OPEN_FACTORY_HOST_CAPABILITIES_FORMAT,
  host: { name: "recording-host", version: "1.0.0" },
  execution: { inline: true, childRun: true },
  humanPause: true,
  agents: [
    { harness: null, models: ["example-model-large"], reasoningLevels: [], auth: [] },
    { harness: "example-harness", models: ["example-model-code"], reasoningLevels: ["high"], auth: ["secret"] },
  ],
  runners: ["linux-small"],
  repositories: [{ codeForge: "github", owner: "example-org", name: "service" }, { codeForge: "github", owner: "example-org", name: "hooks" }],
  secrets: ["PACKAGE_TOKEN", "HARNESS_KEY"],
  scopedSkills: true,
  network: { denyAll: false, allowHosts: true, denyHosts: false },
  hooks: [{ format: "cursor", sources: ["repository", "absolute-path"], deferred: true, onAsk: ["deny", "fail_run"] }],
});
const focusedTests = { id: "focused-tests", kind: "trust.bundle", required: true, description: "Focused tests passed on the patch.", bundle_claim: { claimType: "test.focused", subjectType: "patch" } };
const routedBindings = () => ({
  gates: { review: { maintainer: { answers: ["approve", "revise"] } } },
  decisions: { review: { gate: "maintainer", routes: { approve: { order: 0, target: "end" }, revise: { order: 1, target: "implement" } } } },
  evidence: { implement: [focusedTests] },
});

/** Answers each host call from a script and records every call in order. */
class RecordingHost {
  constructor(script) {
    this.script = { runStage: [], verifyEvidence: [], requestHumanResponse: [], ...script };
    this.calls = [];
  }
  #next(kind, request) {
    this.calls.push({ kind, ...request });
    const queue = this.script[kind];
    assert.ok(queue.length > 0, `unscripted ${kind} call`);
    return queue.shift();
  }
  async runStage(request) { return this.#next("runStage", { stage: request.stage.name, attempt: request.attempt, worker: request.worker.name, execution: request.stage.execution, scopeWorker: request.scopeWorker }); }
  async verifyEvidence(request) { return this.#next("verifyEvidence", { stage: request.stage, attempt: request.attempt, check: request.expectation.id }); }
  async requestHumanResponse(request) { return this.#next("requestHumanResponse", { stage: request.stage, attempt: request.attempt, gate: request.pause.gate, answers: request.pause.answers }); }
}
const done = { status: "completed", output: "artifact://output" };
const pass = { status: "verified", verdict: "pass", verifier: "flow-trust-bundle", ref: "bundle://focused-tests" };

async function plan(files, options) {
  const result = await planOpenFactoryFiles(files, options);
  assert.equal(result.status, "planned", JSON.stringify(result.diagnostics, null, 2));
  return result;
}

// ----------------------------------------------------------------------------------------------
// Planning Station's example

test("Station's example plans as three inline stages and an unconditional maintainer pause, bound to its bytes", async () => {
  const result = await plan(station, { host: stationHost(), bindings: stationBindings, hostRevision: "7568ff8a4ab7a2faa05a7dc6a82e608e1b4e6dc3" });
  assert.equal(result.format, OPEN_FACTORY_PLAN_RESULT_FORMAT);
  assert.equal(result.inspection.status, "complete");
  const { plan: p } = result;
  assert.equal(p.format, OPEN_FACTORY_PLAN_FORMAT);
  assert.equal(p.approval, "not-granted");
  assert.ok(Object.isFrozen(p) && Object.isFrozen(p.stages[1].pauses[0]) && Object.isFrozen(p.workers[0].selection));
  assert.deepEqual(p.stages.map((stage) => [stage.name, stage.worker, stage.execution, stage.route]), [
    ["scope", "foreman", "inline", { kind: "always", target: "inspect" }],
    ["inspect", "foreman", "inline", { kind: "always", target: "report" }],
    ["report", "foreman", "inline", { kind: "always", target: "end" }],
  ]);
  assert.deepEqual(p.stages[1].pauses, [{
    gate: "maintainer_decision", order: 0,
    prompt: "Present the scope, findings and evidence with the review digest they were computed from. Ask a maintainer to approve the change, request a revision, or cancel the review.",
    outputs: "'approve', 'revise' with the requested changes, or 'cancel'.",
    answers: ["approve", "revise", "cancel"],
  }]);
  assert.deepEqual(p.stages.flatMap((stage) => stage.evidence), [], "no prose is turned into an evidence check");
  assert.deepEqual(p.workers[0].selection, { kind: "model", model: "auto", source: "workerDefaults" });
  assert.deepEqual(p.workers[0].networkPolicy, { mode: "deny-all", allowedHosts: [], deniedHosts: [], source: "factory" });
  assert.deepEqual(p.repositories, { prepared: [{ codeForge: "github", owner: "kontourai", name: "station" }], deferred: [] });
  assert.deepEqual(p.secrets, []);
  assert.equal(p.binding.hostRevision, "7568ff8a4ab7a2faa05a7dc6a82e608e1b4e6dc3");
  assert.equal(p.binding.specRevision, "b1eb020dfc8de1c475c6bfdc8d2a9b6274370785");

  // The files digest is sha256sum's output in C path order, hashed again, computed here independently.
  const sha = (value) => createHash("sha256").update(value).digest("hex");
  const lines = Object.keys(station).sort().map((file) => `${sha(Buffer.from(station[file]))}  ${file}\n`).join("");
  assert.equal(result.factoryDigest, `sha256:${sha(lines)}`);
  assert.equal(p.binding.factoryDigest, result.factoryDigest);
  assert.equal(result.planDigest, openFactoryPlanDigest(p));
});

test("planning is deterministic and any byte change rebinds the plan", async () => {
  const first = await plan(station, { host: stationHost(), bindings: stationBindings });
  const reordered = Object.fromEntries(Object.entries(station).reverse());
  const second = await plan(new Map(Object.entries(reordered).map(([file, text]) => [file, new TextEncoder().encode(text)])), { host: stationHost(), bindings: stationBindings });
  assert.deepEqual(second.plan, first.plan);
  assert.equal(second.planDigest, first.planDigest);
  const changed = await plan(edit(station, "workers/foreman/worker.md", "Work read-only.", "Work read-only!"), { host: stationHost(), bindings: stationBindings });
  assert.notEqual(changed.factoryDigest, first.factoryDigest);
  assert.notEqual(changed.planDigest, first.planDigest);
  // Files outside the layout are not inspected but still bind the snapshot.
  const extra = await plan({ ...station, "README.md": "notes" }, { host: stationHost(), bindings: stationBindings });
  assert.notEqual(extra.factoryDigest, first.factoryDigest);
  assert.equal(extra.plan.binding.files, 3);
  // Bytes are copied once: changing the caller's buffer mid-plan cannot split inspection from binding.
  const buffer = Buffer.from(station["workers/foreman/worker.md"]);
  const pending = planOpenFactoryFiles({ ...station, "workers/foreman/worker.md": buffer }, { host: stationHost(), bindings: stationBindings });
  buffer.fill(0x20);
  const copied = await pending;
  assert.equal(copied.factoryDigest, first.factoryDigest);
  assert.equal(copied.plan.workers[0].body.sha256, first.plan.workers[0].body.sha256);
  assert.equal(openFactoryFilesDigest(new Map([["b", new Uint8Array([1])], ["a", new Uint8Array([2])]])), openFactoryFilesDigest(new Map([["a", new Uint8Array([2])], ["b", new Uint8Array([1])]])));
});

test("Station's example is blocked with one specific diagnostic per requirement a minimal host cannot enforce", async () => {
  const host = { ...stationHost(), humanPause: false, agents: [], repositories: [], network: { denyAll: false, allowHosts: false, denyHosts: false } };
  const result = await planOpenFactoryFiles(station, { host });
  assert.equal(result.status, "blocked");
  assert.equal(result.plan, null);
  assert.equal(result.planDigest, null);
  assert.ok(result.factoryDigest.startsWith("sha256:"));
  assert.deepEqual(result.diagnostics.map((diagnostic) => [diagnostic.category, diagnostic.code, diagnostic.subject]), [
    ["capability", "capability.model", "worker:foreman"],
    ["capability", "capability.network", "worker:foreman"],
    ["capability", "capability.human-pause", "stage:inspect"],
    ["capability", "capability.repository", "factory"],
  ]);
  for (const diagnostic of result.diagnostics) assert.ok(diagnostic.message && diagnostic.hint, diagnostic.code);
});

test("Station's example runs through a recording host: the maintainer's answer is recorded as a response, never as evidence", async () => {
  const { plan: p } = await plan(station, { host: stationHost(), bindings: stationBindings });
  const host = new RecordingHost({
    runStage: [done, done, done],
    requestHumanResponse: [{ status: "pending" }, { status: "responded", answer: "approve", responder: "maintainer@example.com", note: null }],
  });
  let state = startOpenFactoryRun(p);
  state = await advanceOpenFactoryRun(p, state, host);
  assert.equal(state.status, "active");
  assert.deepEqual(state.waiting, { on: "pause", stage: "inspect", attempt: 1, since: 5 });
  state = await advanceOpenFactoryRun(p, state, host);
  assert.equal(state.status, "completed");
  assert.equal(state.waiting, null);
  assert.deepEqual(host.calls.map((call) => `${call.kind}:${call.stage}`), ["runStage:scope", "runStage:inspect", "requestHumanResponse:inspect", "requestHumanResponse:inspect", "runStage:report"]);
  assert.deepEqual(state.history.map((record) => record.type), ["stage-started", "stage-completed", "routed", "stage-started", "stage-completed", "human-responded", "routed", "stage-started", "stage-completed", "routed"]);
  assert.ok(!state.history.some((record) => record.type === "evidence-verified"));
  assert.equal(state.format, OPEN_FACTORY_RUN_FORMAT);
  assert.ok(Object.isFrozen(state) && Object.isFrozen(state.history));
});

// ----------------------------------------------------------------------------------------------
// The routed fixture: effective settings, capabilities and bindings

test("effective settings keep omitted versus cleared overrides, harness identity, runner, repositories, additive hooks and scoped skills", async () => {
  const { plan: p } = await plan(routed, { host: routedHost(), bindings: routedBindings() });
  const [builder, foreman] = p.workers;
  assert.deepEqual(p.workers.map((worker) => worker.name), ["builder", "foreman"]);
  assert.deepEqual(foreman.secrets, { names: [], source: "worker" }, "secrets: [] clears the default");
  assert.deepEqual(builder.secrets, { names: ["PACKAGE_TOKEN"], source: "workerDefaults" }, "an omitted list inherits");
  assert.deepEqual(builder.selection, {
    kind: "harness", harness: "example-harness", model: "example-model-code", reasoningLevel: "high", auth: { source: "secret", secretName: "HARNESS_KEY" },
    sources: { type: "worker", model: "worker", reasoningLevel: "worker", auth: "worker" },
  });
  assert.deepEqual(foreman.selection, { kind: "model", model: "example-model-large", source: "workerDefaults" });
  assert.deepEqual(builder.runner, { name: "linux-small", file: "runners/linux-small.yaml", source: "worker" });
  assert.deepEqual(builder.requiredRepos, { repositories: [{ codeForge: "github", owner: "example-org", name: "service" }], source: "worker" });
  assert.deepEqual(builder.networkPolicy, { mode: "hosts", allowedHosts: ["registry.npmjs.org"], deniedHosts: [], source: "factory" });
  assert.deepEqual(builder.hooks.map((hook) => [hook.origin, hook.path, hook.strict, hook.onAsk, hook.allowDeferred]), [
    ["worker", "/opt/hooks/builder", true, "fail_run", false],
    ["factory", "policies/hooks", false, "deny", true],
  ]);
  assert.deepEqual(foreman.hooks.map((hook) => hook.origin), ["factory"], "a worker cannot drop Factory hooks");
  assert.deepEqual(builder.skills.map((skill) => [skill.name, skill.scope, skill.shadows]), [
    ["release-notes", "worker", "skills/release-notes/SKILL.md"],
    ["incident-triage", "factory", null],
  ]);
  assert.deepEqual(p.repositories, {
    prepared: [{ codeForge: "github", owner: "example-org", name: "service" }],
    deferred: [{ codeForge: "github", owner: "example-org", name: "hooks" }],
  });
  assert.deepEqual(p.secrets, ["HARNESS_KEY", "PACKAGE_TOKEN"]);
  assert.deepEqual(p.unreachableStages, ["archive"]);
  assert.deepEqual(p.uninterpretedExtensions, ["factory:x-example"]);
  assert.deepEqual(p.stages.map((stage) => [stage.name, stage.worker, stage.execution]), [["implement", "builder", "child-run"], ["review", "foreman", "inline"]]);
  assert.deepEqual(p.stages[0].prompt, { source: "file", file: "stages/implement.md", sha256: createHash("sha256").update(routed["stages/implement.md"]).digest("hex"), bytes: Buffer.byteLength(routed["stages/implement.md"]) });
  assert.deepEqual(p.stages[0].evidence, [focusedTests]);
  assert.deepEqual(p.stages[1].route, {
    kind: "decision", gate: "maintainer",
    edges: [
      { order: 0, target: "end", when: "The maintainer approved.", answers: ["approve"] },
      { order: 1, target: "implement", when: "The maintainer asked for a revision.", answers: ["revise"] },
    ],
  });
  assert.deepEqual(p.bounds, { maxStageAttempts: 3, maxTransitions: 6 });
});

test("an omitted list inherits and must then be supplied, while a cleared harness field needs no capability", async () => {
  const inherited = edit(routed, "workers/foreman/worker.md", "secrets: []\n", "");
  const host = { ...routedHost(), secrets: ["HARNESS_KEY"] };
  const blocked = await planOpenFactoryFiles(inherited, { host, bindings: routedBindings() });
  assert.deepEqual(blocked.diagnostics.filter((diagnostic) => diagnostic.code === "capability.secret").map((diagnostic) => diagnostic.subject), ["worker:foreman", "worker:builder"]);
  const cleared = edit(routed, "workers/builder/worker.md", "reasoningLevel: high", "reasoningLevel: null");
  const { plan: p } = await plan(cleared, { host: { ...routedHost(), agents: routedHost().agents.map((agent) => ({ ...agent, reasoningLevels: [] })) }, bindings: routedBindings() });
  assert.equal(p.workers[0].selection.reasoningLevel, null);
  assert.equal(p.workers[0].selection.sources.reasoningLevel, "worker");
});

test("every requirement the host does not declare is refused with its own capability diagnostic", async () => {
  const base = routedHost();
  const cases = [
    [{ execution: { inline: true, childRun: false } }, "capability.execution", "stage:implement"],
    [{ execution: { inline: false, childRun: true } }, "capability.execution", "stage:review"],
    [{ humanPause: false }, "capability.human-pause", "stage:review"],
    [{ agents: [base.agents[0]] }, "capability.harness", "worker:builder"],
    [{ agents: [base.agents[0], { ...base.agents[1], models: ["example-model-code-2"] }] }, "capability.model", "worker:builder"],
    [{ agents: [base.agents[1]] }, "capability.model", "worker:foreman"],
    [{ agents: [base.agents[0], { ...base.agents[1], reasoningLevels: ["low"] }] }, "capability.reasoning-level", "worker:builder"],
    [{ agents: [base.agents[0], { ...base.agents[1], auth: ["environment"] }] }, "capability.harness-auth", "worker:builder"],
    [{ runners: [] }, "capability.runner", "worker:builder"],
    [{ repositories: [base.repositories[1]] }, "capability.repository", "worker:builder"],
    [{ repositories: [base.repositories[0]] }, "capability.repository", "worker:builder"],
    [{ secrets: ["PACKAGE_TOKEN"] }, "capability.secret", "worker:builder"],
    [{ scopedSkills: false }, "capability.skills", "worker:builder"],
    [{ network: { denyAll: true, allowHosts: false, denyHosts: true } }, "capability.network", "worker:builder"],
    [{ hooks: [{ ...base.hooks[0], format: "claude" }] }, "capability.hook-format", "worker:builder"],
    [{ hooks: [{ ...base.hooks[0], sources: ["repository"] }] }, "capability.hook-source", "worker:builder"],
    [{ hooks: [{ ...base.hooks[0], deferred: false }] }, "capability.hook-deferred", "worker:builder"],
    [{ hooks: [{ ...base.hooks[0], onAsk: ["deny"] }] }, "capability.hook-on-ask", "worker:builder"],
  ];
  for (const [change, code, subject] of cases) {
    const result = await planOpenFactoryFiles(routed, { host: { ...base, ...change }, bindings: routedBindings() });
    assert.equal(result.status, "blocked", code);
    assert.ok(result.diagnostics.every((diagnostic) => diagnostic.category === "capability"), `${code}: ${codes(result)}`);
    assert.ok(result.diagnostics.some((diagnostic) => diagnostic.code === code && diagnostic.subject === subject), `${code} for ${subject}: ${JSON.stringify(result.diagnostics)}`);
  }
  // strict: false never permits ignoring an unsupported hook format.
  const noHooks = await planOpenFactoryFiles(routed, { host: { ...base, hooks: [] }, bindings: routedBindings() });
  const factoryHook = noHooks.diagnostics.find((diagnostic) => diagnostic.code === "capability.hook-format" && diagnostic.message.includes("policies/hooks"));
  assert.match(factoryHook.message, /strict: false does not permit ignoring it/);
});

test("prose branches, gate conditions and entry choices are refused unless explicitly bound, and stray bindings are refused", async () => {
  const bindings = routedBindings();
  const check = async (files, options, expected) => {
    const result = await planOpenFactoryFiles(files, { host: routedHost(), ...options });
    assert.equal(result.status, "blocked", expected.join());
    assert.deepEqual(codes(result), expected);
    return result;
  };
  const unbound = await check(routed, { bindings: { evidence: bindings.evidence } }, ["unbound.decision"]);
  assert.match(unbound.diagnostics[0].message, /The maintainer approved/);
  await check(routed, { bindings: { ...bindings, gates: {} } }, ["unbound.decision-answers"]);
  await check(routed, { bindings: { ...bindings, gates: { review: { maintainer: { answers: ["approve"] } } }, decisions: { review: { gate: "maintainer", routes: { approve: { order: 0, target: "end" } } } } } }, ["unbound.decision-edge"]);
  await check(routed, { bindings: { ...bindings, decisions: { review: { gate: "maintainer", routes: { approve: { order: 0, target: "end" }, revise: { order: 1, target: "end" } } } } } }, ["unbound.decision-edge"]);
  await check(routed, { bindings: { ...bindings, decisions: { review: { gate: "maintainer", routes: { approve: { order: 0, target: "end" } } } } } }, ["unbound.decision-answers"]);
  await check(routed, { bindings: { ...bindings, decisions: { ...bindings.decisions, implement: { gate: "maintainer", routes: {} } } } }, ["unbound.decision-unused"]);
  await check(routed, { bindings: { ...bindings, gates: { ...bindings.gates, review: { ...bindings.gates.review, other: { answers: ["x"] } } } } }, ["unbound.gate-binding"]);
  await check(routed, { bindings: { ...bindings, evidence: { ...bindings.evidence, archive: [focusedTests] } } }, ["unbound.evidence-stage"]);
  await check(routed, { bindings: { ...bindings, gates: { ...bindings.gates, missing: { g: { answers: ["x"] } } } } }, ["unbound.gates-stage"]);
  await check(routed, { bindings: { ...bindings, evidence: { implement: [focusedTests, focusedTests] } } }, ["unbound.evidence-duplicate"]);
  await check(routed, { bindings: { ...bindings, evidence: { implement: [{ ...focusedTests, required: false }] } } }, ["unsupported.optional-evidence"]);
  const conditionalGate = edit(routed, "factory.yaml", "          prompt: Approve the patch", "          when: The patch is large.\n          prompt: Approve the patch");
  await check(conditionalGate, { bindings }, ["unsupported.conditional-gate", "unbound.decision-gate"]);
  const conditionalEntry = edit(routed, "factory.yaml", "  start:\n    to: implement", "  start:\n    to:\n      - stage: implement\n        when: There is an issue.");
  await check(conditionalEntry, { bindings }, ["unbound.conditional-entry"]);
});

test("an empty allowlist cannot turn into a permissive denylist when both lists are present", async () => {
  const hosts = "  allowedHosts:\n    - registry.npmjs.org\n";
  const deny = "  deniedHosts: [example.org]\n";
  const host = { ...routedHost(), network: { denyAll: true, allowHosts: true, denyHosts: true } };
  const options = { host, bindings: routedBindings() };
  await plan(edit(routed, "factory.yaml", hosts, deny), options);
  const both = edit(routed, "factory.yaml", hosts, "  allowedHosts: []\n" + deny);
  const result = await planOpenFactoryFiles(both, options);
  assert.equal(result.status, "blocked");
  assert.ok(codes(result).includes("unbound.network-policy"));
});

test("content outside the subset is refused: nested scopes, MCP servers, automations, scorers, mixed harnesses, computer use, shared components", async () => {
  const full = await planOpenFactoryFiles(publicFormat, { host: routedHost() });
  assert.equal(full.inspection.status, "complete");
  for (const code of ["unsupported.automations", "unsupported.webhooks", "unsupported.scorers", "unsupported.benchmarks", "unsupported.integrations", "unsupported.factory-secrets", "unsupported.nested-scope", "unsupported.mcp-servers", "unbound.decision"]) {
    assert.ok(codes(full).includes(code), `${code} in ${codes(full)}`);
  }
  const mcp = edit(routed, "factory.yaml", "  secrets:\n    - PACKAGE_TOKEN\n", "  secrets:\n    - PACKAGE_TOKEN\n  mcpServers:\n    docs:\n      url: https://mcp.example.com/docs\n");
  assert.deepEqual(codes(await planOpenFactoryFiles(mcp, { host: routedHost(), bindings: routedBindings() })), ["unsupported.mcp-servers", "unsupported.mcp-servers"]);
  const mixed = edit(edit(routed, "factory.yaml", "  model: example-model-large\n", "  harness:\n    type: other-harness\n    model: other-model\n    reasoningLevel: high\n"), "workers/builder/worker.md", "  reasoningLevel: high\n", "");
  assert.ok(codes(await planOpenFactoryFiles(mixed, { host: routedHost(), bindings: routedBindings() })).includes("unsupported.mixed-harness"));
  const ambiguous = edit(routed, "factory.yaml", "  allowedHosts:\n    - registry.npmjs.org\n", "  allowedHosts: []\n");
  assert.deepEqual(codes(await planOpenFactoryFiles(ambiguous, { host: routedHost(), bindings: routedBindings() })), ["unbound.network-policy", "unbound.network-policy"]);
  const computerUse = edit(routed, "runners/linux-small.yaml", "description: Default sandbox.\n", "description: Default sandbox.\ncapabilities:\n  computerUse: true\n");
  assert.ok(codes(await planOpenFactoryFiles(computerUse, { host: routedHost(), bindings: routedBindings() })).includes("unsupported.computer-use"));
  const noBlueprint = { "factory.yaml": station["factory.yaml"].slice(0, station["factory.yaml"].indexOf("blueprint:")), "workers/foreman/worker.md": station["workers/foreman/worker.md"] };
  assert.deepEqual(codes(await planOpenFactoryFiles(noBlueprint, { host: stationHost() })), ["unsupported.no-blueprint"]);

  const shared = edit(routed, "workers/builder/worker.md", "workerRole: implement\n", "workerRole: implement\nextends: warp/core/task-worker@1.0.0\n");
  const unresolved = await planOpenFactoryFiles(shared, { host: routedHost(), bindings: routedBindings() });
  assert.equal(unresolved.status, "blocked");
  assert.equal(unresolved.factoryDigest, null);
  assert.equal(unresolved.inspection.status, "incomplete");
  assert.ok(unresolved.diagnostics.length > 0 && unresolved.diagnostics.every((diagnostic) => diagnostic.category === "inspection" && diagnostic.code.startsWith("inspection.")));
  const invalid = await planOpenFactoryFiles(edit(station, "factory.yaml", 'schemaVersion: "0.2.0"', 'schemaVersion: "0.2.0"\nunknownKey: 1'), { host: stationHost() });
  assert.equal(invalid.inspection.status, "invalid");
  assert.ok(codes(invalid).includes("inspection.schema.additionalProperties"), codes(invalid).join());
});

test("malformed options are caller errors; project content never throws", async () => {
  const rejects = (options, pattern) => assert.rejects(planOpenFactoryFiles(station, options), pattern);
  await rejects({ host: { ...stationHost(), extra: true } }, /unknown key "extra"/);
  await rejects({ host: { ...stationHost(), format: "v0" } }, /host.format/);
  await rejects({ host: { ...stationHost(), secrets: ["A", "A"] } }, /duplicate/);
  await rejects({ host: { ...stationHost(), agents: [stationHost().agents[0], stationHost().agents[0]] } }, /harness entries must be unique/);
  await rejects({ host: stationHost(), bindings: { evidence: { scope: [{ ...focusedTests, kind: "command" }] } } }, /trust.bundle/);
  await rejects({ host: stationHost(), bindings: { gates: { inspect: { maintainer_decision: { answers: [] } } } } }, /must not be empty/);
  await rejects({ host: stationHost(), bindings: { unknown: {} } }, /unknown key/);
  await rejects({ host: stationHost(), maxStageAttempts: 0 }, /maxStageAttempts/);
  await rejects({ host: stationHost(), flowDefinitionId: "Station Review" }, /flowDefinitionId/);
  await rejects({ host: stationHost(), extra: 1 }, /unknown key/);
  const hostile = await planOpenFactoryFiles({ "factory.yaml": "a: &x 1\nb: *x\n", "../escape": "x" }, { host: stationHost() });
  assert.equal(hostile.status, "blocked");
});

// ----------------------------------------------------------------------------------------------
// Runs: waits, route-back, failed attempts, evidence and cancellation

test("a decision routes back for a new attempt; waits are kept and resumed; evidence is verified before the pause opens", async () => {
  const { plan: p } = await plan(routed, { host: routedHost(), bindings: routedBindings() });
  const host = new RecordingHost({
    runStage: [done, done, { status: "pending" }, done, done],
    verifyEvidence: [pass, pass],
    requestHumanResponse: [{ status: "responded", answer: "revise", responder: "maintainer" }, { status: "responded", answer: "approve", responder: "maintainer" }],
  });
  let state = await advanceOpenFactoryRun(p, startOpenFactoryRun(p), host);
  assert.equal(state.status, "active");
  assert.deepEqual(state.cursor, { stage: "implement", attempt: 2, phase: "work", index: 0 });
  assert.equal(state.waiting.on, "work");
  state = await advanceOpenFactoryRun(p, state, host);
  assert.equal(state.status, "completed");
  assert.deepEqual(host.calls.map((call) => `${call.kind}:${call.stage}#${call.attempt}`), [
    "runStage:implement#1", "verifyEvidence:implement#1", "runStage:review#1", "requestHumanResponse:review#1",
    "runStage:implement#2", "runStage:implement#2", "verifyEvidence:implement#2", "runStage:review#2", "requestHumanResponse:review#2",
  ]);
  assert.deepEqual(host.calls[0], { kind: "runStage", stage: "implement", attempt: 1, worker: "builder", execution: "child-run", scopeWorker: "foreman" });
  assert.deepEqual(state.history.filter((record) => record.type === "routed").map((record) => [record.from, record.attempt, record.to, record.via]), [
    ["implement", 1, "review", { kind: "always" }],
    ["review", 1, "implement", { kind: "decision", gate: "maintainer", answer: "revise", order: 1 }],
    ["implement", 2, "review", { kind: "always" }],
    ["review", 2, "end", { kind: "decision", gate: "maintainer", answer: "approve", order: 0 }],
  ]);
  assert.deepEqual(state.attempts, { implement: 2, review: 2 });
});

test("resuming a mismatched plan or malformed cursor never calls the host", async () => {
  const options = { host: routedHost(), bindings: routedBindings() };
  const { plan: p } = await plan(routed, options);
  const { plan: other } = await plan(routed, { ...options, hostRevision: "different" });
  const initial = startOpenFactoryRun(p);
  for (const [target, state, code] of [
    [other, initial, "run.plan-mismatch"],
    [p, { ...initial, format: "unknown" }, "run.state-format"],
    [p, { ...initial, cursor: { ...initial.cursor, phase: "pause" } }, "run.state-format"],
    [p, { ...initial, cursor: { ...initial.cursor, attempt: 42 } }, "run.state-format"],
  ]) {
    const host = new RecordingHost({ runStage: [done] });
    await assert.rejects(advanceOpenFactoryRun(target, state, host),
      (error) => error instanceof OpenFactoryRunRefusal && error.code === code && error.state === state);
    assert.deepEqual(host.calls, []);
  }
});

for (const [step, unexpected] of [
  ["runStage", { status: "unknown", reason: "unknown" }],
  ["verifyEvidence", { ...pass, status: "rejected" }],
  ["requestHumanResponse", { status: "invalid", answer: "approve", responder: "maintainer" }],
]) {
  test(`the host must explicitly report a supported status for ${step}`, async () => {
    const { plan: p } = await plan(routed, { host: routedHost(), bindings: routedBindings() });
    const host = new RecordingHost({ runStage: [done, done], verifyEvidence: [pass], [step]: [unexpected] });
    await assert.rejects(advanceOpenFactoryRun(p, startOpenFactoryRun(p), host),
      (error) => error instanceof OpenFactoryRunRefusal && error.code === "run.event-invalid");
    assert.equal(host.calls.at(-1).kind, step);
  });
}

test("a human response cannot satisfy evidence, a failing check fails the attempt, and refusals leave the state unchanged", async () => {
  const { plan: p } = await plan(routed, { host: routedHost(), bindings: routedBindings() });
  let state = startOpenFactoryRun(p);
  state = applyOpenFactoryRunEvent(p, state, { type: "stage-completed", stage: "implement", attempt: 1 }).state;
  assert.deepEqual(state.cursor, { stage: "implement", attempt: 1, phase: "evidence", index: 0 });
  const fabricated = applyOpenFactoryRunEvent(p, state, { type: "human-responded", stage: "implement", attempt: 1, gate: "focused-tests", answer: "pass", responder: "maintainer" });
  assert.equal(fabricated.accepted, false);
  assert.equal(fabricated.code, "run.phase-mismatch");
  assert.match(fabricated.message, /evidence check focused-tests is due/);
  assert.equal(fabricated.state, state);
  assert.equal(applyOpenFactoryRunEvent(p, state, { type: "evidence-verified", stage: "implement", attempt: 1, check: "other", verdict: "pass", verifier: "v", ref: "r" }).code, "run.evidence-check");
  assert.equal(applyOpenFactoryRunEvent(p, state, { type: "evidence-verified", stage: "implement", attempt: 1, check: "focused-tests", verdict: "pass", verifier: "", ref: "r" }).code, "run.event-invalid");
  assert.equal(applyOpenFactoryRunEvent(p, state, { type: "stage-completed", stage: "implement", attempt: 1 }).code, "run.phase-mismatch");

  const host = new RecordingHost({ verifyEvidence: [{ status: "verified", verdict: "fail", verifier: "flow-trust-bundle", ref: "bundle://red" }] });
  const failed = await advanceOpenFactoryRun(p, state, host);
  assert.equal(failed.status, "failed");
  assert.equal(failed.cursor, null);
  assert.deepEqual(failed.history.at(-1), { type: "evidence-verified", stage: "implement", attempt: 1, check: "focused-tests", verdict: "fail", verifier: "flow-trust-bundle", ref: "bundle://red" });
  assert.ok(!host.calls.some((call) => call.kind === "requestHumanResponse"), "no pause opens after failed evidence");
  assert.equal(applyOpenFactoryRunEvent(p, failed, { type: "cancel", by: "operator", reason: "late" }).code, "run.terminal");

  // At the pause, only a bound answer from an identified responder is accepted.
  let paused = applyOpenFactoryRunEvent(p, state, { type: "evidence-verified", stage: "implement", attempt: 1, check: "focused-tests", verdict: "pass", verifier: "v", ref: "r" }).state;
  paused = applyOpenFactoryRunEvent(p, paused, { type: "stage-completed", stage: "review", attempt: 1 }).state;
  assert.equal(applyOpenFactoryRunEvent(p, paused, { type: "human-responded", stage: "review", attempt: 1, gate: "maintainer", answer: "lgtm", responder: "m" }).code, "run.answer-unbound");
  assert.equal(applyOpenFactoryRunEvent(p, paused, { type: "human-responded", stage: "review", attempt: 1, gate: "maintainer", answer: "approve", responder: "   " }).code, "run.event-invalid");
  assert.equal(applyOpenFactoryRunEvent(p, paused, { type: "evidence-verified", stage: "review", attempt: 1, check: "focused-tests", verdict: "pass", verifier: "v", ref: "r" }).code, "run.phase-mismatch");
  await assert.rejects(advanceOpenFactoryRun(p, paused, new RecordingHost({ requestHumanResponse: [{ status: "responded", answer: "ship it", responder: "m" }] })), (error) => error instanceof OpenFactoryRunRefusal && error.code === "run.answer-unbound" && error.state === paused);
});

test("failed attempts, stale events, cancellation and the attempt budget are preserved in the history", async () => {
  const { plan: p } = await plan(routed, { host: routedHost(), bindings: routedBindings(), maxStageAttempts: 2 });
  const revise = { status: "responded", answer: "revise", responder: "maintainer" };
  const blocked = await advanceOpenFactoryRun(p, startOpenFactoryRun(p), new RecordingHost({ runStage: [done, done, done, done], verifyEvidence: [pass, pass], requestHumanResponse: [revise, revise] }));
  assert.equal(blocked.status, "blocked");
  assert.deepEqual(blocked.history.at(-1), { type: "budget-exceeded", stage: "implement", attempts: 2 });

  const first = await advanceOpenFactoryRun(p, startOpenFactoryRun(p), new RecordingHost({ runStage: [done, done, { status: "failed", reason: "tests did not compile" }], verifyEvidence: [pass], requestHumanResponse: [revise] }));
  assert.equal(first.status, "failed");
  assert.deepEqual(first.history.filter((record) => record.stage === "implement" && record.type.startsWith("stage-")).map((record) => [record.type, record.attempt]), [
    ["stage-started", 1], ["stage-completed", 1], ["stage-started", 2], ["stage-failed", 2],
  ]);

  let state = await advanceOpenFactoryRun(p, startOpenFactoryRun(p), new RecordingHost({ runStage: [done, done, { status: "pending" }], verifyEvidence: [pass], requestHumanResponse: [revise] }));
  assert.equal(applyOpenFactoryRunEvent(p, state, { type: "stage-completed", stage: "implement", attempt: 1 }).code, "run.stale-event");
  const canceled = await advanceOpenFactoryRun(p, applyOpenFactoryRunEvent(p, state, { type: "stage-completed", stage: "implement", attempt: 2 }).state, new RecordingHost({ verifyEvidence: [pass], runStage: [done], requestHumanResponse: [{ status: "canceled", by: "maintainer", reason: "superseded" }] }));
  assert.equal(canceled.status, "canceled");
  assert.deepEqual(canceled.history.at(-1), { type: "canceled", stage: "review", attempt: 2, by: "maintainer", reason: "superseded" });
  state = applyOpenFactoryRunEvent(p, state, { type: "cancel", by: "operator", reason: "stop" }).state;
  assert.equal(state.status, "canceled");

  const { plan: other } = await plan(station, { host: stationHost(), bindings: stationBindings });
  assert.equal(applyOpenFactoryRunEvent(other, startOpenFactoryRun(p), { type: "cancel", by: "x", reason: "y" }).code, "run.plan-mismatch");
});

// ----------------------------------------------------------------------------------------------
// Flow export

test("a Flow definition is exported only when the plan maps onto it without loss, and Flow accepts it", async () => {
  const linear = {
    "factory.yaml": routed["factory.yaml"].slice(0, routed["factory.yaml"].indexOf("blueprint:")) + [
      "blueprint:", "  worker: foreman", "  start:", "    to: implement", "  stages:",
      "    implement:", "      worker: builder", "      prompt:", "        file: stages/implement.md", "      to: review",
      "    review:", "      worker: foreman", "      prompt: Review the patch.", "      to: end", "",
    ].join("\n"),
    ...Object.fromEntries(Object.entries(routed).filter(([file]) => file !== "factory.yaml")),
  };
  const options = { host: routedHost(), bindings: { evidence: { implement: [focusedTests] } }, hostRevision: "first", flowDefinitionId: "routed-delivery" };
  const planning = plan(linear, options);
  options.hostRevision = "second";
  options.flowDefinitionId = "Invalid after start";
  const result = await planning;
  assert.equal(result.plan.binding.hostRevision, "first");
  const definition = result.plan.flowDefinition;
  assert.deepEqual(result.plan.flowExport, { exported: true });
  assert.deepEqual(definition, {
    id: "routed-delivery",
    version: result.plan.binding.configurationDigest,
    steps: [{ id: "implement", next: "review" }, { id: "review", next: null }],
    gates: { "implement-evidence": { step: "implement", expects: [focusedTests] } },
  });
  const verdict = validateDefinitionWithDiagnostics(structuredClone(definition));
  assert.equal(verdict.valid, true, JSON.stringify(verdict.diagnostics));
  const schema = JSON.parse(fs.readFileSync(path.join(repoRoot, "node_modules/@kontourai/flow/schemas/flow-definition.schema.json"), "utf8"));
  const validate = new Ajv2020({ strict: false }).compile(schema);
  assert.equal(validate(structuredClone(definition)), true, JSON.stringify(validate.errors));

  const notRequested = await plan(linear, { host: routedHost(), bindings: { evidence: { implement: [focusedTests] } } });
  assert.deepEqual(notRequested.plan.flowExport, { exported: false, reasons: ["No Flow definition id was requested."] });
  assert.equal(notRequested.plan.flowDefinition, null);
  const lossy = await plan(routed, { host: routedHost(), bindings: routedBindings(), flowDefinitionId: "routed-delivery" });
  assert.equal(lossy.plan.flowDefinition, null);
  assert.deepEqual(lossy.plan.flowExport.reasons, [
    "Disconnected stages (archive) have no Flow step order.",
    "Human pauses have no Flow definition form; a Flow gate would treat a response as evidence.",
    "Decision routes have no Flow definition form.",
  ]);
  const stationExport = await plan(station, { host: stationHost(), bindings: stationBindings, flowDefinitionId: "station-review" });
  assert.ok(stationExport.plan.flowExport.reasons.includes("A Flow definition needs at least one gate, and no evidence is bound."));
});

// ----------------------------------------------------------------------------------------------
// Package surface

test("the plan subpath loads no process, network or worker modules and no package but yaml", () => {
  const probe = `
import { registerHooks } from "node:module";
import fs from "node:fs";
const loaded = [];
registerHooks({ resolve(specifier, context, next) { const result = next(specifier, context); loaded.push(result.url); return result; } });
const mod = await import(process.argv[1]);
const files = JSON.parse(fs.readFileSync(0, "utf8"));
const result = await mod.planOpenFactoryFiles(files.files, { host: files.host, bindings: files.bindings });
const state = await mod.advanceOpenFactoryRun(result.plan, mod.startOpenFactoryRun(result.plan), {
  runStage: async () => ({ status: "completed" }), verifyEvidence: async () => ({ status: "pending" }), requestHumanResponse: async () => ({ status: "responded", answer: "approve", responder: "m" }),
});
process.stdout.write(JSON.stringify({ loaded, status: state.status }));
`;
  const run = spawnSync(process.execPath, ["--input-type=module", "-e", probe, "@kontourai/flow-agents/open-factory-plan"], { cwd: repoRoot, encoding: "utf8", input: JSON.stringify({ files: station, host: stationHost(), bindings: stationBindings }) });
  assert.equal(run.status, 0, run.stderr);
  const { loaded: urls, status } = JSON.parse(run.stdout);
  assert.equal(status, "completed");
  const loaded = [...new Set(urls)];
  for (const name of ["child_process", "cluster", "dgram", "dns", "http", "http2", "https", "inspector", "net", "tls", "vm", "worker_threads"]) assert.ok(!loaded.includes(`node:${name}`), `loads node:${name}`);
  const packages = loaded.filter((url) => url.includes("/node_modules/")).map((url) => url.split("/node_modules/").pop().split("/")[0]);
  assert.deepEqual([...new Set(packages)], ["yaml"], "Flow types are compile-time only");
  const repoUrl = pathToFileURL(`${repoRoot}/`).href;
  const own = loaded.filter((url) => url.startsWith(repoUrl) && !url.includes("/node_modules/")).map((url) => url.slice(repoUrl.length));
  assert.ok(own.every((file) => file.startsWith("build/src/open-factory/") || file === "build/src/lib/package-version.js"), own.join(", "));
});

test("the plan subpath's exported types compile for a downstream host", () => {
  const run = spawnSync(process.execPath, [path.join(repoRoot, "node_modules/typescript/bin/tsc"), "--ignoreConfig", "--noEmit", "--strict", "--skipLibCheck", "--module", "NodeNext", "--moduleResolution", "NodeNext", "--target", "ES2022", path.join(fixtures, "plan-host-consumer.mts")], { cwd: repoRoot, encoding: "utf8" });
  assert.equal(run.status, 0, `${run.stdout}\n${run.stderr}`);
});
