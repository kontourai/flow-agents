// Open Factory 0.2.0 offline inspection through the exported package subpath (#1670): a
// self-contained public-format project, then malformed, unsupported, cyclic, unresolved and
// hostile inputs. Schema verdicts are cross-checked against Ajv's 2020-12 implementation over the
// same pinned upstream schema files, so the hand-sized evaluator cannot quietly drift from them.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import test from "node:test";
import Ajv2020 from "ajv/dist/2020.js";
import { parse as parseYaml } from "yaml";
import {
  DEFAULT_OPEN_FACTORY_INSPECTION_LIMITS,
  OPEN_FACTORY_INSPECTION_FORMAT,
  OPEN_FACTORY_INSPECTION_LIMIT_CEILINGS,
  OPEN_FACTORY_SPEC_PIN,
  OPEN_FACTORY_SPEC_VERSION,
  OpenFactorySchemaLoadError,
  inspectOpenFactoryFiles,
  inspectOpenFactoryProject,
} from "@kontourai/flow-agents/open-factory-inspection";
import { assertSupportedSchema, loadPinnedOpenFactorySchemas } from "../../build/src/open-factory/schema-evaluator.js";
import { makeFixtureDir } from "./fixture-temp-dir.mjs";

const repoRoot = path.resolve(import.meta.dirname, "../..");
const fixtureRoot = path.join(import.meta.dirname, "fixtures/open-factory/public-format");
const schemaDir = path.join(repoRoot, OPEN_FACTORY_SPEC_PIN.schemaDirectory);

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

const baseFiles = readTree(fixtureRoot);
const withFiles = (changes) => {
  const files = { ...baseFiles };
  for (const [key, value] of Object.entries(changes)) {
    if (value === null) delete files[key];
    else files[key] = value;
  }
  return files;
};
const replaceIn = (file, from, to) => {
  assert.ok(baseFiles[file].includes(from), `${file} contains ${JSON.stringify(from)}`);
  return baseFiles[file].replace(from, to);
};
const codes = (result) => result.diagnostics.map((diagnostic) => diagnostic.code);
const find = (result, code) => result.diagnostics.find((diagnostic) => diagnostic.code === code);
const writeTree = (root, files) => {
  for (const [relative, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, relative)), { recursive: true });
    fs.writeFileSync(path.join(root, relative), content);
  }
};

// ----------------------------------------------------------------------------------------------
// The public-format project

test("a public-format Factory inspects completely through the exported package, without approving execution", async () => {
  const result = await inspectOpenFactoryProject(fixtureRoot);
  assert.equal(result.format, OPEN_FACTORY_INSPECTION_FORMAT);
  assert.deepEqual(result.diagnostics, []);
  assert.equal(result.status, "complete");
  assert.equal(result.executionApproval, "not-granted");
  assert.equal(result.spec.declaredVersion, "0.2.0");
  assert.equal(result.spec.pin.revision, "b1eb020dfc8de1c475c6bfdc8d2a9b6274370785");
  assert.equal(result.summary.filesRead, Object.keys(baseFiles).length);
  assert.ok(Object.isFrozen(result) && Object.isFrozen(result.diagnostics));

  const inventory = result.inventory;
  assert.equal(inventory.factory.name, "Example Delivery Factory");
  assert.deepEqual(inventory.factory.extensions, ["x-example"]);
  assert.deepEqual(inventory.workers.map((worker) => [worker.name, worker.role.resolved && worker.role.value]), [["builder", "implement"], ["foreman", "foreman"], ["reviewer", "review"]]);
});

test("effective model and harness choices follow workerDefaults -> worker -> automation, including clears", async () => {
  const { inventory } = await inspectOpenFactoryProject(fixtureRoot);
  const worker = (name) => inventory.workers.find((item) => item.name === name);

  assert.deepEqual(worker("foreman").execution.selection, { resolved: true, source: "workerDefaults", value: { kind: "model", model: "example-model-large", source: "workerDefaults" } });
  assert.deepEqual(worker("reviewer").execution.selection.value, { kind: "model", model: "example-model-review", source: "worker" });
  const builder = worker("builder").execution;
  assert.deepEqual(builder.selection.value, {
    kind: "harness", type: "example-harness", model: "example-model-code", reasoningLevel: "high", auth: { source: "secret", secretName: "HARNESS_KEY" },
    sources: { type: "worker", model: "worker", reasoningLevel: "worker", auth: "worker" }, mixesHarnessTypes: false,
  });
  assert.deepEqual(builder.runner, { resolved: true, value: "linux-large", source: "worker" });
  assert.deepEqual(worker("reviewer").execution.runner, { resolved: true, value: "linux-small", source: "workerDefaults" });
  // An explicit empty list clears the inherited secrets; hooks: [] clears workerDefaults hooks but Factory hooks still apply.
  assert.deepEqual(worker("reviewer").execution.secrets, { resolved: true, value: [], source: "worker" });
  assert.deepEqual(worker("reviewer").execution.hooks.map((hook) => hook.origin), ["factory"]);
  assert.deepEqual(builder.networkPolicy.value.mode, "deny-all");
  assert.deepEqual(worker("reviewer").execution.networkPolicy, { resolved: true, source: "factory", value: { mode: "hosts", allowedHosts: ["api.github.com"], deniedHosts: [] } });

  // The automation's harness override sets reasoningLevel to null on the foreman's model shorthand.
  const nightly = inventory.automations.find((automation) => automation.name === "nightly-triage");
  assert.deepEqual(nightly.target, { kind: "worker", worker: "foreman", defaulted: true });
  assert.equal(nightly.execution.selection.value.kind, "harness");
  assert.equal(nightly.execution.selection.value.type, null, "the runtime-default harness stays unnamed");
  assert.equal(nightly.execution.selection.value.model, "example-model-large");
  assert.equal(nightly.execution.selection.value.sources.reasoningLevel, "automation");
  const review = inventory.automations.find((automation) => automation.name === "pr-review");
  assert.deepEqual(review.target, { kind: "stage", stage: "review" });
  assert.equal(review.execution, null);
  assert.equal(review.enabled, false);

  const scorer = inventory.scorers[0];
  assert.deepEqual(scorer.model, { resolved: true, value: "example-model-small", source: "scorerDefaults" }, "scorers inherit from scorerDefaults, not workerDefaults");
  assert.deepEqual(scorer.labels.map((label) => [label.value, label.passing]), [["thorough", true], ["shallow", false]]);
});

