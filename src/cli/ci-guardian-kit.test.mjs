import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import Ajv from "ajv";

import {
  acceptException,
  attachEvidence,
  continuationLine,
  ensureFlowLayout,
  evaluateRun,
  loadRun,
  runDir,
  startRun,
  validateDefinitionWithDiagnostics,
  validateKitContainerFile,
} from "@kontourai/flow";

import {
  deriveKitTargets,
  validateKitRepositoryDiagnostics,
} from "../../build/src/flow-kit/validate.js";
import {
  declaredKitFlowIds,
  flowDefinitionResolverContractIssues,
  resolveEffectiveFlowDefinition,
} from "../../build/src/lib/flow-resolver.js";
import { activateCodexLocal } from "../../build/src/runtime-adapters.js";
import { makeFixtureDir } from "./fixture-temp-dir.mjs";

const REPO_ROOT = process.cwd();
const KIT_DIR = path.join(REPO_ROOT, "kits", "ci-guardian");
const FLOW_PATH = path.join(KIT_DIR, "flows", "ci-guardian.flow.json");
const CATALOG_PATH = path.join(REPO_ROOT, "kits", "catalog.json");
const FLOW_SCHEMA_PATH = path.join(
  REPO_ROOT,
  "node_modules",
  "@kontourai",
  "flow",
  "schemas",
  "flow-definition.schema.json",
);

const INCIDENT_SUBJECT = "ci-incident/v1:kontourai/example@a1b2c3d4e5f6";

function makeTrustBundle(claimsSpec, { source = "ci-guardian/test", integrityRef = "commit:a1b2c3d4e5f6", now = new Date().toISOString() } = {}) {
  const claims = [];
  const evidence = [];
  const policies = [];
  const events = [];

  for (const [idx, spec] of claimsSpec.entries()) {
    const suffix = `${spec.claimType.replace(/[^a-z0-9]+/gi, ".")}.${idx}`;
    const claimId = `claim.${suffix}`;
    const evidenceId = `evidence.${suffix}`;
    const policyId = `policy.${suffix}`;
    const eventId = `event.${suffix}`;
    const status = spec.status ?? "verified";
    const passing = spec.passing ?? status === "verified";

    claims.push({
      id: claimId,
      subjectType: spec.subjectType ?? "ci-incident",
      subjectId: spec.subjectId ?? INCIDENT_SUBJECT,
      facet: spec.facet ?? "ci.trunk-health",
      claimType: spec.claimType,
      fieldOrBehavior: spec.fieldOrBehavior ?? spec.claimType,
      value: spec.value ?? `${spec.claimType} recorded`,
      createdAt: now,
      updatedAt: now,
      impactLevel: "high",
      currentIntegrityRef: integrityRef,
      verificationPolicyId: policyId,
    });

    evidence.push({
      id: evidenceId,
      claimId,
      evidenceType: "test_output",
      method: "validation",
      sourceRef: spec.sourceRef ?? `ci:${spec.claimType}`,
      excerptOrSummary: spec.summary ?? `${spec.claimType} verified`,
      observedAt: now,
      collectedBy: source,
      integrityRef,
      passing,
    });

    policies.push({
      id: policyId,
      claimType: spec.claimType,
      requiredEvidence: ["test_output"],
      requiredMethods: ["validation"],
      requiresCorroboration: false,
      acceptanceCriteria: [`${spec.claimType} evidence passes for the incident`],
      reviewAuthority: "ci-guardian policy",
      validityRule: { kind: "commit" },
      stalenessTriggers: ["a newer commit lands on main"],
      conflictRules: [],
      impactLevel: "high",
    });

    events.push({
      id: eventId,
      claimId,
      status,
      actor: source,
      method: spec.method ?? spec.claimType,
      evidenceIds: [evidenceId],
      createdAt: now,
      ...(status === "verified" ? { verifiedAt: now } : {}),
    });
  }

  return {
    schemaVersion: 5,
    source,
    claims,
    evidence,
    policies,
    events,
  };
}

function writeBundleFile(dir, name, bundle) {
  const filePath = path.join(dir, name);
  fs.writeFileSync(filePath, `${JSON.stringify(bundle, null, 2)}\n`);
  return filePath;
}