test("the blueprint keeps entry, authored stage order, prose conditions, gates, nesting and handoffs", async () => {
  const { inventory } = await inspectOpenFactoryProject(fixtureRoot);
  const blueprint = inventory.blueprint;
  assert.equal(blueprint.source, "inline");
  assert.deepEqual(blueprint.stageNames, ["triage", "build", "implement", "review", "respond"]);
  const root = blueprint.root;
  assert.deepEqual(root.worker, { kind: "local", name: "foreman" });
  assert.deepEqual(root.entry, [{ target: "triage", when: null, order: 0 }]);
  assert.deepEqual(root.stages.map((stage) => [stage.name, stage.kind, stage.execution]), [["triage", "leaf", "inline"], ["build", "scope", "child-run"], ["respond", "leaf", "inline"]]);
  assert.deepEqual(root.stages[0].edges, [
    { target: "build", when: "The change is well defined.", order: 0 },
    { target: "respond", when: "The request is a question that can be answered directly.", order: 1 },
  ]);
  assert.equal(root.endReachable, true);
  const build = root.stages[1];
  assert.equal(build.inputs, "Triage findings.");
  assert.deepEqual(build.scope.path, ["build"]);
  const [implement, review] = build.scope.stages;
  assert.equal(implement.prompt.source, "file");
  assert.equal(implement.prompt.file, "stages/implement.md");
  assert.equal(implement.prompt.sha256, createHash("sha256").update(baseFiles["stages/implement.md"]).digest("hex"));
  assert.deepEqual(review.gates.map((gate) => [gate.name, gate.when, gate.order]), [["security_signoff", "The change touches authentication.", 0], ["release_window", null, 1]]);
  assert.deepEqual(review.edges.map((edge) => edge.target), ["implement", "end"]);
  assert.deepEqual(blueprint.handoffs.map((handoff) => [handoff.stage, handoff.from.name, handoff.to.name]), [["build", "foreman", "builder"], ["review", "builder", "reviewer"]]);
});

test("skills, runners, webhooks, benchmarks and requested capabilities are inventoried as names and digests only", async () => {
  const result = await inspectOpenFactoryProject(fixtureRoot);
  const { inventory } = result;
  const builder = inventory.workers.find((worker) => worker.name === "builder");
  assert.deepEqual(builder.skills.map((skill) => [skill.name, skill.scope, skill.shadows]), [["release-notes", "worker", "skills/release-notes/SKILL.md"], ["incident-triage", "factory", null]]);
  const reviewer = inventory.workers.find((worker) => worker.name === "reviewer");
  assert.deepEqual(reviewer.skills.map((skill) => [skill.name, skill.scope]), [["incident-triage", "factory"], ["release-notes", "factory"]]);

  assert.deepEqual(inventory.runners.map((runner) => [runner.name, runner.os, runner.computerUse, runner.setupCommands]), [["linux-large", "linux", true, ["make bootstrap"]], ["linux-small", "linux", false, []]]);
  assert.deepEqual(inventory.webhooks, [{ name: "deploys", file: "webhooks/deploys.yaml", authMode: "signature", signatureScheme: "standard-webhooks", secretName: "DEPLOY_WEBHOOK_SECRET", deliveryIdHeader: "X-Delivery-Id", enabled: true }]);
  assert.deepEqual(inventory.benchmarks[0].tasks[0].startingRepoRefs, [{ codeForge: "github", owner: "example-org", repo: "service", ref: "0123456789abcdef0123456789abcdef01234567" }]);
  assert.deepEqual(inventory.benchmarks[0].configurations.map((configuration) => configuration.name), ["baseline", "small-model"]);

  const capabilities = inventory.capabilities;
  assert.deepEqual(capabilities.secrets.map((secret) => secret.name), ["DEPLOY_WEBHOOK_SECRET", "GITHUB_TOKEN", "HARNESS_KEY", "REGISTRY_PULL", "REVIEW_API_KEY"]);
  assert.deepEqual(capabilities.repositories.map((repo) => [repo.name, repo.codeForge, repo.deferred, repo.requiredBy]), [["service", "github", false, ["worker:builder"]], ["hooks", "github", true, ["hooks:factory.yaml"]]]);
  assert.deepEqual(capabilities.computerUseRunners, ["linux-large"]);
  assert.deepEqual(capabilities.integrations, ["slack"]);
  const remote = capabilities.mcpServers.find((server) => server.name === "issues");
  assert.equal(remote.url, "https://mcp.example.com/issues");
  assert.deepEqual(remote.headerNames, ["X-Team"]);
  assert.deepEqual(capabilities.mcpServers.find((server) => server.name === "build-tools").envNames, ["BUILD_MODE"]);
  // Header and environment values, URL credentials, query and fragment never leave the inspector.
  assert.doesNotMatch(JSON.stringify(result), /sentinel-/);
});

test("inspecting caller-supplied bytes gives the same result as inspecting the directory", async () => {
  const fromDisk = await inspectOpenFactoryProject(fixtureRoot);
  const fromMemory = await inspectOpenFactoryFiles(baseFiles);
  assert.deepEqual(fromMemory, fromDisk);
  const fromMap = await inspectOpenFactoryFiles(new Map(Object.entries(baseFiles).map(([key, value]) => [key, new TextEncoder().encode(value)])));
  assert.deepEqual(fromMap, fromDisk);
});

test("CRLF line endings and a byte-order mark are normalized", async () => {
  const crlf = Object.fromEntries(Object.entries(baseFiles).map(([key, value]) => [key, `\uFEFF${value.replace(/\n/g, "\r\n")}`]));
  const result = await inspectOpenFactoryFiles(crlf);
  assert.equal(result.status, "complete", JSON.stringify(result.diagnostics));
  const plain = await inspectOpenFactoryFiles(baseFiles);
  assert.deepEqual(result.inventory.workers.map((worker) => worker.body.sha256), plain.inventory.workers.map((worker) => worker.body.sha256));
});

// ----------------------------------------------------------------------------------------------
// Pinned schemas and the evaluator

test("the shipped schemas, LICENSE and PROVENANCE.json match the pinned upstream digests", () => {
  const provenance = JSON.parse(fs.readFileSync(path.join(schemaDir, "PROVENANCE.json"), "utf8"));
  assert.equal(provenance.revision, OPEN_FACTORY_SPEC_PIN.revision);
  assert.equal(provenance.specVersion, OPEN_FACTORY_SPEC_VERSION);
  assert.equal(provenance.license.spdx, "MIT");
  assert.deepEqual(provenance.schemas, OPEN_FACTORY_SPEC_PIN.schemas);
  const files = fs.readdirSync(schemaDir).filter((name) => name.endsWith(".schema.json")).sort();
  assert.deepEqual(files, Object.keys(OPEN_FACTORY_SPEC_PIN.schemas).sort());
  for (const file of files) assert.equal(createHash("sha256").update(fs.readFileSync(path.join(schemaDir, file))).digest("hex"), OPEN_FACTORY_SPEC_PIN.schemas[file], file);
  assert.equal(createHash("sha256").update(fs.readFileSync(path.join(schemaDir, "LICENSE"))).digest("hex"), OPEN_FACTORY_SPEC_PIN.license.sha256);
});

test("a schema file whose bytes differ from the pin is refused", () => {
  const root = makeFixtureDir("open-factory-tampered-");
  const target = path.join(root, OPEN_FACTORY_SPEC_PIN.schemaDirectory);
  fs.mkdirSync(target, { recursive: true });
  for (const file of fs.readdirSync(schemaDir)) fs.copyFileSync(path.join(schemaDir, file), path.join(target, file));
  assert.ok(loadPinnedOpenFactorySchemas(root), "an exact copy loads");
  const worker = path.join(target, "worker.schema.json");
  fs.writeFileSync(worker, fs.readFileSync(worker, "utf8").replace('"additionalProperties": false', '"additionalProperties": true'));
  assert.throws(() => loadPinnedOpenFactorySchemas(root), (error) => error instanceof OpenFactorySchemaLoadError && /worker\.schema\.json has sha256/.test(error.message));
});

test("the evaluator refuses schema keywords it does not implement instead of ignoring them", () => {
  assert.throws(() => assertSupportedSchema({ type: "string", format: "email" }, "probe"), /unsupported JSON Schema keyword "format"/);
  assert.throws(() => assertSupportedSchema({ properties: { a: { unevaluatedProperties: false } } }, "probe"), /unevaluatedProperties/);
  assert.throws(() => assertSupportedSchema({ $ref: "https://example.com/remote.json" }, "probe"), /unsupported \$ref/);
  assert.doesNotThrow(() => assertSupportedSchema(JSON.parse(fs.readFileSync(path.join(schemaDir, "factory.schema.json"), "utf8")), "factory"));
});