async function attachBundle(cwd, runId, gate, filePath, extras = {}) {
  return attachEvidence(runId, {
    cwd,
    gate,
    file: filePath,
    kind: "trust.bundle",
    ...extras,
  });
}

async function advanceThroughDetectAndConfirm(cwd, runId, bundleDir) {
  const detectFile = writeBundleFile(
    bundleDir,
    "detect.trust.json",
    makeTrustBundle([
      {
        claimType: "ci.incident",
        value: JSON.stringify({
          schema: "ci-incident/v1",
          headSha: "a1b2c3d4e5f6",
          lastGreenSha: "001122334455",
          failedJobs: ["unit-tests"],
          suspectCommits: ["a1b2c3d4e5f6"],
        }),
        summary: "Normalized ci-incident/v1 packet for failing main SHA a1b2c3d4e5f6",
      },
    ]),
  );
  await attachBundle(cwd, runId, "detect-gate", detectFile);
  const detectEval = await evaluateRun(runId, { cwd });
  assert.equal(detectEval.outcomes[0].status, "pass");
  assert.equal(detectEval.state.current_step, "confirm");

  const confirmFile = writeBundleFile(
    bundleDir,
    "confirm-reproduced.trust.json",
    makeTrustBundle([
      {
        claimType: "plumb.confirm",
        value: "reproduced",
        summary: "plumb confirm reproduced unit-tests failure deterministically on a1b2c3d4e5f6",
      },
    ]),
  );
  await attachBundle(cwd, runId, "confirm-gate", confirmFile);
  const confirmEval = await evaluateRun(runId, { cwd });
  assert.equal(confirmEval.outcomes[0].status, "pass");
  assert.equal(confirmEval.state.current_step, "remediate");
}

test("ci-guardian passes Flow container, Flow definition schema, and Flow Agents extension/catalog validation", async () => {
  // 1. Flow container validation
  const containerResult = await validateKitContainerFile(KIT_DIR);
  assert.equal(containerResult.valid, true, JSON.stringify(containerResult.diagnostics));

  // 2. Flow definition validation (runtime diagnostics + strict JSON Schema)
  const flowDef = JSON.parse(fs.readFileSync(FLOW_PATH, "utf8"));
  const defResult = validateDefinitionWithDiagnostics(flowDef);
  assert.equal(defResult.valid, true, JSON.stringify(defResult.diagnostics));

  const flowSchema = JSON.parse(fs.readFileSync(FLOW_SCHEMA_PATH, "utf8"));
  const ajv = new Ajv({ strict: false, allErrors: true });
  // Remove draft-2020-12 meta-schema $schema so Ajv draft-07/default compiles cleanly.
  const { $schema: _ignoredSchema, ...schemaBody } = flowSchema;
  const validateSchema = ajv.compile(schemaBody);
  assert.equal(validateSchema(flowDef), true, JSON.stringify(validateSchema.errors));

  // 3. Flow Agents extension validation (zero errors AND zero warnings, including complete trigger guards)
  const repoDiagnostics = await validateKitRepositoryDiagnostics(KIT_DIR);
  assert.deepEqual(repoDiagnostics.errors, []);
  assert.deepEqual(repoDiagnostics.warnings, []);

  // 4. K-level conformance & targets derivation
  const manifest = JSON.parse(fs.readFileSync(path.join(KIT_DIR, "kit.json"), "utf8"));
  const targets = await deriveKitTargets(manifest, KIT_DIR, REPO_ROOT);
  assert.equal(targets.kit_id, "ci-guardian");
  assert.deepEqual(targets.conformance, { k0: true, k1: true, k2: false });
  assert.deepEqual(targets.targets, ["flow", "flow-agents"]);
  assert.deepEqual(targets.third_party_extensions, []);

  // 5. Catalog registration & resolver conformance
  const catalog = JSON.parse(fs.readFileSync(CATALOG_PATH, "utf8"));
  const catalogEntry = catalog.kits.find((entry) => entry.id === "ci-guardian");
  assert.ok(catalogEntry, "ci-guardian must be registered in kits/catalog.json");
  assert.equal(catalogEntry.path, "kits/ci-guardian");

  assert.ok(declaredKitFlowIds(REPO_ROOT).includes("ci-guardian.ci-guardian"));
  const effective = resolveEffectiveFlowDefinition("ci-guardian.ci-guardian", REPO_ROOT);
  assert.ok(effective, "ci-guardian.ci-guardian must resolve via flow-resolver");
  assert.deepEqual(flowDefinitionResolverContractIssues(effective), []);

  // 6. Codex-local runtime adapter activation projects flow, skills, and docs cleanly
  const dest = makeFixtureDir("ci-guardian-activate-");
  const activation = activateCodexLocal(REPO_ROOT, dest, { kitIdFilter: new Set(["ci-guardian"]) });
  assert.deepEqual(activation.errors ?? [], []);
  const generated = (activation.generated_runtime_files ?? []).filter((f) => f.kit_id === "ci-guardian");
  assert.equal(generated.some((f) => f.asset_class === "flows" && f.asset_id === "ci-guardian.ci-guardian"), true);
  assert.equal(generated.some((f) => f.asset_class === "skills" && f.asset_id === "ci-guardian.triage-main-failure"), true);
  assert.equal(generated.some((f) => f.asset_class === "skills" && f.asset_id === "ci-guardian.remediate-trunk"), true);
  assert.equal(generated.some((f) => f.asset_class === "docs" && f.asset_id === "ci-guardian.readme"), true);
});