test("schema verdicts agree with Ajv 2020-12 on valid and invalid documents for every resource schema", () => {
  const ajv = new Ajv2020({ allErrors: true, strict: false });
  for (const file of Object.keys(OPEN_FACTORY_SPEC_PIN.schemas)) ajv.addSchema(JSON.parse(fs.readFileSync(path.join(schemaDir, file), "utf8")), file);
  const schemas = loadPinnedOpenFactorySchemas();
  const frontmatter = (file) => parseYaml(baseFiles[file].split("---\n")[1]);
  const factory = parseYaml(baseFiles["factory.yaml"]);
  const cases = [
    ["factory.schema.json", factory],
    ["factory.schema.json", { ...factory, schemaVersion: "0.1" }],
    ["factory.schema.json", { ...factory, workerDefaults: { model: "a", harness: { type: "t", model: "m" } } }],
    ["factory.schema.json", { ...factory, workerDefaults: {} }],
    ["factory.schema.json", { ...factory, unknown: true }],
    ["factory.schema.json", { ...factory, "x-anything": { nested: [1] } }],
    ["factory.schema.json", { ...factory, blueprint: { extends: "warp/core@^1", worker: "foreman" } }],
    ["factory.schema.json", { ...factory, blueprint: { extends: "warp/core@^1", staffing: { foreman: "foreman", triage: "warp/core/task-worker@1.0.0" }, gateOverrides: { triage: { gate: null } } } }],
    ["factory.schema.json", { ...factory, blueprint: { ...factory.blueprint, stages: { start: { worker: "foreman", prompt: "x", to: "end" } } } }],
    ["factory.schema.json", { ...factory, blueprint: { ...factory.blueprint, stages: { a: { worker: "foreman", prompt: "x", start: { to: "b" }, stages: { b: { worker: "w", prompt: "y", to: "end" } }, to: "end" } } } }],
    ["factory.schema.json", { ...factory, mcpServers: { a: { url: "https://x", args: ["no"] } } }],
    ["factory.schema.json", { ...factory, hooks: [{ format: "cursor", path: "/abs", allowDeferred: true }] }],
    ["factory.schema.json", { ...factory, repositories: [{ owner: "o", name: "n" }, { owner: "o", name: "n" }] }],
    ["worker.schema.json", frontmatter("workers/builder/worker.md")],
    ["worker.schema.json", { model: "a", harness: { type: "b" } }],
    ["worker.schema.json", { params: { a: "b" } }],
    ["worker.schema.json", { extends: "warp/core/task-worker@1.0.0", params: { a: { text: "b" } } }],
    ["worker.schema.json", { harness: {} }],
    ["worker.schema.json", { harness: { auth: { source: "environment", secretName: "x" } } }],
    ["worker.schema.json", { workerRole: "boss" }],
    ["worker.schema.json", { workerRole: null, model: null }],
    ["automation.schema.json", frontmatter("automations/nightly-triage/automation.md")],
    ["automation.schema.json", { triggers: [] }],
    ["automation.schema.json", { stage: "review", model: "x", triggers: [{ provider: "github", event: "e" }] }],
    ["automation.schema.json", { triggers: [{ provider: "schedule", event: "cron_fired" }] }],
    ["automation.schema.json", { triggers: [{ provider: "github", event: "e", schedule: { cron: "@daily" } }] }],
    ["automation.schema.json", { triggers: [{ provider: "schedule", event: "cron_fired", schedule: { cron: "* * *" } }] }],
    ["runner.schema.json", parseYaml(baseFiles["runners/linux-large.yaml"])],
    ["runner.schema.json", {}],
    ["runner.schema.json", { platform: { os: "macos", mac: { version: "15" } } }],
    ["runner.schema.json", { platform: { os: "windows", linux: { dockerImage: "x" } } }],
    ["runner.schema.json", { platform: { linux: { dockerImage: "x" } }, instanceShape: { vcpus: 1.5, memoryGb: 2 } }],
    ["webhook.schema.json", parseYaml(baseFiles["webhooks/deploys.yaml"])],
    ["webhook.schema.json", { secretName: "s", signatureScheme: "github" }],
    ["webhook.schema.json", { authMode: "signature", secretName: "s" }],
    ["scorer.schema.json", frontmatter("scorers/review-quality/scorer.md")],
    ["scorer.schema.json", { name: "n", workers: ["a"], stages: ["b"], labels: [{ value: "a", score: 1 }, { value: "b", score: 0 }], passingScore: 0.5 }],
    ["scorer.schema.json", { name: "n", scopeMode: "task", labels: [{ value: "a", score: 2 }, { value: "b", score: 0 }], passingScore: 0.5 }],
    ["benchmark-suite.schema.json", parseYaml(baseFiles["benchmarks/fix-bugs/suite.yaml"])],
    ["benchmark-suite.schema.json", { name: "n", worker: "w", configurations: [{ name: "c", workers: [{ worker: "w" }] }] }],
    ["benchmark-suite.schema.json", { name: "n", tasks: ["a", "a"], scopeMode: "task" }],
    ["benchmark-task.schema.json", parseYaml(baseFiles["benchmarks/fix-bugs/tasks/off-by-one.yaml"])],
    ["benchmark-task.schema.json", { title: "t", prompt: "p", successCriteria: "s", startingRepoRefs: ["github:o/r@abc"] }],
    ["benchmark-task.schema.json", { title: "t", prompt: " ", successCriteria: "s" }],
  ];
  let valid = 0;
  for (const [file, document] of cases) {
    const expected = ajv.validate(file, document);
    const issues = schemas.validate(file, document);
    assert.equal(issues.length === 0, expected, `${file} ${JSON.stringify(document).slice(0, 160)}: ajv ${expected}, inspector ${JSON.stringify(issues.slice(0, 2))}`);
    if (expected) valid++;
  }
  assert.ok(valid >= 8 && valid < cases.length, "the corpus contains both valid and invalid documents");
});

// ----------------------------------------------------------------------------------------------
// Malformed input

test("duplicate keys are rejected with a line number, in YAML files and in frontmatter", async () => {
  const yaml = await inspectOpenFactoryFiles(withFiles({ "runners/linux-small.yaml": `${baseFiles["runners/linux-small.yaml"]}description: again\n` }));
  assert.equal(yaml.status, "invalid");
  const duplicate = find(yaml, "yaml.duplicate-key");
  assert.equal(duplicate.file, "runners/linux-small.yaml");
  assert.equal(duplicate.line, 5);
  assert.match(duplicate.hint, /SPEC §3/);
  assert.deepEqual(yaml.inventory.rejectedFiles, [{ file: "runners/linux-small.yaml", kind: "runner" }]);
  assert.ok(!yaml.inventory.runners.some((runner) => runner.name === "linux-small"));

  const frontmatter = await inspectOpenFactoryFiles(withFiles({ "workers/reviewer/worker.md": replaceIn("workers/reviewer/worker.md", "model: example-model-review\n", "model: example-model-review\nmodel: other\n") }));
  assert.equal(find(frontmatter, "yaml.duplicate-key").line, 4, "frontmatter lines are reported in Markdown file coordinates");
});

test("malformed documents produce actionable invalid diagnostics instead of a partial success", async () => {
  const cases = [
    [{ "factory.yaml": null }, "factory.missing"],
    [{ "factory.yaml": "name: [unclosed\n" }, "yaml.syntax"],
    [{ "factory.yaml": `${baseFiles["factory.yaml"]}---\nname: second\n` }, "yaml.multiple-documents"],
    [{ "factory.yaml": "- a list\n" }, "factory.not-mapping"],
    [{ "factory.yaml": replaceIn("factory.yaml", 'schemaVersion: "0.2.0"\n', "") }, "factory.schema-version"],
    [{ "factory.yaml": replaceIn("factory.yaml", 'schemaVersion: "0.2.0"', "schemaVersion: 0.2") }, "factory.schema-version"],
    [{ "workers/foreman/worker.md": "workerRole: foreman\n" }, "frontmatter.missing"],
    [{ "scorers/review-quality/scorer.md": replaceIn("scorers/review-quality/scorer.md", "passingScore: 0.7", "passingScore: 1.7") }, "schema.maximum"],
    [{ "workers/builder/worker.md": replaceIn("workers/builder/worker.md", "runner: linux-large", "runer: linux-large") }, "schema.additionalProperties"],
    [{ "runners/linux-small.yaml": new Uint8Array([0xff, 0xfe, 0x00]) }, "encoding.utf8"],
  ];
  for (const [changes, code] of cases) {
    const result = await inspectOpenFactoryFiles(withFiles(changes));
    assert.equal(result.status, "invalid", `${code}: ${JSON.stringify(result.diagnostics)}`);
    const diagnostic = find(result, code);
    assert.ok(diagnostic, `${code} in ${codes(result)}`);
    assert.equal(diagnostic.category, "invalid");
    assert.ok(diagnostic.hint.length > 10, `${code} carries a hint`);
  }
  const typo = await inspectOpenFactoryFiles(withFiles({ "workers/builder/worker.md": replaceIn("workers/builder/worker.md", "runner: linux-large", "runer: linux-large") }));
  assert.equal(find(typo, "schema.additionalProperties").pointer, "/runer");
  assert.match(find(typo, "schema.additionalProperties").hint, /x-/);
});

test("cross-file references and spec invariants beyond JSON Schema are enforced", async () => {
  const cases = [
    [{ "factory.yaml": replaceIn("factory.yaml", "      worker: reviewer\n", "      worker: ghost\n") }, "reference.missing", "factory.yaml"],
    [{ "workers/builder/worker.md": replaceIn("workers/builder/worker.md", "runner: linux-large", "runner: gpu") }, "reference.missing", "workers/builder/worker.md"],
    [{ "automations/pr-review/automation.md": replaceIn("automations/pr-review/automation.md", "stage: review", "stage: deploy") }, "automation.unknown-stage", "automations/pr-review/automation.md"],
    [{ "scorers/review-quality/scorer.md": replaceIn("scorers/review-quality/scorer.md", "  - review", "  - nowhere") }, "scorer.unknown-stage", "scorers/review-quality/scorer.md"],
    [{ "workers/reviewer/worker.md": replaceIn("workers/reviewer/worker.md", "secrets: []", "spawnableBy: [foreman]") }, "worker.spawnable-by-with-blueprint", "workers/reviewer/worker.md"],
    [{ "workers/builder/worker.md": replaceIn("workers/builder/worker.md", "    name: service", "    name: elsewhere") }, "reference.repository", "workers/builder/worker.md"],
    [{ "stages/implement.md": null }, "reference.missing", "factory.yaml"],
    [{ "factory.yaml": replaceIn("factory.yaml", "file: stages/implement.md", "file: ../outside.md") }, "blueprint.prompt-path", "factory.yaml"],
    [{ "benchmarks/fix-bugs/tasks/extra.yaml": baseFiles["benchmarks/fix-bugs/tasks/off-by-one.yaml"] }, "benchmark.unlisted-task", "benchmarks/fix-bugs/suite.yaml"],
    [{ "workers/reviewer/worker.md": replaceIn("workers/reviewer/worker.md", "workerRole: review", "workerRole: foreman") }, "workers.multiple-foremen", "workers/reviewer/worker.md"],
    [{ "workers/foreman/worker.md": replaceIn("workers/foreman/worker.md", "workerRole: foreman\n", "") }, "workers.no-foreman", undefined],
    [{ "scorers/copy/scorer.md": baseFiles["scorers/review-quality/scorer.md"] }, "scorer.duplicate-name", "scorers/review-quality/scorer.md"],
    [{ "scorers/review-quality/scorer.md": replaceIn("scorers/review-quality/scorer.md", "score: 0.2", "score: 0.9") }, "scorer.label-range", "scorers/review-quality/scorer.md"],
    [{ "scorers/review-quality/scorer.md": replaceIn("scorers/review-quality/scorer.md", "Judge whether the review found the defects a careful reviewer would find.\n", "  \n") }, "scorer.empty-rubric", "scorers/review-quality/scorer.md"],
    [{ "webhooks/deploys.yaml": replaceIn("webhooks/deploys.yaml", "X-Delivery-Id", "Authorization") }, "webhook.delivery-id-header", "webhooks/deploys.yaml"],
    [{ "factory.yaml": replaceIn("factory.yaml", "codeForges:\n  - github\n", "codeForges:\n  - github\n  - gitlab\n") }, "factory.repository-forge", "factory.yaml"],
    [{ "factory.yaml": replaceIn("factory.yaml", "    path: policies/hooks", "    path: ../policies") }, "hooks.repository-path", "factory.yaml"],
    [{ "automations/nightly-triage/automation.md": replaceIn("automations/nightly-triage/automation.md", "  - provider: github\n    event: issue_created", "  - provider: schedule\n    event: cron_fired\n    schedule:\n      cron: \"@hourly\"") }, "automation.unnamed-schedules", "automations/nightly-triage/automation.md"],
  ];
  for (const [changes, code, file] of cases) {
    const result = await inspectOpenFactoryFiles(withFiles(changes));
    const diagnostic = find(result, code);
    assert.ok(diagnostic, `${code} expected in ${JSON.stringify(result.diagnostics.map((item) => [item.code, item.message]))}`);
    assert.equal(diagnostic.file, file, code);
    assert.equal(diagnostic.category, "invalid", code);
    assert.match(diagnostic.rule ?? "", /SPEC|schema/, `${code} names its rule`);
    assert.equal(result.status, "invalid", code);
  }
});