test("ci-guardian happy path 1: deterministic fix-forward walks detect -> confirm -> remediate -> verify_pr -> verify_main_green -> completed", async () => {
  const workdir = makeFixtureDir("ci-guardian-fix-forward-");
  const bundles = path.join(workdir, "bundles");
  fs.mkdirSync(bundles, { recursive: true });

  await ensureFlowLayout(workdir);
  const runId = "ci-incident-fix-forward-1";
  const started = await startRun(FLOW_PATH, {
    cwd: workdir,
    runId,
    params: { subject: INCIDENT_SUBJECT },
  });
  assert.equal(started.state.subject, INCIDENT_SUBJECT);
  assert.equal(started.state.current_step, "detect");

  await advanceThroughDetectAndConfirm(workdir, runId, bundles);

  const remediateFile = writeBundleFile(
    bundles,
    "remediate.trust.json",
    makeTrustBundle([
      {
        claimType: "ci.remediation",
        value: "fix-forward:pr#101",
        summary: "Small deterministic fix-forward PR #101 opened with regression test",
      },
    ]),
  );
  await attachBundle(workdir, runId, "remediate-gate", remediateFile);
  const remediateEval = await evaluateRun(runId, { cwd: workdir });
  assert.equal(remediateEval.outcomes[0].status, "pass");
  assert.equal(remediateEval.state.current_step, "verify_pr");

  const verifyPrFile = writeBundleFile(
    bundles,
    "verify-pr.trust.json",
    makeTrustBundle([
      {
        claimType: "ci.pr.checks",
        value: "pr#101:all-required-checks-green",
        summary: "All required PR checks green on PR #101",
      },
      {
        claimType: "ci.pr.merged",
        value: "pr#101:merged@f6e5d4c3b2a1",
        summary: "PR #101 merged cleanly into main at f6e5d4c3b2a1",
      },
    ]),
  );
  await attachBundle(workdir, runId, "verify-pr-gate", verifyPrFile);
  const verifyPrEval = await evaluateRun(runId, { cwd: workdir });
  assert.equal(verifyPrEval.outcomes[0].status, "pass");
  assert.equal(verifyPrEval.state.current_step, "verify_main_green");

  const mainGreenFile = writeBundleFile(
    bundles,
    "main-green.trust.json",
    makeTrustBundle([
      {
        claimType: "ci.main.green",
        value: "main@f6e5d4c3b2a1:green",
        summary: "Post-merge main push CI green for f6e5d4c3b2a1",
      },
    ]),
  );
  await attachBundle(workdir, runId, "verify-main-green-gate", mainGreenFile);
  const mainGreenEval = await evaluateRun(runId, { cwd: workdir });
  assert.equal(mainGreenEval.outcomes[0].status, "pass");
  assert.equal(mainGreenEval.state.status, "completed");
  assert.equal(mainGreenEval.state.current_step, "verify_main_green");

  const reloaded = await loadRun(runId, workdir);
  assert.equal(reloaded.state.status, "completed");
  assert.deepEqual(
    reloaded.state.transitions.filter((t) => t.status === "allowed").map((t) => t.from_step),
    ["detect", "confirm", "remediate", "verify_pr", "verify_main_green"],
  );
});

test("ci-guardian happy path 2: flake not-reproduced short-circuits at confirm -> flake_recorded -> completed with zero code edits", async () => {
  const workdir = makeFixtureDir("ci-guardian-flake-");
  const bundles = path.join(workdir, "bundles");
  fs.mkdirSync(bundles, { recursive: true });

  await ensureFlowLayout(workdir);
  const runId = "ci-incident-flake-1";
  await startRun(FLOW_PATH, { cwd: workdir, runId, params: { subject: INCIDENT_SUBJECT } });

  const detectFile = writeBundleFile(
    bundles,
    "detect.trust.json",
    makeTrustBundle([{ claimType: "ci.incident", value: "headSha=a1b2c3d4e5f6" }]),
  );
  await attachBundle(workdir, runId, "detect-gate", detectFile);
  const detectEval = await evaluateRun(runId, { cwd: workdir });
  assert.equal(detectEval.state.current_step, "confirm");

  // plumb confirm reports not-reproduced -> routes directly to flake_recorded
  const notReproducedFile = writeBundleFile(
    bundles,
    "confirm-not-reproduced.trust.json",
    makeTrustBundle([
      {
        claimType: "plumb.confirm",
        status: "rejected",
        passing: false,
        value: "not-reproduced",
        summary: "plumb confirm passed 3/3 reruns; transient flake",
      },
    ]),
  );
  await attachBundle(workdir, runId, "confirm-gate", notReproducedFile, {
    status: "failed",
    route_reason: "not_reproduced",
  });
  const confirmEval = await evaluateRun(runId, { cwd: workdir });
  assert.equal(confirmEval.outcomes[0].status, "route-back");
  assert.equal(confirmEval.outcomes[0].route_back_to, "flake_recorded");
  assert.equal(confirmEval.state.current_step, "flake_recorded");
  assert.equal(confirmEval.state.status, "active");

  const flakeRecordedFile = writeBundleFile(
    bundles,
    "flake-recorded.trust.json",
    makeTrustBundle([
      {
        claimType: "ci.flake.recorded",
        value: "flake-issue#99:rerun-green",
        summary: "Flake recorded in tracker and rerun green; zero code edits",
      },
    ]),
  );
  await attachBundle(workdir, runId, "flake-recorded-gate", flakeRecordedFile);
  const flakeEval = await evaluateRun(runId, { cwd: workdir });
  assert.equal(flakeEval.outcomes[0].status, "pass");
  assert.equal(flakeEval.state.status, "completed");
  assert.equal(flakeEval.state.current_step, "flake_recorded");

  // Confirm remediate / revert / verify_pr / verify_main_green were never entered
  const visited = new Set(
    flakeEval.state.transitions.flatMap((t) => [t.from_step, t.to_step].filter(Boolean)),
  );
  assert.equal(visited.has("remediate"), false);
  assert.equal(visited.has("revert"), false);
  assert.equal(visited.has("verify_pr"), false);
  assert.equal(visited.has("verify_main_green"), false);
});

test("ci-guardian confirm supports human Exception when reproduction is unavailable", async () => {
  const workdir = makeFixtureDir("ci-guardian-exception-");
  const bundles = path.join(workdir, "bundles");
  fs.mkdirSync(bundles, { recursive: true });

  await ensureFlowLayout(workdir);
  const runId = "ci-incident-exception-1";
  await startRun(FLOW_PATH, { cwd: workdir, runId, params: { subject: INCIDENT_SUBJECT } });

  const detectFile = writeBundleFile(
    bundles,
    "detect.trust.json",
    makeTrustBundle([{ claimType: "ci.incident", value: "headSha=a1b2c3d4e5f6" }]),
  );
  await attachBundle(workdir, runId, "detect-gate", detectFile);
  await evaluateRun(runId, { cwd: workdir });

  // Human grants explicit Exception at confirm-gate (e.g. hardware-only CI runner cannot run locally)
  const exception = await acceptException(runId, {
    cwd: workdir,
    gate: "confirm-gate",
    reason: "CI-only GPU runner failure; operator approved proceeding directly to revert/remediate",
    authority: "operator:brian",
  });
  assert.equal(exception.gate_id, "confirm-gate");

  const confirmEval = await evaluateRun(runId, { cwd: workdir });
  assert.equal(confirmEval.outcomes[0].status, "pass");
  assert.equal(confirmEval.outcomes[0].accepted_exception_id, exception.id);
  assert.equal(confirmEval.state.current_step, "remediate");
});