// ----------------------------------------------------------------------------------------------
// Unsupported and unresolved

test("other spec versions are unsupported and produce no inventory", async () => {
  for (const version of ["0.1", "0.3.0", "1.0.0"]) {
    const result = await inspectOpenFactoryFiles(withFiles({ "factory.yaml": replaceIn("factory.yaml", '"0.2.0"', `"${version}"`) }));
    assert.equal(result.status, "unsupported");
    assert.equal(result.inventory, null);
    assert.equal(result.spec.declaredVersion, version);
    assert.equal(find(result, "factory.unsupported-version").category, "unsupported");
  }
});

test("YAML features outside the JSON-compatible subset are unsupported, not interpreted", async () => {
  const cases = [
    ["name: &n Example\ndescription: *n\n", "yaml.anchor"],
    ["name: !!str Example\n", "yaml.tag"],
    ["name: !custom Example\n", "yaml.tag"],
    ["%YAML 1.1\n---\nname: Example\n", "yaml.directive"],
    ["name: .nan\n", "yaml.non-finite-number"],
    ["? [complex, key]\n: value\n", "yaml.complex-key"],
  ];
  for (const [prefix, code] of cases) {
    const result = await inspectOpenFactoryFiles(withFiles({ "runners/probe.yaml": prefix }));
    const diagnostic = find(result, code);
    assert.ok(diagnostic, `${code} in ${codes(result)}`);
    assert.equal(diagnostic.file, "runners/probe.yaml");
    assert.notEqual(result.status, "complete");
  }
});

test("shared components are unresolved: the result is incomplete, never complete or approved", async () => {
  const worker = await inspectOpenFactoryFiles(withFiles({
    "workers/reviewer/worker.md": "---\nextends: warp/core/review-worker@^1\nparams:\n  focus: security\n---\nAlso check dependency licenses.\n",
  }));
  assert.equal(worker.status, "incomplete", JSON.stringify(worker.diagnostics));
  assert.equal(worker.executionApproval, "not-granted");
  const reviewer = worker.inventory.workers.find((item) => item.name === "reviewer");
  assert.equal(reviewer.extends, "warp/core/review-worker@^1");
  assert.equal(reviewer.role.resolved, false);
  assert.equal(reviewer.execution.selection.resolved, false);
  assert.equal(reviewer.execution.runner.resolved, false);
  assert.equal(reviewer.body.role, "additional-instructions");
  assert.equal(find(worker, "worker.shared-base").category, "unresolved");

  const blueprint = await inspectOpenFactoryFiles(withFiles({
    "factory.yaml": baseFiles["factory.yaml"].replace(/blueprint:[\s\S]*$/, "blueprint:\n  extends: warp/core@^1\n  staffing:\n    foreman: foreman\n"),
    "automations/pr-review/automation.md": null,
    "scorers/review-quality/scorer.md": null,
  }));
  assert.equal(blueprint.status, "incomplete", JSON.stringify(blueprint.diagnostics));
  assert.equal(blueprint.inventory.blueprint.source, "shared");
  assert.equal(blueprint.inventory.blueprint.root, null);
  assert.equal(find(blueprint, "blueprint.shared-import").category, "unresolved");

  const importedStage = await inspectOpenFactoryFiles(withFiles({ "factory.yaml": replaceIn("factory.yaml", "    respond:\n      worker: foreman\n      prompt: Report the result and link the pull request.\n      to: end\n", "    respond:\n      extends: warp/core@^1\n      to: end\n") }));
  assert.equal(importedStage.status, "incomplete", JSON.stringify(importedStage.diagnostics));
  assert.equal(importedStage.inventory.blueprint.root.stages[2].execution, "imported");
});

// ----------------------------------------------------------------------------------------------
// Cyclic graphs

test("blueprint loops are permitted when end stays reachable, and traversal terminates", async () => {
  const result = await inspectOpenFactoryProject(fixtureRoot);
  const review = result.inventory.blueprint.root.stages[1].scope.stages[1];
  assert.ok(review.edges.some((edge) => edge.target === "implement"), "the fixture loops review -> implement");
  assert.equal(result.status, "complete");
});

test("cycles with no route to end, containment cycles and a nested foreman are invalid", async () => {
  const noEnd = await inspectOpenFactoryFiles(withFiles({ "factory.yaml": replaceIn("factory.yaml", "            - stage: end\n              when: The review approved the change.\n", "            - stage: implement\n              when: The review approved the change.\n") }));
  assert.equal(noEnd.status, "invalid");
  assert.match(find(noEnd, "blueprint.end-unreachable").message, /Scope build cannot reach end/);

  const containment = await inspectOpenFactoryFiles(withFiles({ "factory.yaml": replaceIn("factory.yaml", "    build:\n      worker: builder\n", "    build:\n      worker: foreman\n").replace("        implement:\n          worker: builder\n", "        implement:\n          worker: foreman\n") }));
  assert.ok(find(containment, "blueprint.containment-cycle"), codes(containment).join());
  assert.ok(find(containment, "blueprint.foreman-nested"), codes(containment).join());

  const duplicate = await inspectOpenFactoryFiles(withFiles({ "factory.yaml": replaceIn("factory.yaml", "        review:\n          worker: reviewer\n", "        respond:\n          worker: reviewer\n").replace("            - stage: implement\n              when: The review asked", "            - stage: implement\n              when: The respond asked") }));
  assert.ok(find(duplicate, "blueprint.duplicate-stage"), codes(duplicate).join());
});