test("ci-guardian route-back exhaustion at remediate (max_attempts: 2) deterministically escalates to revert -> verify_pr -> verify_main_green", async () => {
  const workdir = makeFixtureDir("ci-guardian-remediate-exhaust-");
  const bundles = path.join(workdir, "bundles");
  fs.mkdirSync(bundles, { recursive: true });

  await ensureFlowLayout(workdir);
  const runId = "ci-incident-exhaust-remediate-1";
  await startRun(FLOW_PATH, { cwd: workdir, runId, params: { subject: INCIDENT_SUBJECT } });
  await advanceThroughDetectAndConfirm(workdir, runId, bundles);

  // Attempt 1 & Attempt 2 fail -> route back to remediate
  for (const attempt of [1, 2]) {
    const failedFile = writeBundleFile(
      bundles,
      `fix-failed-${attempt}.trust.json`,
      makeTrustBundle([
        {
          claimType: "ci.remediation",
          status: "rejected",
          passing: false,
          value: `fix-forward-attempt-${attempt}-failed`,
          summary: `Fix-forward attempt ${attempt} failed local verification`,
        },
      ]),
    );
    await attachBundle(workdir, runId, "remediate-gate", failedFile, {
      status: "failed",
      route_reason: "fix_failed",
    });
    const evalResult = await evaluateRun(runId, { cwd: workdir });
    assert.equal(evalResult.outcomes[0].status, "route-back");
    assert.equal(evalResult.outcomes[0].attempt, attempt);
    assert.equal(evalResult.outcomes[0].max_attempts, 2);
    assert.equal(evalResult.outcomes[0].limit_exceeded, false);
    assert.equal(evalResult.outcomes[0].route_back_to, "remediate");
    assert.equal(evalResult.state.current_step, "remediate");
  }

  // Attempt 3 exceeds max_attempts: 2 -> deterministic escalation to revert!
  const failedAttempt3 = writeBundleFile(
    bundles,
    "fix-failed-3.trust.json",
    makeTrustBundle([
      {
        claimType: "ci.remediation",
        status: "rejected",
        passing: false,
        value: "fix-forward-attempt-3-failed",
        summary: "Fix-forward attempt 3 failed; exhausting budget",
      },
    ]),
  );
  await attachBundle(workdir, runId, "remediate-gate", failedAttempt3, {
    status: "failed",
    route_reason: "fix_failed",
  });
  const escalated = await evaluateRun(runId, { cwd: workdir });
  assert.equal(escalated.outcomes[0].status, "route-back");
  assert.equal(escalated.outcomes[0].attempt, 3);
  assert.equal(escalated.outcomes[0].max_attempts, 2);
  assert.equal(escalated.outcomes[0].limit_exceeded, true);
  assert.equal(escalated.outcomes[0].recovery_step, "revert");
  assert.equal(escalated.outcomes[0].route_back_to, "revert");
  assert.equal(escalated.state.current_step, "revert");
  assert.equal(escalated.state.status, "active");

  // Execute clean git revert PR -> verify_pr -> verify_main_green -> completed
  const revertFile = writeBundleFile(
    bundles,
    "revert.trust.json",
    makeTrustBundle([
      {
        claimType: "ci.remediation.revert",
        value: "revert-pr#102:reverts-a1b2c3d4e5f6",
        summary: "Clean git revert PR #102 opened without force-push",
      },
    ]),
  );
  await attachBundle(workdir, runId, "revert-gate", revertFile);
  const revertEval = await evaluateRun(runId, { cwd: workdir });
  assert.equal(revertEval.outcomes[0].status, "pass");
  assert.equal(revertEval.state.current_step, "verify_pr");

  const verifyPrFile = writeBundleFile(
    bundles,
    "revert-verify-pr.trust.json",
    makeTrustBundle([
      { claimType: "ci.pr.checks", value: "pr#102:green" },
      { claimType: "ci.pr.merged", value: "pr#102:merged@998877665544" },
    ]),
  );
  await attachBundle(workdir, runId, "verify-pr-gate", verifyPrFile);
  const verifyPrEval = await evaluateRun(runId, { cwd: workdir });
  assert.equal(verifyPrEval.outcomes[0].status, "pass");
  assert.equal(verifyPrEval.state.current_step, "verify_main_green");

  const mainGreenFile = writeBundleFile(
    bundles,
    "revert-main-green.trust.json",
    makeTrustBundle([{ claimType: "ci.main.green", value: "main@998877665544:green" }]),
  );
  await attachBundle(workdir, runId, "verify-main-green-gate", mainGreenFile);
  const mainGreenEval = await evaluateRun(runId, { cwd: workdir });
  assert.equal(mainGreenEval.outcomes[0].status, "pass");
  assert.equal(mainGreenEval.state.status, "completed");
});

test("ci-guardian verify_pr routes failed PR checks back to remediate and supports direct revert_required escalation -> verify_pr -> verify_main_green", async () => {
  const workdir = makeFixtureDir("ci-guardian-verify-pr-route-");
  const bundles = path.join(workdir, "bundles");
  fs.mkdirSync(bundles, { recursive: true });

  await ensureFlowLayout(workdir);
  const runId = "ci-incident-verify-pr-route-1";
  await startRun(FLOW_PATH, { cwd: workdir, runId, params: { subject: INCIDENT_SUBJECT } });
  await advanceThroughDetectAndConfirm(workdir, runId, bundles);

  // Attempt 1: remediate -> verify_pr fails checks -> routes back to remediate
  const rem1 = writeBundleFile(
    bundles,
    "remediate-1.trust.json",
    makeTrustBundle([{ claimType: "ci.remediation", value: "fix-forward-pr#201" }]),
  );
  await attachBundle(workdir, runId, "remediate-gate", rem1);
  assert.equal((await evaluateRun(runId, { cwd: workdir })).state.current_step, "verify_pr");

  const prFail1 = writeBundleFile(
    bundles,
    "verify-pr-fail-1.trust.json",
    makeTrustBundle([
      { claimType: "ci.pr.checks", status: "rejected", passing: false, value: "pr#201:checks-red" },
    ]),
  );
  await attachBundle(workdir, runId, "verify-pr-gate", prFail1, {
    status: "failed",
    route_reason: "pr_checks_failed",
  });
  const prEval1 = await evaluateRun(runId, { cwd: workdir });
  assert.equal(prEval1.outcomes[0].status, "route-back");
  assert.equal(prEval1.outcomes[0].attempt, 1);
  assert.equal(prEval1.state.current_step, "remediate");

  // Attempt 2: second fix-forward PR also fails -> operator/agent selects revert_required
  const rem2 = writeBundleFile(
    bundles,
    "remediate-2.trust.json",
    makeTrustBundle([{ claimType: "ci.remediation", value: "fix-forward-pr#202" }]),
  );
  await attachBundle(workdir, runId, "remediate-gate", rem2);
  assert.equal((await evaluateRun(runId, { cwd: workdir })).state.current_step, "verify_pr");

  const prRevertReq = writeBundleFile(
    bundles,
    "verify-pr-revert-required.trust.json",
    makeTrustBundle([
      { claimType: "ci.pr.checks", status: "rejected", passing: false, value: "pr#202:checks-red-escalate-revert" },
    ]),
  );
  await attachBundle(workdir, runId, "verify-pr-gate", prRevertReq, {
    status: "failed",
    route_reason: "revert_required",
  });
  const prEval2 = await evaluateRun(runId, { cwd: workdir });
  assert.equal(prEval2.outcomes[0].status, "route-back");
  assert.equal(prEval2.state.current_step, "revert");

  // Revert PR opens, then re-enters verify_pr and passes cleanly
  const revertFile = writeBundleFile(
    bundles,
    "revert-after-pr-fail.trust.json",
    makeTrustBundle([{ claimType: "ci.remediation.revert", value: "revert-pr#204" }]),
  );
  await attachBundle(workdir, runId, "revert-gate", revertFile);
  const revertEval = await evaluateRun(runId, { cwd: workdir });
  assert.equal(revertEval.state.current_step, "verify_pr");

  const revertPrGreenFile = writeBundleFile(
    bundles,
    "revert-pr-green.trust.json",
    makeTrustBundle([
      { claimType: "ci.pr.checks", value: "revert-pr#204:green" },
      { claimType: "ci.pr.merged", value: "revert-pr#204:merged@fedcba987654" },
    ]),
  );
  await attachBundle(workdir, runId, "verify-pr-gate", revertPrGreenFile);
  const revertPrEval = await evaluateRun(runId, { cwd: workdir });
  assert.equal(revertPrEval.outcomes[0].status, "pass");
  assert.equal(revertPrEval.state.current_step, "verify_main_green");

  const mainGreenFile = writeBundleFile(
    bundles,
    "revert-pr-main-green.trust.json",
    makeTrustBundle([{ claimType: "ci.main.green", value: "main@fedcba987654:green" }]),
  );
  await attachBundle(workdir, runId, "verify-main-green-gate", mainGreenFile);
  const doneEval = await evaluateRun(runId, { cwd: workdir });
  assert.equal(doneEval.state.status, "completed");
});