// ----------------------------------------------------------------------------------------------
// Hostile trees and bounds

test("symlinks are never followed, inside or out of the Factory root", { skip: process.platform === "win32" }, async () => {
  const root = makeFixtureDir("open-factory-symlink-");
  const outside = makeFixtureDir("open-factory-outside-");
  writeTree(root, baseFiles);
  fs.writeFileSync(path.join(outside, "secret.md"), "---\nworkerRole: review\n---\nsentinel-outside-content\n");
  fs.rmSync(path.join(root, "workers/reviewer/worker.md"));
  fs.symlinkSync(path.join(outside, "secret.md"), path.join(root, "workers/reviewer/worker.md"));
  fs.rmSync(path.join(root, "stages/implement.md"));
  fs.symlinkSync(path.join(outside, "secret.md"), path.join(root, "stages/implement.md"));
  fs.symlinkSync(outside, path.join(root, "skills/escape"));

  const result = await inspectOpenFactoryProject(root);
  assert.doesNotMatch(JSON.stringify(result), /sentinel-outside-content/);
  const refused = result.diagnostics.filter((diagnostic) => diagnostic.code === "fs.symlink").map((diagnostic) => diagnostic.file).sort();
  assert.deepEqual(refused, ["skills/escape", "stages/implement.md", "workers/reviewer/worker.md"]);
  assert.equal(result.status, "incomplete", JSON.stringify(result.diagnostics));
  assert.ok(!codes(result).includes("reference.missing"), "a refused file is not reported as absent");

  const linkedDir = makeFixtureDir("open-factory-linked-dir-");
  writeTree(linkedDir, withFiles({ "workers/foreman/worker.md": null, "workers/builder/worker.md": null, "workers/reviewer/worker.md": null, "workers/builder/skills/release-notes/SKILL.md": null }));
  fs.rmSync(path.join(linkedDir, "workers"), { recursive: true, force: true });
  fs.symlinkSync(path.join(root, "workers"), path.join(linkedDir, "workers"));
  const linked = await inspectOpenFactoryProject(linkedDir);
  assert.equal(find(linked, "fs.symlink").file, "workers");
});

test("refuses a linked Factory root before reading the definition", { skip: process.platform === "win32" }, async () => {
  const link = path.join(makeFixtureDir("open-factory-root-"), "linked");
  fs.symlinkSync(fixtureRoot, link);
  const inspection = await inspectOpenFactoryProject(link);
  assert.equal(inspection.summary.filesRead, 0);
  assert.equal(find(inspection, "fs.symlink").category, "refused");
});

test("the entry limit applies to directories on disk", async () => {
  const inspection = await inspectOpenFactoryProject(fixtureRoot, { limits: { maxEntries: 1 } });
  assert.equal(find(inspection, "limit.entries").category, "refused");
  assert.notEqual(inspection.status, "complete");
});

test("special files are refused without blocking", { skip: process.platform === "win32" }, async () => {
  const root = makeFixtureDir("open-factory-fifo-");
  writeTree(root, withFiles({ "runners/linux-small.yaml": null }));
  const made = spawnSync("mkfifo", [path.join(root, "runners/linux-small.yaml")]);
  assert.equal(made.status, 0, made.error?.message ?? made.stderr?.toString());
  const result = await inspectOpenFactoryProject(root);
  assert.equal(find(result, "fs.not-regular-file").file, "runners/linux-small.yaml");
});

test("size, count, YAML and graph bounds stop hostile inputs with refused diagnostics", async () => {
  const big = await inspectOpenFactoryFiles(withFiles({ "runners/huge.yaml": `description: "${"a".repeat(2048)}"\n` }), { limits: { maxFileBytes: 1024 } });
  assert.equal(find(big, "limit.file-bytes").category, "refused");

  const total = await inspectOpenFactoryFiles(baseFiles, { limits: { maxTotalBytes: 2048 } });
  assert.ok(find(total, "limit.total-bytes"));
  assert.ok(!codes(total).includes("reference.missing"), "unread content is never reported as absent");
  assert.notEqual(total.status, "complete");

  // Runners are never listed once the entry budget is spent, so the runner references cannot be checked.
  const entries = await inspectOpenFactoryFiles(baseFiles, { limits: { maxEntries: 5 } });
  assert.ok(find(entries, "limit.entries"));
  assert.ok(!codes(entries).includes("reference.missing"), "an unlisted runner is not reported as absent");
  assert.equal(find(entries, "reference.unverified").category, "refused");
  assert.equal(entries.status, "incomplete");

  const nodes = await inspectOpenFactoryFiles(withFiles({ "runners/wide.yaml": `setupCommands:\n${"  - x\n".repeat(200)}` }), { limits: { maxYamlNodes: 100 } });
  assert.equal(find(nodes, "yaml.node-limit").category, "refused");

  const deep = await inspectOpenFactoryFiles(withFiles({ "runners/deep.yaml": `description: ${"[".repeat(5000)}${"]".repeat(5000)}\n` }));
  assert.ok(codes(deep).some((code) => code === "yaml.depth-limit" || code === "yaml.resource-exhaustion"), codes(deep).join());

  let stages = "";
  for (let index = 0; index < 30; index++) stages += `    s${index}:\n      worker: foreman\n      prompt: step\n      to: ${index === 29 ? "end" : `s${index + 1}`}\n`;
  const wide = await inspectOpenFactoryFiles(withFiles({ "factory.yaml": baseFiles["factory.yaml"].replace(/blueprint:[\s\S]*$/, `blueprint:\n  worker: foreman\n  start:\n    to: s0\n  stages:\n${stages}`), "automations/pr-review/automation.md": null, "scorers/review-quality/scorer.md": null }), { limits: { maxStages: 10 } });
  assert.ok(find(wide, "limit.stages"));

  const capped = await inspectOpenFactoryFiles(withFiles(Object.fromEntries(Array.from({ length: 20 }, (_, index) => [`runners/bad-${index}.yaml`, "unknown: 1\n"]))), { limits: { maxDiagnostics: 5 } });
  assert.equal(capped.diagnostics.length, 5);
  assert.ok(capped.summary.droppedDiagnostics > 0);
  assert.equal(capped.status, "invalid");
});