test("ci-guardian portable continuation: CI trigger starts run and a separate local worker resumes from .kontourai/flow/runs/<run-id>/", async () => {
  const ciRunnerDir = makeFixtureDir("ci-guardian-runner-");
  const localWorkerDir = makeFixtureDir("ci-guardian-worker-");
  const ciBundles = path.join(ciRunnerDir, "bundles");
  const workerBundles = path.join(localWorkerDir, "bundles");
  fs.mkdirSync(ciBundles, { recursive: true });
  fs.mkdirSync(workerBundles, { recursive: true });

  await ensureFlowLayout(ciRunnerDir);
  const runId = "ci-incident-handoff-1";
  await startRun(FLOW_PATH, { cwd: ciRunnerDir, runId, params: { subject: INCIDENT_SUBJECT } });
  await advanceThroughDetectAndConfirm(ciRunnerDir, runId, ciBundles);

  // Copy portable .kontourai/flow/runs/<runId> artifact from CI runner to a brand-new local worker directory
  await ensureFlowLayout(localWorkerDir);
  fs.cpSync(
    runDir(runId, ciRunnerDir),
    runDir(runId, localWorkerDir),
    { recursive: true },
  );

  const resumed = await loadRun(runId, localWorkerDir);
  assert.equal(resumed.state.current_step, "remediate");
  assert.equal(continuationLine(resumed.state), "resume from remediate, not chat memory");

  // Worker completes remediate -> verify_pr -> verify_main_green without touching ciRunnerDir
  const remediateFile = writeBundleFile(
    workerBundles,
    "worker-remediate.trust.json",
    makeTrustBundle([{ claimType: "ci.remediation", value: "fix-forward:pr#301" }]),
  );
  await attachBundle(localWorkerDir, runId, "remediate-gate", remediateFile);
  await evaluateRun(runId, { cwd: localWorkerDir });

  const verifyPrFile = writeBundleFile(
    workerBundles,
    "worker-verify-pr.trust.json",
    makeTrustBundle([
      { claimType: "ci.pr.checks", value: "pr#301:green" },
      { claimType: "ci.pr.merged", value: "pr#301:merged@123456abcdef" },
    ]),
  );
  await attachBundle(localWorkerDir, runId, "verify-pr-gate", verifyPrFile);
  await evaluateRun(runId, { cwd: localWorkerDir });

  const mainGreenFile = writeBundleFile(
    workerBundles,
    "worker-main-green.trust.json",
    makeTrustBundle([{ claimType: "ci.main.green", value: "main@123456abcdef:green" }]),
  );
  await attachBundle(localWorkerDir, runId, "verify-main-green-gate", mainGreenFile);
  const finalEval = await evaluateRun(runId, { cwd: localWorkerDir });
  assert.equal(finalEval.state.status, "completed");
});