test("supplied paths that escape or are not normalized are refused", async () => {
  const result = await inspectOpenFactoryFiles({ ...baseFiles, "../escape.yaml": "x: 1\n", "/abs.yaml": "x: 1\n", "runners/./dot.yaml": "x: 1\n", "runners\\win.yaml": "x: 1\n" });
  assert.deepEqual(result.diagnostics.filter((item) => item.code === "input.path").map((item) => item.file).sort(), ["../escape.yaml", "/abs.yaml", "runners/./dot.yaml", "runners\\win.yaml"]);
  assert.equal(result.status, "incomplete");
});

test("a __proto__ key stays data and never reaches Object.prototype", async () => {
  const result = await inspectOpenFactoryFiles(withFiles({ "factory.yaml": `${baseFiles["factory.yaml"].replace("x-example:", "__proto__:\n  polluted: true\nx-example:")}` }));
  assert.equal({}.polluted, undefined);
  assert.equal(find(result, "schema.additionalProperties").pointer, "/__proto__");
});

test("caller errors are thrown; project content never is", async () => {
  await assert.rejects(inspectOpenFactoryProject("relative/path"), TypeError);
  await assert.rejects(inspectOpenFactoryFiles(baseFiles, { limits: { maxFileBytes: OPEN_FACTORY_INSPECTION_LIMIT_CEILINGS.maxFileBytes + 1 } }), TypeError);
  await assert.rejects(inspectOpenFactoryFiles(baseFiles, { limits: { maxFiles: 1 } }), /Unknown Open Factory inspection limit/);
  await assert.rejects(inspectOpenFactoryFiles(baseFiles, { limits: { maxStages: 0 } }), TypeError);
  const missingRoot = await inspectOpenFactoryProject(path.join(makeFixtureDir("open-factory-empty-"), "absent"));
  assert.equal(missingRoot.inventory, null);
  assert.notEqual(missingRoot.status, "complete");
  assert.deepEqual(DEFAULT_OPEN_FACTORY_INSPECTION_LIMITS, (await inspectOpenFactoryFiles(baseFiles)).limits);
});

test("inspection leaves the tree byte-for-byte unchanged", async () => {
  const root = makeFixtureDir("open-factory-readonly-");
  writeTree(root, baseFiles);
  const before = JSON.stringify(readTree(root));
  const stats = fs.statSync(path.join(root, "factory.yaml"));
  await inspectOpenFactoryProject(root);
  assert.equal(JSON.stringify(readTree(root)), before);
  assert.equal(fs.statSync(path.join(root, "factory.yaml")).mtimeMs, stats.mtimeMs);
});

test("the subpath loads no process, network or worker modules and no package but yaml", () => {
  const probe = `
import { registerHooks } from "node:module";
const loaded = [];
registerHooks({ resolve(specifier, context, next) { const result = next(specifier, context); loaded.push(result.url); return result; } });
const mod = await import(process.argv[1]);
await mod.inspectOpenFactoryProject(process.argv[2]);
process.stdout.write(JSON.stringify(loaded));
`;
  const run = spawnSync(process.execPath, ["--input-type=module", "-e", probe, "@kontourai/flow-agents/open-factory-inspection", fixtureRoot], { cwd: repoRoot, encoding: "utf8" });
  assert.equal(run.status, 0, run.stderr);
  const loaded = [...new Set(JSON.parse(run.stdout))];
  const forbidden = ["child_process", "cluster", "dgram", "dns", "http", "http2", "https", "inspector", "net", "tls", "vm", "worker_threads"];
  for (const name of forbidden) assert.ok(!loaded.includes(`node:${name}`), `loads node:${name}`);
  const packages = loaded.filter((url) => url.includes("/node_modules/")).map((url) => url.split("/node_modules/").pop().split("/")[0]);
  assert.deepEqual([...new Set(packages)], ["yaml"]);
  const repoUrl = pathToFileURL(`${repoRoot}/`).href;
  const own = loaded.filter((url) => url.startsWith(repoUrl) && !url.includes("/node_modules/")).map((url) => url.slice(repoUrl.length));
  assert.ok(own.every((file) => file.startsWith("build/src/open-factory/") || file === "build/src/lib/package-version.js"), own.join(", "));
});

test("the subpath's exported types compile for a downstream host", () => {
  const run = spawnSync(process.execPath, [path.join(repoRoot, "node_modules/typescript/bin/tsc"), "--ignoreConfig", "--noEmit", "--strict", "--skipLibCheck", "--module", "NodeNext", "--moduleResolution", "NodeNext", "--target", "ES2022", path.join(import.meta.dirname, "fixtures/open-factory/host-consumer.mts")], { cwd: repoRoot, encoding: "utf8" });
  assert.equal(run.status, 0, `${run.stdout}\n${run.stderr}`);
});
