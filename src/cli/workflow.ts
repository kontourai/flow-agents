import { holderBindingRecovery } from "../lib/holder-session-binding.js";
import * as fs from "node:fs";
import { noteActiveFlow, noteGateOutcome } from "../transition-log.js";
import { resolveBundle } from "../lib/bundle-store.js";
import * as path from "node:path";
import { createHash, createPrivateKey, createPublicKey, randomBytes, sign, type KeyObject } from "node:crypto";
import { createRequire } from "node:module";
import { isDeepStrictEqual } from "node:util";
import { fileURLToPath } from "node:url";
import { definitionDigest, expectationsForGate, flowRunHead, loadRun, openGates, validateDefinition } from "@kontourai/flow";
import { definitionObservesEvidence, loadBuilderFlowRun } from "../builder-flow-run-adapter.js";
import { parseKitFlowStepActions } from "../flow-kit/validate.js";
import { MAX_CONTINUATION_TURN_RESULT_BYTES, createFileContinuationStore, driveBuilderFlowSession, withContinuationDriverLock } from "../continuation-driver.js";
import { assertSourceHeadStartable, currentGateVisit, gateRequiresFailureRouteReason, inspectBuilderFlowSession, pinnedRunSourceHead, recoverBuilderFlowSession, syncBuilderFlowSession } from "../builder-flow-runtime.js";
import { declaredCritiqueReviewerAssurance, declaredStepBindsInterface } from "../builder-gate-action-envelope.js";
import { describeReviewerAssurance, isSameSessionRef, reviewerAssuranceMeets, reviewerVerifierRelation, sessionRefSourceForActorSource, type ReviewerAssurance, type ReviewerAssuranceLevel } from "../lib/reviewer-assurance.js";
import { buildUnsignedCritiqueResolutionAuthorization, buildUnsignedCritiqueResolutionHistoryRepairAuthorization, buildUnsignedExactCurrentCompletionRecoveryAuthorization, buildUnsignedProvisionalDeliveryAuthorization, buildUnsignedVerificationEvidenceResealAuthorization, critiqueResolutionHistoryBridgeDigest, type CritiqueResolutionHistoryRepairBridgeBindings } from "../builder-lifecycle-authority.js";
import { flowAgentsPackageMetadata, flowAgentsPackageRoot, flowAgentsPackageVersion } from "../lib/package-version.js";
import { pinnedFlowAgentsCommand } from "../lib/pinned-cli-command.js";
import { captureReviewWorkspaceSnapshot } from "../lib/review-workspace-snapshot.js";
import { execTrustedGitSync } from "../lib/trusted-git.js";
import { buildUnsignedSealedExecutionRequest, buildUnsignedSealedWorkloadAuthorization, invokeExternalLifecycleAuthority, invokeExternalSealedLifecycleAuthority, lifecycleAuthorityCompletionBindsExactState, lifecycleAuthorityResultDigest, verifyHistoricalLifecycleAuthorityCompletion, verifyLifecycleAuthorityCompletion, verifyProvisionalDeliveryLifecycleCompletion, verifySealedExecutionCompletion } from "../external-lifecycle-authority.js";
import { defaultArtifactRootForRead, flowAgentsArtifactRoot } from "../lib/local-artifact-root.js";
import { githubWorkItemIdentity, workItemSlug } from "../lib/work-item-identity.js";
import { flagBool, flagList, flagString, parseArgs } from "../lib/args.js";
import { publicJsonFlagShapes, WORKFLOW_CRITIQUE_PARAMETERS, WORKFLOW_EVIDENCE_PARAMETERS, type ParameterSpec } from "./public-contracts.js";
import { builderRunActionFlags, main as builderRun } from "./builder-run.js";
import { assertAppendOnlyCritiqueHistory, critiqueHistoryProjectionSummary, critiqueResolutionEdgeProjectionSummary, normalizeCritiqueChainRecords, selectUniqueHistoricalLedgerPrefix } from "./critique-resolution.js";
import { appendWriterTransactionAbort, assertCurrentVerifiedWorkspaceEvidence, createWriterTransactionAbortCapability, currentWorkflowSessionDir, declaredVerificationChecks, hasDeclaredVerificationChecks, findRepoRootFromDir, isMeaningfulTestCommand, mainFromPublicWorkflow, preflightGateClaimEvidence, publishDelivery, routeBackDisclosureLines, sealTrustCheckpoint, type TrustBundleWriterTarget, type TrustCheckpointSealResult, type WriterTransactionAbortCapability, WORKFLOW_WRITER_CONTRACT_VERSION } from "./workflow-sidecar.js";
import { hasRegisteredInstalledKit, kitFlowSourceRoots, kitManifestFlowDeclarations, resolveKitFlowBinding } from "../lib/kit-flow-binding.js";
import { catalogKitIds } from "../lib/kit-registry.js";
import { readLocalAssignmentStatus, resolveCurrentActorWithSource, resolveCurrentAssignmentActor, withSubjectLock } from "./assignment-provider.js";
import {
  buildUnsignedHostWorkflowAuthority,
  recoverHostWorkflowSessionActor,
  validateHostWorkflowAuthority,
  withHostWorkflowSessionActorBinding,
  type HostWorkflowRecoveryCapability,
} from "../lib/host-workflow-binding.js";
import { assertLoadedContinuationAdapterIntegrity, executeLoadedContinuationAdapter, loadContinuationAdapterCommand, waitForContinuationBarrier } from "./continuation-adapter.js";
import { assertFlowRunRecoveryFenceOpen, withFlowRunRecoveryFenceReadAsync } from "../flow-recovery-fence.js";
import { canonicalGateProjection } from "../canonical-gate-projection.js";
import { admittedFlowDefinition, flowAdmissionRefusal, resolveDefaultFlow } from "../lib/flow-admission.js";
import { flowSelectsWorkItem, resolveEffectiveFlowDefinition } from "../lib/flow-resolver.js";
import {
  createContinuationEvidenceCheckpointWriter,
  validateContinuationEvidenceCheckpointDirectory,
} from "../continuation-evidence-checkpoints.js";

type JsonRecord = Record<string, unknown>;

export const WORKFLOW_CONTRACT_VERSION = "1.0";
const PACKAGE_ROOT = flowAgentsPackageRoot();
const REQUIRE = createRequire(import.meta.url);
const PACKAGE_METADATA = flowAgentsPackageMetadata();
const CLI_VERSION = flowAgentsPackageVersion();
const PUBLIC_VERBS = ["start", "status", "evidence-request", "evidence", "reseal-verification-evidence-request", "reseal-verification-evidence", "recover-exact-current-completion-request", "recover-exact-current-completion", "critique", "resolve-critique-request", "resolve-critique", "repair-critique-resolution-history-request", "repair-critique-resolution-history", "drive", "publish-provisional-delivery-request", "publish-provisional-delivery", "publish-delivery", "execute-sealed-workload-request", "execute-sealed-workload", "pause", "resume", "release", "cancel", "archive", "reclaim", "doctor"] as const;
const PROVISIONAL_DELIVERY_RECORD = "provisional-delivery.json";
const PROVISIONAL_DELIVERY_TRANSACTION = ".provisional-delivery.transaction.json";
const PROVISIONAL_DELIVERY_AUTHORITY_COMPLETION = "provisional-delivery.authority-completion.json";
type ProvisionalDeliveryDurabilityTestHooks = {
  afterDirectoryFsync?: (directory: string) => void;
  beforeUnlink?: (target: string) => void;
};
let provisionalDeliveryDurabilityTestHooks: ProvisionalDeliveryDurabilityTestHooks | null = null;

export function setProvisionalDeliveryDurabilityTestHooksForTest(hooks: ProvisionalDeliveryDurabilityTestHooks | null): void {
  provisionalDeliveryDurabilityTestHooks = hooks;
}

function usage(): void {
  console.log(`Usage: flow-agents workflow <verb> [options]

Public workflow verbs:
  start               Start or resume a workflow for a Work Item.
  status              Show the current canonical run and projected next action.
  evidence-request    Emit an exact host-recovery evidence authorization for external signing.
  evidence            Record evidence for the current Flow gate and synchronize it.
  reseal-verification-evidence  Atomically publish a signed staged verification-evidence candidate.
  recover-exact-current-completion  Refresh stale same-run lifecycle authority without changing evidence or history.
  critique            Record review critique directly into the current trust bundle.
  resolve-critique    Resolve a repaired historical critique through a later review record.
  repair-critique-resolution-history  Attest a missing historical authority event through a new signed repair.
  drive               Continue the canonical run through an explicit runtime adapter.
  publish-provisional-delivery-request  Build the exact provisional-delivery authorization payload.
  publish-provisional-delivery  Publish a checkpoint-bound bundle before learning closes.
  publish-delivery    Publish the terminal, learning-inclusive delivery bundle that merge-change requires.
  execute-sealed-workload  Execute one externally signed, staged provider workload.
  execute-sealed-workload-request  Emit the exact canonical authorization payload for external signing.
  pause               Pause the current run as its assignment actor.
  resume              Resume the current paused run as its assignment actor.
  release             Release the current assignment without canceling the run.
  cancel              Cancel through a signed user/operator authorization record.
  archive             Archive a terminal session through a signed authorization record.
  reclaim             Remove a clean linked worktree after learning and confirmed merge.
  doctor              Report CLI, install, Kit, Flow, and artifact compatibility.

Add --explain to any verb to print the exact accepted shape of its JSON flags, with examples.

Use the isolated exact-package command emitted by workflow status and doctor in automation.`);
}


// ─── Per-verb help, derived from the enforcing option sets (#1292 / #1290) ───────────────────
//
// One table, two consumers. Each verb's `options` set here is the SAME object its
// assertOnlyFlags call enforces — the rejection path and the help path cannot disagree, because
// there is nothing to disagree about. Verbs whose options are `null` have no allowlist today;
// they get summary-only help rather than a freshly invented allowlist, because a new allowlist
// is a new refusal and slice 1 changes no verb behaviour. (Their option metadata arrives with
// the preflight work in #1293/#1294.) Summaries are the human-authored lines from usage(),
// verbatim — never generated from flag names, which would be a label nothing derives.
//
// A drift test (workflow-help.test.mjs) binds this table to the dispatcher the same way
// workflow-sidecar-help.test.mjs binds COMMAND_DESCRIPTIONS to the sidecar's switch.
type VerbSpec = { summary: string; options: Set<string> | null; enforcement: "workflow" | "builder-run" | null };
// The public dispatcher strips these before forwarding to builderRun, so they are accepted
// end-to-end on every forwarded verb in addition to the action's own builderRun allowlist.
// `json` is deliberately NOT advertised here although the dispatcher accepts and strips it:
// builderRun emits JSON unconditionally, so the flag has no effect on these verbs, and help
// that lists a no-op option overstates the contract (review round 2).
const FORWARDED_PUBLIC_FLAGS = ["artifact-root", "session-dir"] as const;
function forwardedVerbOptions(action: string): Set<string> {
  const flags = builderRunActionFlags()[action];
  if (!flags) throw new Error(`no builderRun allowlist for forwarded action ${action}`);
  return new Set<string>([...FORWARDED_PUBLIC_FLAGS, ...flags]);
}
let _verbSpecsCache: Map<string, VerbSpec> | null = null;
function verbSpecs(): Map<string, VerbSpec> {
  if (_verbSpecsCache === null) {
    _verbSpecsCache = new Map<string, VerbSpec>([
    ["start", { summary: 'Start or resume a workflow for a Work Item.', options: new Set<string>(["flow", "work-item", "task-slug", "artifact-root", "source-request", "summary", "title", "criterion", "assignment-provider", "effective-state-json", "source-head"]), enforcement: "workflow" }],
    ["status", { summary: 'Show the current canonical run and projected next action.', options: null, enforcement: null }],
    ["evidence-request", { summary: 'Emit an exact host-recovery evidence authorization for external signing.', options: EVIDENCE_FLAGS, enforcement: "workflow" }],
    ["evidence", { summary: 'Record evidence for the current Flow gate and synchronize it.', options: EVIDENCE_FLAGS, enforcement: "workflow" }],
    ["reseal-verification-evidence-request", { summary: 'Build the exact staged verification-evidence authorization payload.', options: new Set<string>(["artifact-root", "session-dir", "json", "expectation", "status", "summary", "route-reason", "evidence-ref-json", "criterion-json", "accepted-gap-reason", "waived-by", "command", "expires-in-hours"]), enforcement: "workflow" }],
    ["reseal-verification-evidence", { summary: 'Atomically publish a signed staged verification-evidence candidate.', options: new Set<string>(["artifact-root", "session-dir", "json", "authorization-file"]), enforcement: "workflow" }],
    ["recover-exact-current-completion-request", { summary: 'Build the exact completion-recovery authorization payload.', options: new Set<string>(["artifact-root", "session-dir", "json", "expires-in-hours"]), enforcement: "workflow" }],
    ["recover-exact-current-completion", { summary: 'Refresh stale same-run lifecycle authority without changing evidence or history.', options: new Set<string>(["artifact-root", "session-dir", "json", "authorization-file"]), enforcement: "workflow" }],
    ["critique", { summary: 'Record review critique directly into the current trust bundle.', options: new Set<string>(["artifact-root", "session-dir", "json", "id", "verdict", "summary", "artifact-ref", "finding-json", "lane-json"]), enforcement: "workflow" }],
    ["resolve-critique-request", { summary: 'Build the exact critique-resolution authorization payload.', options: new Set<string>(["artifact-root", "session-dir", "json", "prior-record-id", "resolving-record-id", "expires-in-hours"]), enforcement: "workflow" }],
    ["resolve-critique", { summary: 'Resolve a repaired historical critique through a later review record.', options: new Set<string>(["artifact-root", "session-dir", "json", "prior-record-id", "resolving-record-id", "authorization-file"]), enforcement: "workflow" }],
    ["repair-critique-resolution-history-request", { summary: 'Build the exact resolution-history repair authorization payload.', options: new Set<string>(["artifact-root", "session-dir", "json", "prior-record-id", "resolving-record-id", "expires-in-hours"]), enforcement: "workflow" }],
    ["repair-critique-resolution-history", { summary: 'Attest a missing historical authority event through a new signed repair.', options: new Set<string>(["artifact-root", "session-dir", "json", "prior-record-id", "resolving-record-id", "authorization-file"]), enforcement: "workflow" }],
    ["drive", { summary: 'Continue the canonical run through an explicit runtime adapter.', options: new Set<string>(["artifact-root", "session-dir", "json", "adapter-command-file", "evidence-signing-key-file", "evidence-checkpoint-dir", "max-turns", "turn-timeout-ms", "barrier-wait-ms", "barrier-poll-ms", "context-policy"]), enforcement: "workflow" }],
    ["publish-provisional-delivery-request", { summary: 'Build the exact provisional-delivery authorization payload.', options: new Set<string>(["artifact-root", "session-dir", "expires-in-hours"]), enforcement: "workflow" }],
    ["publish-provisional-delivery", { summary: 'Publish a checkpoint-bound bundle before learning closes.', options: new Set<string>(["artifact-root", "session-dir", "json", "authorization-file"]), enforcement: "workflow" }],
    ["publish-delivery", { summary: 'Publish the terminal, learning-inclusive delivery bundle that merge-change requires.', options: new Set<string>(["artifact-root", "session-dir", "json"]), enforcement: "workflow" }],
    ["execute-sealed-workload-request", { summary: 'Emit the exact canonical authorization payload for external signing.', options: new Set<string>(["artifact-root", "session-dir", "sealed-workload-file", "subject", "nonce", "expires-in-minutes", "max-staged-bytes", "max-runtime-ms", "max-output-bytes", "max-provider-calls", "max-cost-microusd", "max-tokens"]), enforcement: "workflow" }],
    ["execute-sealed-workload", { summary: 'Execute one externally signed, staged provider workload.', options: new Set<string>(["artifact-root", "session-dir", "json", "authorization-file", "sealed-workload-file"]), enforcement: "workflow" }],
    ["pause", { summary: 'Pause the current run as its assignment actor.', options: forwardedVerbOptions("pause"), enforcement: "builder-run" }],
    ["resume", { summary: 'Resume the current paused run as its assignment actor.', options: forwardedVerbOptions("resume"), enforcement: "builder-run" }],
    ["release", { summary: 'Release the current assignment without canceling the run.', options: forwardedVerbOptions("release-assignment"), enforcement: "builder-run" }],
    ["cancel", { summary: 'Cancel through a signed user/operator authorization record.', options: forwardedVerbOptions("cancel"), enforcement: "builder-run" }],
    ["archive", { summary: 'Archive a terminal session through a signed authorization record.', options: forwardedVerbOptions("archive"), enforcement: "builder-run" }],
    ["reclaim", { summary: 'Remove a clean linked worktree after learning and confirmed merge.', options: forwardedVerbOptions("reclaim"), enforcement: "builder-run" }],
    ["doctor", { summary: 'Report CLI, install, Kit, Flow, and artifact compatibility.', options: null, enforcement: null }],
    ]);
  }
  return _verbSpecsCache;
}
/**
 * Read-only projection for tests and tooling. The live map is deliberately NOT exported: its
 * Sets are the very objects assertOnlyFlags enforces, so an exported reference would let any
 * same-process importer widen an allowlist and silently weaken enforcement (independent review
 * probed exactly that and watched the injected option survive into the next enforcement call).
 * Copies out, never references.
 */
export function verbSpecsSnapshot(): ReadonlyArray<{ verb: string; summary: string; options: string[] | null; enforcement: "workflow" | "builder-run" | null }> {
  return [...verbSpecs().entries()].map(([verb, spec]) => ({
    verb,
    summary: spec.summary,
    options: spec.options ? [...spec.options].sort() : null,
    enforcement: spec.enforcement,
  }));
}
function verbSpecOptions(verb: string): Set<string> {
  const spec = verbSpecs().get(verb);
  if (!spec || spec.options === null) throw new Error(`no declared option set for workflow ${verb}`);
  return spec.options;
}
// ─── `--explain`: the accepted JSON shapes, derived from the enforcing constants (#1358) ────────
//
// Nine of a live run's CLI round-trips were spent learning shapes the kit already held as data.
// This prints them. A verb explains a JSON flag IFF its own enforcing option set accepts that
// flag, and the shape text comes from `publicJsonFlagShapes()` — the same constants the sidecar
// validators refuse from — so `--explain` cannot advertise a flag the verb rejects, nor a shape
// the validator does not enforce. workflow-explain.test.mjs binds both directions executably.
type JsonFlagShape = ReturnType<typeof publicJsonFlagShapes>[string];
/**
 * Round-2 MEDIUM: the verbs' own parameter tables already declared `required`, `allowed_values`,
 * `repeatable` and `required_when`, and nothing read them — so a caller learned the flags one
 * refusal at a time before the payload was even parsed. `--explain` prints them and
 * `parameterViolations` enforces them, from the one declaration.
 */
const VERB_PARAMETERS: Record<string, readonly ParameterSpec[]> = {
  critique: WORKFLOW_CRITIQUE_PARAMETERS,
  evidence: WORKFLOW_EVIDENCE_PARAMETERS,
};
export type ExplainSpec = {
  verb: string;
  summary: string;
  parameters: ParameterSpec[];
  json_flags: JsonFlagShape[];
  /** Shapes nested INSIDE an accepted flag's payload. Never advertised as flags: `workflow
   *  critique` embeds evidence refs in `--lane-json` but rejects `--evidence-ref-json` itself. */
  referenced_shapes: { name: string; shape: JsonFlagShape }[];
  preconditions: string[];
};
/**
 * State-level requirements that are knowable before any payload is parsed. Stating them here is
 * the #1359 "surface preconditions up front" half: the live run discovered the clean-critique
 * requirement at invocation 8, after four shape round-trips.
 */
const VERB_PRECONDITIONS: Record<string, string[]> = {
  evidence: [
    "a passing tests-evidence claim requires a current clean critique first — record one with `workflow critique` from a separate reviewer runtime session, not a relabelled implementation process",
    "a passing tests-evidence claim requires captured clean Git provenance — the working tree must be clean at record time",
    "each --command must resolve through a known test/check/verify/eval runner and must reconcile against the CI manifest",
  ],
  critique: [
    "the run's current step must be one whose declaring kit binds an expectation to the workflow.critique interface",
    "the reviewer identity must be distinct from the implementation actor, and a passing critique needs the reviewer assurance the kit declares (Builder: runtime-derived, so a FLOW_AGENTS_ACTOR override does not qualify)",
  ],
};
export function explainSpec(verb: string): ExplainSpec {
  const spec = verbSpecs().get(verb);
  const options = spec?.options;
  const shapes = publicJsonFlagShapes();
  const accepted = Object.entries(shapes).filter(([flag]) => options?.has(flag) === true);
  const embedded = new Set(accepted.flatMap(([, shape]) => shape.embeds).filter((key) => options?.has(key) !== true));
  return {
    verb,
    summary: spec?.summary ?? "",
    parameters: [...(VERB_PARAMETERS[verb] ?? [])].map((parameter) => ({ ...parameter })),
    json_flags: accepted.map(([, shape]) => shape),
    referenced_shapes: [...embedded].filter((key) => shapes[key]).map((key) => ({ name: `evidence_refs[] entry (the ${shapes[key]!.flag} shape; this verb does not accept that flag directly)`, shape: shapes[key]! })),
    preconditions: VERB_PRECONDITIONS[verb] ?? [],
  };
}
function renderShape(heading: string, shape: JsonFlagShape, renderExample: (example: Record<string, unknown>) => string, description = shape.description): void {
  console.log(`\n${heading}`);
  console.log(`  ${description}`);
  console.log(`  Accepted fields: ${shape.fields.join(", ")}`);
  // Round-1 review byte-checked the old header and found it false for 9 of 26 rules: the refusal
  // prefixes the body with the offending object's label. The header now says exactly that, and
  // every line below IS a body the collectors emit (workflow-explain.test.mjs asserts set-equality
  // over a generated corpus, so a rule that is not emitted cannot be printed and vice versa).
  console.log(`  Rules — a refusal is "<label> <rule>", where <label> names the offending object:`);
  for (const rule of shape.rules) {
    const note = rule.enforced_by === "object-shape" ? "" : `  [${rule.enforced_by}]`;
    console.log(`    - ${rule.body}${note}`);
  }
  console.log(`  Accepted examples:`);
  for (const example of shape.examples) console.log(`    ${renderExample(example)}`);
}
function renderVerbExplain(verb: string, asJson: boolean): void {
  const spec = explainSpec(verb);
  if (asJson) {
    console.log(JSON.stringify(spec, null, 2));
    return;
  }
  console.log(`Accepted input shapes for: flow-agents workflow ${verb}`);
  if (spec.summary) console.log(`\n${spec.summary}`);
  if (spec.json_flags.length === 0) {
    console.log(`\nThis verb accepts no structured JSON flags. Run \`flow-agents workflow ${verb} --help\` for its options.`);
  }
  if (spec.parameters.length > 0) {
    console.log(`\nFlags (refused together in one pass, before any payload is parsed):`);
    for (const parameter of spec.parameters) {
      const notes: string[] = [];
      if (parameter.required) notes.push(parameter.repeatable ? "required, repeatable" : "required");
      else if (parameter.repeatable) notes.push("optional, repeatable");
      else notes.push("optional");
      if (parameter.allowed_values) notes.push(`one of: ${parameter.allowed_values.join(", ")}`);
      if (parameter.required_when) {
        const other = spec.parameters.find((candidate) => candidate.name === parameter.required_when!.parameter);
        notes.push(`required when ${other?.flag ?? parameter.required_when.parameter} is ${parameter.required_when.equals}`);
      }
      console.log(`  ${parameter.flag}  (${notes.join("; ")})`);
    }
  }
  for (const shape of spec.json_flags) renderShape(shape.flag, shape, (example) => `${shape.flag} ${JSON.stringify(JSON.stringify(example))}`);
  for (const referenced of spec.referenced_shapes) {
    renderShape(referenced.name, referenced.shape, (example) => JSON.stringify(example), "One structured evidence reference, nested in the payload above.");
  }
  if (spec.preconditions.length > 0) {
    console.log(`\nPreconditions checked before the payload is accepted:`);
    for (const precondition of spec.preconditions) console.log(`  - ${precondition}`);
  }
  console.log(`\nRun \`flow-agents workflow ${verb} --help\` for the full option list, or add --json for machine-readable shapes.`);
}
function renderVerbHelp(verb: string, asJson: boolean): void {
  const spec = verbSpecs().get(verb);
  const summary = spec?.summary ?? "";
  const options = spec?.options ? [...spec.options].sort() : null;
  if (asJson) {
    console.log(JSON.stringify({ verb, summary, options }, null, 2));
    return;
  }
  console.log(`Usage: flow-agents workflow ${verb} [options]`);
  if (summary) console.log(`\n${summary}`);
  if (options) {
    console.log(`\nOptions:`);
    for (const option of options) console.log(`  --${option}`);
  } else {
    console.log(`\nOptions: not yet declared for this verb (see kontourai/flow-agents#1293, #1294); run \`flow-agents workflow\` for the verb list.`);
  }
  if (explainSpec(verb).json_flags.length > 0) {
    console.log(`\nRun \`flow-agents workflow ${verb} --explain\` for the accepted shape of each JSON flag, with examples.`);
  }
}

export async function main(argv: string[]): Promise<number> {
  const parsed = parseArgs(argv);
  const verb = parsed.positionals[0];
  if (verb === "help" && parsed.positionals[1] && (PUBLIC_VERBS as readonly string[]).includes(parsed.positionals[1])) {
    renderVerbHelp(parsed.positionals[1], flagBool(parsed.flags, "json"));
    return 0;
  }
  if (!verb || verb === "help" || verb === "--help" || verb === "-h") {
    usage();
    return 0;
  }
  if (!(PUBLIC_VERBS as readonly string[]).includes(verb)) {
    console.error(`Unknown workflow verb: ${verb}`);
    usage();
    return 64;
  }
  // Help is intercepted BEFORE any verb action — before session-pointer resolution, before any
  // artifact I/O. Presence of the flag is the signal (not flagBool): `--help <word>` would parse
  // as a valued flag, and a documentation request must never fall through to verb execution — on
  // a mutating verb that fall-through is an attempted mutation (#1290, #1292). `-h` never reaches
  // flags (parseArgs only consumes `--`-prefixed arguments), so it is checked as a positional.
  if (parsed.flags["help"] !== undefined || parsed.positionals.includes("-h")) {
    renderVerbHelp(verb, flagBool(parsed.flags, "json"));
    return 0;
  }
  // `--explain` is a documentation request with the same no-mutation contract as `--help`, and is
  // intercepted at the same point for the same reason (#1290/#1292): a request for the accepted
  // shape must never fall through to a mutating verb. Presence is the signal, not flagBool.
  if (parsed.flags["explain"] !== undefined) {
    renderVerbExplain(verb, flagBool(parsed.flags, "json"));
    return 0;
  }
  if (verb === "start") return start(argv.slice(1));
  if (verb === "doctor") return doctor(argv.slice(1));

  const sessionDir = resolveSessionDir(parsed.flags);
  if (verb === "status") return status(sessionDir, flagBool(parsed.flags, "json"));
  if (verb === "evidence-request") return evidenceRequest(sessionDir, argv.slice(1));
  if (verb === "evidence") return evidence(sessionDir, argv.slice(1), flagBool(parsed.flags, "json"));
  if (verb === "reseal-verification-evidence-request") return resealVerificationEvidenceRequest(sessionDir, argv.slice(1));
  if (verb === "reseal-verification-evidence") return resealVerificationEvidence(sessionDir, argv.slice(1), flagBool(parsed.flags, "json"));
  if (verb === "recover-exact-current-completion-request") return recoverExactCurrentCompletionRequest(sessionDir, argv.slice(1));
  if (verb === "recover-exact-current-completion") return recoverExactCurrentCompletion(sessionDir, argv.slice(1), flagBool(parsed.flags, "json"));
  if (verb === "critique") return critique(sessionDir, argv.slice(1), flagBool(parsed.flags, "json"));
  if (verb === "resolve-critique-request") return resolveCritiqueRequest(sessionDir, argv.slice(1));
  if (verb === "resolve-critique") return resolveCritique(sessionDir, argv.slice(1), flagBool(parsed.flags, "json"));
  if (verb === "repair-critique-resolution-history-request") return repairCritiqueResolutionHistoryRequest(sessionDir, argv.slice(1));
  if (verb === "repair-critique-resolution-history") return repairCritiqueResolutionHistory(sessionDir, argv.slice(1), flagBool(parsed.flags, "json"));
  if (verb === "drive") return drive(sessionDir, argv.slice(1), flagBool(parsed.flags, "json"));
  if (verb === "publish-provisional-delivery-request") return provisionalDeliveryAuthorizationRequest(sessionDir, argv.slice(1));
  if (verb === "publish-delivery") {
    assertOnlyFlags(parsed.flags, verbSpecOptions("publish-delivery"), "workflow publish-delivery");
    return publishDeliveryFromPublicWorkflow(sessionDir, flagBool(parsed.flags, "json"), "terminal");
  }
  if (verb === "publish-provisional-delivery") {
    assertOnlyFlags(parsed.flags, verbSpecOptions("publish-provisional-delivery"), "workflow publish-provisional-delivery");
    const authorizationFile = flagString(parsed.flags, "authorization-file");
    if (!authorizationFile) throw new Error("workflow publish-provisional-delivery requires --authorization-file <signed authority>");
    return publishDeliveryFromPublicWorkflow(sessionDir, flagBool(parsed.flags, "json"), "provisional", authorizationFile);
  }
  if (verb === "execute-sealed-workload-request") return executeSealedWorkloadRequest(sessionDir, argv.slice(1));
  if (verb === "execute-sealed-workload") return executeSealedWorkload(sessionDir, argv.slice(1), flagBool(parsed.flags, "json"));

  const forwarded = stripPublicFlags(argv.slice(1), new Set(["artifact-root", "session-dir", "json"]));
  if (verb === "release" && !flagString(parsed.flags, "reason")) throw new Error("workflow release requires --reason <text>");
  return builderRun([verb === "release" ? "release-assignment" : verb, "--session-dir", sessionDir, ...forwarded]);
}

export function executeSealedWorkloadRequest(sessionDir: string, argv: string[]): number {
  const parsed = parseArgs(argv);
  assertOnlyFlags(parsed.flags, verbSpecOptions("execute-sealed-workload-request"), "workflow execute-sealed-workload-request");
  const workloadFile = flagString(parsed.flags, "sealed-workload-file"); const explicitSubject = flagString(parsed.flags, "subject");
  if (!workloadFile) throw new Error("workflow execute-sealed-workload-request requires --sealed-workload-file");
  const workload = fs.readFileSync(workloadFile); if (workload.length > 1024 * 1024) throw new Error("sealed workload request exceeds 1MiB");
  const minutes = Number(flagString(parsed.flags, "expires-in-minutes") ?? "5");
  if (!Number.isFinite(minutes) || minutes <= 0 || minutes > 60) throw new Error("--expires-in-minutes must be between 0 and 60");
  const issuedAt = new Date(); const bound = readBoundSession(sessionDir);
  const state = readJsonFile(path.join(sessionDir, "state.json"), "sealed workload session state");
  const derivedSubject = Array.isArray(state.work_item_refs) && state.work_item_refs.length === 1 && typeof state.work_item_refs[0] === "string" ? state.work_item_refs[0] : null;
  if (!derivedSubject || !derivedSubject) throw new Error("workflow execute-sealed-workload-request requires a canonical one-work-item session");
  if (explicitSubject && explicitSubject !== derivedSubject) throw new Error("workflow execute-sealed-workload-request --subject does not match the canonical session subject");
  // Explicit finite budgets are mandatory: the command must never silently
  // grant a controller the coordinator maxima.
  const budgetNames = ["max-staged-bytes", "max-runtime-ms", "max-output-bytes", "max-provider-calls", "max-cost-microusd", "max-tokens"];
  for (const name of budgetNames) if (!flagString(parsed.flags, name)) throw new Error(`workflow execute-sealed-workload-request requires --${name}`);
  const authorization = buildUnsignedSealedWorkloadAuthorization({ projectRoot: bound.projectRoot, runId: path.basename(sessionDir), subject: derivedSubject,
    workloadSha256: createHash("sha256").update(workload).digest("hex"), nonce: flagString(parsed.flags, "nonce") ?? `sealed-${randomBytes(16).toString("hex")}`,
    issuedAt: issuedAt.toISOString(), expiresAt: new Date(issuedAt.getTime() + minutes * 60_000).toISOString(),
    maxStagedBytes: Number(flagString(parsed.flags, "max-staged-bytes")), maxRuntimeMs: Number(flagString(parsed.flags, "max-runtime-ms")), maxOutputBytes: Number(flagString(parsed.flags, "max-output-bytes")), maxProviderCalls: Number(flagString(parsed.flags, "max-provider-calls")), maxCostMicrousd: Number(flagString(parsed.flags, "max-cost-microusd")), maxTokens: Number(flagString(parsed.flags, "max-tokens")) });
  // Emit the exact compact bytes covered by Ed25519 alongside the readable
  // object. External signers must sign signing_payload verbatim; pretty JSON
  // is presentation only and is never the signature contract.
  console.log(JSON.stringify({ authorization, signing_payload: canonicalJson(authorization) }, null, 2)); return 0;
}

export async function executeSealedWorkload(sessionDir: string, argv: string[], json: boolean): Promise<number> {
  const parsed = parseArgs(argv);
  assertOnlyFlags(parsed.flags, verbSpecOptions("execute-sealed-workload"), "workflow execute-sealed-workload");
  const authorizationFile = flagString(parsed.flags, "authorization-file");
  const sealedWorkloadFile = flagString(parsed.flags, "sealed-workload-file");
  if (!authorizationFile || !sealedWorkloadFile) throw new Error("workflow execute-sealed-workload requires --authorization-file and --sealed-workload-file");
  const request = buildUnsignedSealedExecutionRequest({ projectRoot: readBoundSession(sessionDir).projectRoot, sessionDir, authorizationFile, sealedWorkloadFile });
  // Bind the invocation to the exact authorization the public caller saw;
  // completion verification rejects a helper result for any substituted file.
  const authorization = readJsonFile(authorizationFile, "sealed execution authorization");
  const requestSha256 = lifecycleAuthorityResultDigest(request);
  const authorizationSha256 = lifecycleAuthorityResultDigest(authorization);
  const result = await invokeExternalSealedLifecycleAuthority(request);
  if (!result.safe_result) throw new Error("workflow execute-sealed-workload received no safe result");
  verifySealedExecutionCompletion(result.completion, {
    runId: result.run_id,
    requestSha256,
    authorizationSha256,
    safeResult: result.safe_result,
  });
  const output = { action: request.action, run_id: result.run_id, operation_status: result.operation_status, completion: result.completion, safe_result: result.safe_result };
  console.log(json ? JSON.stringify(output) : JSON.stringify(output, null, 2));
  return 0;
}

type DeliveryPublicationKind = "provisional" | "terminal";
type ProvisionalDeliveryAuthority = {
  invoke: (request: Parameters<typeof invokeExternalLifecycleAuthority>[0]) =>
    ReturnType<typeof invokeExternalLifecycleAuthority> | Promise<ReturnType<typeof invokeExternalLifecycleAuthority>>;
  verifyCompletion: ProvisionalCompletionVerifier;
};

const PRODUCTION_PROVISIONAL_DELIVERY_AUTHORITY: ProvisionalDeliveryAuthority = {
  invoke: invokeExternalLifecycleAuthority,
  verifyCompletion: verifyProvisionalDeliveryLifecycleCompletion,
};

function provisionalAuthorizationHours(flags: Record<string, string | boolean | string[]>): number {
  assertOnlyFlags(flags, verbSpecOptions("publish-provisional-delivery-request"), "workflow publish-provisional-delivery-request");
  const hours = Number(flagString(flags, "expires-in-hours") ?? "1");
  if (!Number.isFinite(hours) || hours <= 0 || hours > 24) throw new Error("publish-provisional-delivery-request --expires-in-hours must be between 0 and 24");
  return hours;
}

export async function provisionalDeliveryAuthorizationRequest(sessionDir: string, argv: string[]): Promise<number> {
  const parsed = parseArgs(argv);
  const hours = provisionalAuthorizationHours(parsed.flags);
  const { projectRoot, slug, sidecar } = readBoundSession(sessionDir);
  const result = await withSubjectLock(path.dirname(sessionDir), slug, async () => {
    const caller = assertOrdinaryMatchingAssignmentActor(sessionDir, slug);
    recoverProvisionalDeliveryTransaction(sessionDir, projectRoot, slug);
    const inspected = await inspectBuilderFlowSession({ sessionDir });
    assertProvisionalDeliveryPermitted(inspected);
    // #1336: the declared property, not the flow's name — the run must be held at the gate that
    // refuses to advance without current verification, which is exactly what this authorization
    // unblocks. `assertDeliveryPublicationEligibility` asks the same question at publication.
    const turnstileGate = inspected.run.state.status === "active" ? currentFreshnessTurnstileGate(inspected) : null;
    if (!turnstileGate) {
      throw new Error(`provisional delivery authorization requires an active canonical run held at a single gate declaring requires_current_verification; ${inspected.run.definitionId} is ${inspected.run.state.status} at ${inspected.run.state.current_step}`);
    }
    assertCurrentVerifiedWorkspaceEvidence(sessionDir);
    const workspace = provisionalSourceSnapshot(projectRoot, slug);
    const seal = await sealTrustCheckpoint(sessionDir, slug, new Date().toISOString(), "provisional", "ci-readiness", projectRoot);
    if (!seal) throw new Error("provisional delivery authorization could not seal the current trust bundle");
    validateFreshCheckpointSeal(sessionDir, seal);
    assertCurrentVerifiedWorkspaceEvidence(sessionDir);
    if (!isDeepStrictEqual(workspace, provisionalSourceSnapshot(projectRoot, slug))) throw new Error("provisional delivery authorization workspace changed while sealing");
    const checkpoint = readJsonFile(path.join(sessionDir, "trust.checkpoint.json"), "provisional delivery checkpoint");
    const gates = [turnstileGate];
    const assignment = readLocalAssignmentStatus(path.dirname(sessionDir), slug).record;
    if (!assignment || assignment.status !== "claimed" || assignment.actor_key !== caller.actorKey || !assignment.claimed_at) throw new Error("provisional delivery authorization requires the current assignment generation");
    const workItems = Array.isArray(sidecar.work_item_refs) ? sidecar.work_item_refs.filter((value): value is string => typeof value === "string") : [];
    if (workItems.length !== 1 || assignment.work_item_ref !== workItems[0]) throw new Error("provisional delivery authorization requires one assignment-bound Work Item");
    const providerObservationPath = path.join(sessionDir, "publish-change.result.json");
    const providerObservation = readJsonFile(providerObservationPath, "authenticated publish-change result");
    const changeRef = providerObservation.change_ref && typeof providerObservation.change_ref === "object" && !Array.isArray(providerObservation.change_ref)
      ? providerObservation.change_ref as JsonRecord : null;
    if (!changeRef || !/^[a-f0-9]{40}$/.test(String(changeRef.head_sha)) || typeof changeRef.provider_record_id !== "string" || !changeRef.provider_record_id
      || changeRef.head_sha !== checkpoint.commit_sha || changeRef.head_sha !== workspace.head_sha) {
      throw new Error("provisional delivery authorization requires the authenticated provider observation for the exact published head");
    }
    const companionNames = ["trust.bundle", "trust.checkpoint.json", "trust.checkpoint.attestation.json", seal.status === "signed" ? "trust.checkpoint.sig.json" : "trust.checkpoint.intoto.json"];
    const companions = companionNames.sort().map((name) => ({ path: name, sha256: sha256File(path.join(sessionDir, name)) }));
    const requestedAt = new Date();
    return buildUnsignedProvisionalDeliveryAuthorization({
      project_root: projectRoot, run_id: slug, subject: workItems[0], work_item: workItems[0], assignment_actor_key: caller.actorKey,
      assignment_generation: assignment.claimed_at, published_head_sha: String(changeRef.head_sha), provider_record_id: String(changeRef.provider_record_id),
      provider_observation_sha256: sha256File(providerObservationPath),
      flow_definition_id: inspected.run.definitionId, flow_definition_version: inspected.run.definitionVersion,
      flow_definition_digest: definitionDigest(inspected.run.definition), flow_run_head: flowRunHead(inspected.run.state), flow_gate_id: gates[0]!.id as string,
      flow_gate_visit: new Date(currentGateVisit(inspected.run.state, inspected.run.state.current_step).enteredAt).toISOString(), workspace_snapshot: workspace,
      checkpoint_slug: slug, checkpoint_commit_sha: String(checkpoint.commit_sha), checkpoint_sha256: sha256File(path.join(sessionDir, "trust.checkpoint.json")),
      bundle_sha256: sha256File(path.join(sessionDir, "trust.bundle")), attestation_sha256: sha256File(path.join(sessionDir, "trust.checkpoint.attestation.json")), companions,
      nonce: randomBytes(16).toString("hex"), requested_at: requestedAt.toISOString(), expires_at: new Date(requestedAt.getTime() + hours * 3_600_000).toISOString(),
    });
  });
  console.log(JSON.stringify({ authorization: result.unsigned, signing_payload: result.signingPayload }));
  return 0;
}

/**
 * The gate the run's cursor sits on, when it declares the freshness turnstile that provisional
 * delivery exists to satisfy (`requires_current_verification`). Null otherwise.
 *
 * #1336: this replaces `current_step === "merge-ready-ci"` on a flow named `builder.build`. That
 * pair is a proxy for the declared property — the run is held at a gate that will not advance until
 * current verification evidence exists for the published workspace (see
 * `gateAdvancementFreshnessSatisfied`). Asking the definition removes the proxy, and a kit-declared
 * flow that keeps that gate keeps the verb.
 */
function currentFreshnessTurnstileGate(inspected: Awaited<ReturnType<typeof inspectBuilderFlowSession>>): JsonRecord | null {
  const gates = openGates(inspected.run.definition, inspected.run.state) as JsonRecord[];
  // The "exactly one current gate" invariant the request path asserted separately is kept here,
  // not merely implied: a step that somehow opened two gates must refuse rather than have the
  // turnstile picked out of the pair.
  if (gates.length !== 1 || typeof gates[0]?.id !== "string") return null;
  return gates[0]!.requires_current_verification === true ? gates[0]! : null;
}

/**
 * #1415 slice 2: a run pinned to a source head is verified, reviewed, and merged at exactly that
 * commit, so nothing may be committed on top of it before CI readiness. Provisional delivery adds
 * exactly such a commit, so it is refused; CI readiness is recorded at the pinned head instead, and
 * the run's only delivery commit is the terminal one merge-change merges.
 */
function assertProvisionalDeliveryPermitted(inspected: Awaited<ReturnType<typeof inspectBuilderFlowSession>>): void {
  const sourceHead = pinnedRunSourceHead(inspected.run.startDefinition, inspected.run.state);
  if (sourceHead !== null) {
    throw new Error(`provisional delivery is refused for ${inspected.run.definitionId} runs: the run is pinned to source head ${sourceHead}, and a provisional delivery commit would move the pull request head off it. Record CI readiness at the pinned head; workflow publish-delivery runs once the run completes`);
  }
}

function assertDeliveryPublicationEligibility(inspected: Awaited<ReturnType<typeof inspectBuilderFlowSession>>, kind: DeliveryPublicationKind): void {
  if (kind === "provisional") assertProvisionalDeliveryPermitted(inspected);
  // A run reaches "completed" only by PASSING the gate on a step whose `next` is null, so the
  // status is the derivation; the old step-name list was a restatement of it for one flow.
  const completed = inspected.run.state.status === "completed";
  const provisionalReady = inspected.run.state.status === "active" && currentFreshnessTurnstileGate(inspected) !== null;
  if (kind === "provisional" && !provisionalReady) {
    throw new Error(`workflow publish-provisional-delivery requires the canonical ${inspected.run.definitionId} run to be active at a gate declaring requires_current_verification after a pull request is opened; it is at ${inspected.run.state.current_step} (${inspected.run.state.status}) and cannot stand in for release readiness or terminal delivery`);
  }
  if (kind === "terminal" && !completed) {
    throw new Error(`workflow publish-delivery requires a completed canonical ${inspected.run.definitionId} run after passing learning; partial or active sessions (this one is ${inspected.run.state.status} at ${inspected.run.state.current_step}) cannot publish terminal delivery evidence`);
  }
}
function deliveryWorkspaceCapture(
  sessionDir: string,
  projectRoot: string,
  slug: string,
  kind: DeliveryPublicationKind,
  authority: ProvisionalDeliveryAuthority,
): () => JsonRecord {
  return kind === "provisional"
    ? () => (assertCurrentVerifiedWorkspaceEvidence(sessionDir), provisionalSourceSnapshot(projectRoot, slug))
    : () => assertTerminalDeliveryWorkspaceEvidenceWithAuthorityVerifier(sessionDir, projectRoot, slug, authority.verifyCompletion);
}
async function prepareDeliveryPublication(
  sessionDir: string,
  projectRoot: string,
  slug: string,
  kind: DeliveryPublicationKind,
  authorizationFile: string | undefined,
  authority: ProvisionalDeliveryAuthority,
) {
  const captureVerifiedWorkspace = deliveryWorkspaceCapture(sessionDir, projectRoot, slug, kind, authority);
  const verifiedWorkspace = captureVerifiedWorkspace();
  const guardedSeal = kind === "provisional" && authorizationFile
    ? { snapshot: captureVerifiedWorkspace(), result: existingCheckpointSeal(sessionDir) }
    : await withStableDeliverySnapshot(captureVerifiedWorkspace, () => sealTrustCheckpoint(
        sessionDir, slug, new Date().toISOString(),
        kind === "provisional" ? "provisional" : "delivered",
        kind === "provisional" ? "ci-readiness" : "release", projectRoot,
      ));
  if (!guardedSeal.result) throw new Error("workflow publish-delivery could not emit a fresh checkpoint attestation for the current trust bundle");
  validateFreshCheckpointSeal(sessionDir, guardedSeal.result);
  const checkpoint = readJsonFile(path.join(sessionDir, "trust.checkpoint.json"), "workflow trust checkpoint");
  const headSha = String(execTrustedGitSync(projectRoot, ["rev-parse", "HEAD"])).trim();
  if (checkpoint.commit_sha !== headSha) throw new Error("workflow publish-delivery requires a checkpoint sealed against the derived project root's current HEAD");
  if (!isDeepStrictEqual(guardedSeal.snapshot, captureVerifiedWorkspace())) throw new Error("workflow publish-delivery source snapshot changed while sealing; re-run canonical review and verification");
  assertOrdinaryMatchingAssignmentActor(sessionDir, slug);
  const ownedDeliveryRoot = `delivery/${slug}`;
  const sourceSnapshot = captureReviewWorkspaceSnapshot(projectRoot, [], [ownedDeliveryRoot]);
  if (!isDeepStrictEqual(guardedSeal.snapshot, captureVerifiedWorkspace())) throw new Error("workflow publish-delivery source snapshot changed before copying delivery evidence; re-run canonical review and verification");
  return { verifiedWorkspace, ownedDeliveryRoot, sourceSnapshot };
}
async function publishPreparedDelivery(
  sessionDir: string,
  projectRoot: string,
  slug: string,
  kind: DeliveryPublicationKind,
  authorizationFile: string | undefined,
  authority: ProvisionalDeliveryAuthority,
  prepared: Awaited<ReturnType<typeof prepareDeliveryPublication>>,
) {
  const deliveryBundle = path.join(projectRoot, "delivery", slug, "trust.bundle");
  const deliveryCheckpoint = path.join(projectRoot, "delivery", slug, "trust.checkpoint.json");
  const deliveryAttestation = path.join(projectRoot, "delivery", slug, "trust.checkpoint.attestation.json");
  const provisionalTransaction = kind === "provisional" ? prepareProvisionalDeliveryTransaction(sessionDir, projectRoot, slug) : null;
  const transaction = stageDeliveryDestination(projectRoot, slug, sessionDir, provisionalTransaction?.backupPath);
  let provisionalRecorded = false;
  try {
    await publishDelivery(sessionDir, projectRoot);
    if (![deliveryBundle, deliveryCheckpoint, deliveryAttestation].every((file) => fs.existsSync(file))) throw new Error("workflow publish-delivery did not produce the required delivery trust bundle and checkpoint companions");
    if (!isDeepStrictEqual(prepared.sourceSnapshot, captureReviewWorkspaceSnapshot(projectRoot, [], [prepared.ownedDeliveryRoot]))) throw new Error("workflow publish-delivery source snapshot changed while copying delivery evidence; the prior delivery was restored");
    if (kind === "provisional") {
      const authorityResult = await authority.invoke({ action: "publish-provisional-delivery", project_root: projectRoot, session_dir: sessionDir, authorization_file: path.resolve(authorizationFile!) });
      writeProvisionalDeliveryRecord(sessionDir, projectRoot, slug, prepared.verifiedWorkspace, deliveryBundle, deliveryCheckpoint, deliveryAttestation, authorityResult.completion, authority.verifyCompletion);
      provisionalRecorded = true;
    }
    transaction.commit();
    provisionalTransaction?.complete();
  } catch (error) {
    if (!provisionalRecorded) {
      try { transaction.rollback(); provisionalTransaction?.abort(); }
      catch (rollbackError) {
        throw new Error(`workflow publish-provisional-delivery could not restore its unrecorded destination: ${rollbackError instanceof Error ? rollbackError.message : String(rollbackError)}`, { cause: error });
      }
    }
    throw error;
  }
  return immutableReport({ session_dir: sessionDir, delivery_bundle: deliveryBundle, delivery_checkpoint: deliveryCheckpoint, publication: kind, published: true });
}
async function publishDeliveryUnderSubjectLock(
  sessionDir: string,
  projectRoot: string,
  slug: string,
  kind: DeliveryPublicationKind,
  authorizationFile: string | undefined,
  authority: ProvisionalDeliveryAuthority,
) {
  assertOrdinaryMatchingAssignmentActor(sessionDir, slug);
  recoverProvisionalDeliveryTransaction(sessionDir, projectRoot, slug);
  if (!fs.existsSync(path.join(sessionDir, "trust.bundle"))) throw new Error("workflow publish-delivery requires a current session trust.bundle; complete the declared Builder evidence and release-readiness steps first");
  assertDeliveryPublicationEligibility(await inspectBuilderFlowSession({ sessionDir }), kind);
  const prepared = await prepareDeliveryPublication(sessionDir, projectRoot, slug, kind, authorizationFile, authority);
  return publishPreparedDelivery(sessionDir, projectRoot, slug, kind, authorizationFile, authority, prepared);
}
async function publishDeliveryFromPublicWorkflow(
  sessionDir: string,
  json: boolean,
  kind: DeliveryPublicationKind,
  authorizationFile?: string,
  authority: ProvisionalDeliveryAuthority = PRODUCTION_PROVISIONAL_DELIVERY_AUTHORITY,
): Promise<number> {
  const { projectRoot, slug } = readBoundSession(sessionDir);
  const report = await withSubjectLock(path.dirname(sessionDir), slug, () =>
    publishDeliveryUnderSubjectLock(sessionDir, projectRoot, slug, kind, authorizationFile, authority));
  if (json) console.log(JSON.stringify(report));
  else console.log(`${kind === "provisional" ? "Published provisional CI delivery trust bundle" : "Published terminal delivery trust bundle"}: ${String(report.delivery_bundle)}`);
  return 0;
}

type ProvisionalDeliveryTransaction = {
  backupPath: string | undefined;
  complete: () => void;
  abort: () => void;
};

type ProvisionalDeliveryJournal = {
  schema_version: "1.0";
  kind: "kontourai.workflow.provisional-delivery-transaction";
  session_slug: string;
  project_root: string;
  destination: string;
  backup_path?: string;
  had_destination: boolean;
  prepared_at: string;
};

function provisionalDeliveryDestination(projectRoot: string, slug: string): string {
  return path.join(projectRoot, "delivery", slug);
}

function provisionalSourceSnapshot(projectRoot: string, slug: string): JsonRecord {
  return captureReviewWorkspaceSnapshot(projectRoot, [], [`delivery/${slug}`]);
}

function provisionalDeliveryJournalPath(sessionDir: string): string {
  return path.join(sessionDir, PROVISIONAL_DELIVERY_TRANSACTION);
}

function writeDurableJson(target: string, value: unknown): void {
  const parent = path.dirname(target);
  const temporary = path.join(parent, `.${path.basename(target)}.${randomBytes(16).toString("hex")}.tmp`);
  const descriptor = fs.openSync(temporary, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL, 0o600);
  try {
    fs.writeFileSync(descriptor, `${JSON.stringify(value)}\n`);
    fs.fsyncSync(descriptor);
  } finally {
    fs.closeSync(descriptor);
  }
  fs.renameSync(temporary, target);
  const directory = fs.openSync(parent, fs.constants.O_RDONLY);
  try {
    fs.fsyncSync(directory);
  } finally {
    fs.closeSync(directory);
  }
}

function removeDurably(target: string): void {
  provisionalDeliveryDurabilityTestHooks?.beforeUnlink?.(target);
  fs.unlinkSync(target);
  fsyncDirectory(path.dirname(target));
}

function fsyncDirectory(target: string): void {
  const directory = fs.openSync(target, fs.constants.O_RDONLY);
  try {
    fs.fsyncSync(directory);
  } finally {
    fs.closeSync(directory);
  }
  provisionalDeliveryDurabilityTestHooks?.afterDirectoryFsync?.(target);
}

function fsyncDeliveryMutation(destination: string, backup?: string | null): void {
  const destinationParent = path.dirname(destination);
  if (fs.existsSync(destinationParent)) fsyncDirectory(destinationParent);
  if (backup && path.dirname(backup) !== destinationParent && fs.existsSync(path.dirname(backup))) {
    fsyncDirectory(path.dirname(backup));
  }
}

function recoveryJournal(sessionDir: string, projectRoot: string, slug: string): ProvisionalDeliveryJournal | null {
  const journalPath = provisionalDeliveryJournalPath(sessionDir);
  if (!fs.existsSync(journalPath)) return null;
  const journal = readJsonFile(journalPath, "provisional delivery transaction") as Partial<ProvisionalDeliveryJournal>;
  const destination = provisionalDeliveryDestination(projectRoot, slug);
  const backupPrefix = `${path.resolve(sessionDir)}${path.sep}.delivery-publish-backup-`;
  if (journal.schema_version !== "1.0" || journal.kind !== "kontourai.workflow.provisional-delivery-transaction"
    || journal.session_slug !== slug || journal.project_root !== projectRoot || journal.destination !== destination
    || typeof journal.had_destination !== "boolean"
    || (journal.backup_path !== undefined && (typeof journal.backup_path !== "string" || !path.resolve(journal.backup_path).startsWith(backupPrefix)))) {
    throw new Error("workflow publish-provisional-delivery found an invalid recovery journal; refuse publication until it is investigated");
  }
  return journal as ProvisionalDeliveryJournal;
}

function provisionalRecordMatchesDestination(
  sessionDir: string,
  projectRoot: string,
  slug: string,
  verifyCompletion: ProvisionalCompletionVerifier,
): boolean {
  try {
    verifyRecordedProvisionalDelivery(sessionDir, projectRoot, slug, verifyCompletion);
    return true;
  } catch {
    return false;
  }
}

export function recoverProvisionalDeliveryTransaction(sessionDir: string, projectRoot: string, slug: string): void {
  recoverProvisionalDeliveryTransactionWithAuthorityVerifier(
    sessionDir,
    projectRoot,
    slug,
    verifyProvisionalDeliveryLifecycleCompletion,
  );
}

export function recoverProvisionalDeliveryTransactionWithAuthorityVerifier(
  sessionDir: string,
  projectRoot: string,
  slug: string,
  verifyCompletion: ProvisionalCompletionVerifier,
): void {
  const journal = recoveryJournal(sessionDir, projectRoot, slug);
  if (!journal) return;
  const journalPath = provisionalDeliveryJournalPath(sessionDir);
  const destination = provisionalDeliveryDestination(projectRoot, slug);
  const backup = journal.backup_path;
  if (provisionalRecordMatchesDestination(sessionDir, projectRoot, slug, verifyCompletion)) {
    if (backup && fs.existsSync(backup)) {
      fs.rmSync(backup, { recursive: true, force: false });
      fsyncDeliveryMutation(destination, backup);
    }
    removeDurably(journalPath);
    return;
  }
  if (backup && fs.existsSync(backup)) {
    fs.rmSync(destination, { recursive: true, force: true });
    fs.renameSync(backup, destination);
    fsyncDeliveryMutation(destination, backup);
    removeDurably(journalPath);
    return;
  }
  if (!journal.had_destination) {
    fs.rmSync(destination, { recursive: true, force: true });
    fsyncDeliveryMutation(destination);
    removeDurably(journalPath);
    return;
  }
  if (fs.existsSync(destination)) {
    // The durable journal was written, but the atomic rename never happened.
    removeDurably(journalPath);
    return;
  }
  throw new Error("workflow publish-provisional-delivery found an interrupted transaction whose original destination is unavailable; refuse publication until recovery is resolved");
}

function prepareProvisionalDeliveryTransaction(sessionDir: string, projectRoot: string, slug: string): ProvisionalDeliveryTransaction {
  recoverProvisionalDeliveryTransaction(sessionDir, projectRoot, slug);
  const destination = provisionalDeliveryDestination(projectRoot, slug);
  const hadDestination = fs.existsSync(destination);
  const backupPath = hadDestination ? path.join(sessionDir, `.delivery-publish-backup-${randomBytes(16).toString("hex")}`) : undefined;
  const journal: ProvisionalDeliveryJournal = {
    schema_version: "1.0",
    kind: "kontourai.workflow.provisional-delivery-transaction",
    session_slug: slug,
    project_root: projectRoot,
    destination,
    ...(backupPath ? { backup_path: backupPath } : {}),
    had_destination: hadDestination,
    prepared_at: new Date().toISOString(),
  };
  const journalPath = provisionalDeliveryJournalPath(sessionDir);
  writeDurableJson(journalPath, journal);
  return {
    backupPath,
    complete: () => { if (fs.existsSync(journalPath)) removeDurably(journalPath); },
    abort: () => { if (fs.existsSync(journalPath)) removeDurably(journalPath); },
  };
}

function sha256File(file: string): string {
  const descriptor = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try {
    const stat = fs.fstatSync(descriptor);
    if (!stat.isFile() || stat.size > 8 * 1024 * 1024) throw new Error("must be a regular file no larger than 8 MiB");
    return createHash("sha256").update(fs.readFileSync(descriptor)).digest("hex");
  } finally {
    fs.closeSync(descriptor);
  }
}

function deliveryFileDigests(destination: string): Array<{ path: string; sha256: string }> {
  const allowed = new Set(["trust.bundle", "trust.checkpoint.json", "trust.checkpoint.attestation.json", "trust.checkpoint.intoto.json", "trust.checkpoint.sig.json"]);
  const files = fs.readdirSync(destination, { withFileTypes: true })
    .map((entry) => {
      if (!allowed.has(entry.name) || !entry.isFile()) throw new Error("workflow publish-provisional-delivery produced an unexpected delivery transport entry");
      return { path: entry.name, sha256: sha256File(path.join(destination, entry.name)) };
    })
    .sort((left, right) => left.path.localeCompare(right.path));
  const names = files.map((entry) => entry.path);
  if (!names.includes("trust.bundle") || !names.includes("trust.checkpoint.json") || !names.includes("trust.checkpoint.attestation.json")
    || names.filter((name) => name === "trust.checkpoint.intoto.json" || name === "trust.checkpoint.sig.json").length !== 1) {
    throw new Error("workflow publish-provisional-delivery requires the exact trust bundle, checkpoint, attestation, and one checkpoint companion");
  }
  return files;
}

function readProvisionalAuthorityEvent(sessionDir: string, slug: string): JsonRecord {
  const ledger = readJsonFile(path.join(sessionDir, "lifecycle-authority.provisional-delivery-events.json"), "provisional delivery authority ledger");
  if (ledger.schema_version !== "1.0" || !Array.isArray(ledger.events) || ledger.events.length === 0
    || Object.keys(ledger).sort().join(",") !== "events,schema_version") {
    throw new Error("provisional delivery authority ledger is invalid");
  }
  let predecessor = "0".repeat(64);
  for (const value of ledger.events) {
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("provisional delivery authority event is invalid");
    const event = value as JsonRecord;
    const fields = ["schema_version", "kind", "run_id", "subject", "authorization_sha256", "predecessor_hash", "signed_authorization", "event_hash"];
    if (!isDeepStrictEqual(Object.keys(event).sort(), fields.sort()) || event.schema_version !== "1.0"
      || event.kind !== "kontourai.lifecycle-authority.provisional-delivery-event" || event.run_id !== slug
      || event.predecessor_hash !== predecessor || !/^[a-f0-9]{64}$/.test(String(event.authorization_sha256))) {
      throw new Error("provisional delivery authority event binding is invalid");
    }
    if (event.authorization_sha256 !== createHash("sha256").update(canonicalJson(event.signed_authorization)).digest("hex")) {
      throw new Error("provisional delivery authority event authorization digest is invalid");
    }
    const { event_hash: eventHash, ...unsigned } = event;
    if (eventHash !== createHash("sha256").update(canonicalJson(unsigned)).digest("hex")) {
      throw new Error("provisional delivery authority event hash chain is invalid");
    }
    predecessor = String(eventHash);
  }
  return ledger.events.at(-1) as JsonRecord;
}

function writeProvisionalDeliveryRecord(
  sessionDir: string,
  projectRoot: string,
  slug: string,
  snapshot: JsonRecord,
  deliveryBundle: string,
  deliveryCheckpoint: string,
  deliveryAttestation: string,
  authorityCompletion: JsonRecord,
  verifyCompletion: ProvisionalCompletionVerifier = verifyProvisionalDeliveryLifecycleCompletion,
): void {
  const checkpoint = readJsonFile(deliveryCheckpoint, "provisional delivery checkpoint");
  if (checkpoint.status !== "provisional" || checkpoint.phase !== "ci-readiness") {
    throw new Error("workflow publish-provisional-delivery requires a provisional ci-readiness checkpoint");
  }
  const deliveryFiles = deliveryFileDigests(path.dirname(deliveryBundle));
  const authorityEvent = readProvisionalAuthorityEvent(sessionDir, slug);
  verifyCompletion(authorityCompletion, {
    runId: slug,
    requestSha256: String(authorityCompletion.request_sha256),
    resultCoreSha256: createHash("sha256").update(canonicalJson(authorityEvent)).digest("hex"),
  });
  const record = {
    schema_version: "1.0",
    kind: "kontourai.workflow.provisional-delivery",
    session_slug: slug,
    project_root: projectRoot,
    verified_workspace_snapshot: snapshot,
    delivery_bundle_sha256: sha256File(deliveryBundle),
    delivery_checkpoint_sha256: sha256File(deliveryCheckpoint),
    delivery_attestation_sha256: sha256File(deliveryAttestation),
    delivery_files: deliveryFiles,
    authority_completion: authorityCompletion,
    authority_completion_sha256: createHash("sha256").update(canonicalJson(authorityCompletion)).digest("hex"),
    authority_request_sha256: authorityCompletion.request_sha256,
    authority_event_hash: authorityEvent.event_hash,
    authority_authorization_sha256: authorityEvent.authorization_sha256,
    checkpoint_commit_sha: checkpoint.commit_sha,
    recorded_at: new Date().toISOString(),
  };
  const target = path.join(sessionDir, PROVISIONAL_DELIVERY_RECORD);
  writeDurableJson(target, record);
}

/**
 * Terminal publication usually requires an exact current review/test snapshot. A provisional
 * CI delivery necessarily adds only delivery/<session>/ commits before provider readiness can
 * be recorded. This narrow continuation accepts that one earlier, hash-bound provisional
 * delivery and nothing else; source changes, another session's delivery, missing records, and
 * altered provisional companions all fail closed.
 */
export function assertTerminalDeliveryWorkspaceEvidence(sessionDir: string, projectRoot: string, slug: string): JsonRecord {
  return assertTerminalDeliveryWorkspaceEvidenceWithAuthorityVerifier(sessionDir, projectRoot, slug, verifyProvisionalDeliveryLifecycleCompletion);
}

export function assertTerminalDeliveryWorkspaceEvidenceWithAuthorityVerifier(
  sessionDir: string,
  projectRoot: string,
  slug: string,
  verifyCompletion: ProvisionalCompletionVerifier,
): JsonRecord {
  try {
    return assertCurrentVerifiedWorkspaceEvidence(sessionDir);
  } catch (strictError) {
    const record = readOptionalJson(path.join(sessionDir, PROVISIONAL_DELIVERY_RECORD));
    const snapshot = record?.verified_workspace_snapshot;
    const base = snapshot && typeof snapshot === "object" && !Array.isArray(snapshot)
      ? String((snapshot as JsonRecord).head_sha ?? "") : "";
    const root = typeof record?.project_root === "string" ? record.project_root : "";
    if (!record || record.kind !== "kontourai.workflow.provisional-delivery" || record.schema_version !== "1.0"
      || record.session_slug !== slug || root !== projectRoot || !/^[a-f0-9]{40}$/i.test(base)
      || String(record.checkpoint_commit_sha ?? "") !== base
      || !/^[a-f0-9]{64}$/i.test(String(record.delivery_bundle_sha256 ?? ""))
      || !/^[a-f0-9]{64}$/i.test(String(record.delivery_checkpoint_sha256 ?? ""))
      || !/^[a-f0-9]{64}$/i.test(String(record.delivery_attestation_sha256 ?? ""))
      || !Array.isArray(record.delivery_files) || !record.authority_completion
      || !/^[a-f0-9]{64}$/i.test(String(record.authority_completion_sha256 ?? ""))) {
      throw strictError;
    }
    const destination = path.join(projectRoot, "delivery", slug);
    const bundle = path.join(destination, "trust.bundle");
    const checkpointPath = path.join(destination, "trust.checkpoint.json");
    const checkpoint = readJsonFile(checkpointPath, "provisional delivery checkpoint");
    const attestationPath = path.join(destination, "trust.checkpoint.attestation.json");
    const expectedFiles = record.delivery_files as Array<{ path?: unknown; sha256?: unknown }>;
    const verified = verifyRecordedProvisionalDelivery(sessionDir, projectRoot, slug, verifyCompletion);
    const actualFiles = verified.deliveryFiles;
    if (!expectedFiles.every((entry) => typeof entry?.path === "string" && /^[a-f0-9]{64}$/i.test(String(entry.sha256)))
      || expectedFiles.length !== actualFiles.length
      || !isDeepStrictEqual(expectedFiles, actualFiles)) {
      throw new Error("workflow publish-delivery requires an exact, unmodified provisional delivery transport before it can continue past the delivery-only CI revision");
    }
    if (checkpoint.status !== "provisional" || checkpoint.phase !== "ci-readiness" || checkpoint.commit_sha !== base
      || sha256File(bundle) !== record.delivery_bundle_sha256 || sha256File(checkpointPath) !== record.delivery_checkpoint_sha256
      || sha256File(attestationPath) !== record.delivery_attestation_sha256) {
      throw new Error("workflow publish-delivery requires an intact checkpoint-bound provisional delivery before it can continue past the delivery-only CI revision");
    }
    assertOnlyOwnedDeliveryDrift(projectRoot, base, actualFiles.map((entry) => `delivery/${slug}/${entry.path}`));
    return snapshot as JsonRecord;
  }
}

type ProvisionalCompletionVerifier = (
  value: unknown,
  expected: { runId: string; requestSha256: string; resultCoreSha256: string },
) => JsonRecord;

/**
 * #1304: the publish-first suppression key. The whole delivery-evidence predicate
 * (`assertTerminalDeliveryWorkspaceEvidence`) is the WRONG key for the route-back disclosure:
 * its strict branch succeeds on fresh current verification WITHOUT examining the provisional
 * record — exactly the pre-trap state where recording a non-pass claim would make that evidence
 * stale and block the publish that would resolve it. Only a VERIFYING provisional delivery
 * record — bindings validated by the production record verifier — may suppress the guidance.
 * Throws whenever no such record exists (absent, stale, or invalid).
 */
export function assertVerifiedProvisionalDeliveryRecord(sessionDir: string, projectRoot: string, slug: string): void {
  verifyRecordedProvisionalDelivery(sessionDir, projectRoot, slug, verifyProvisionalDeliveryLifecycleCompletion);
}

function verifyRecordedProvisionalDelivery(
  sessionDir: string,
  projectRoot: string,
  slug: string,
  verifyCompletion: ProvisionalCompletionVerifier,
): { record: JsonRecord; event: JsonRecord; deliveryFiles: Array<{ path: string; sha256: string }> } {
  const record = readJsonFile(path.join(sessionDir, PROVISIONAL_DELIVERY_RECORD), "provisional delivery record");
  const destination = provisionalDeliveryDestination(projectRoot, slug);
  const deliveryFiles = deliveryFileDigests(destination);
  const event = readProvisionalAuthorityEvent(sessionDir, slug);
  const completion = readJsonFile(path.join(sessionDir, PROVISIONAL_DELIVERY_AUTHORITY_COMPLETION), "provisional delivery authority completion");
  const requestSha256 = String(record.authority_request_sha256 ?? "");
  const resultCoreSha256 = createHash("sha256").update(canonicalJson(event)).digest("hex");
  if (record.kind !== "kontourai.workflow.provisional-delivery" || record.schema_version !== "1.0"
    || record.session_slug !== slug || record.project_root !== projectRoot
    || !isDeepStrictEqual(record.delivery_files, deliveryFiles)
    || record.authority_event_hash !== event.event_hash
    || record.authority_authorization_sha256 !== event.authorization_sha256
    || record.authority_completion_sha256 !== createHash("sha256").update(canonicalJson(completion)).digest("hex")
    || !isDeepStrictEqual(record.authority_completion, completion)
    || !/^[a-f0-9]{64}$/.test(requestSha256)) {
    throw new Error("provisional delivery record does not bind the exact durable authority evidence");
  }
  verifyCompletion(completion, { runId: slug, requestSha256, resultCoreSha256 });
  const authorization = event.signed_authorization as JsonRecord;
  const providerObservationPath = path.join(sessionDir, "publish-change.result.json");
  const providerObservation = readJsonFile(providerObservationPath, "authenticated publish-change result");
  const changeRef = providerObservation.change_ref && typeof providerObservation.change_ref === "object" && !Array.isArray(providerObservation.change_ref)
    ? providerObservation.change_ref as JsonRecord : null;
  if (!authorization || typeof authorization !== "object" || authorization.project_root !== projectRoot
    || authorization.run_id !== slug || authorization.checkpoint_slug !== slug
    || authorization.published_head_sha !== record.checkpoint_commit_sha
    || authorization.provider_observation_sha256 !== sha256File(providerObservationPath)
    || !changeRef || changeRef.head_sha !== authorization.published_head_sha || changeRef.provider_record_id !== authorization.provider_record_id
    || !isDeepStrictEqual(authorization.workspace_snapshot, record.verified_workspace_snapshot)
    || !isDeepStrictEqual(authorization.companions, deliveryFiles)
    || authorization.bundle_sha256 !== record.delivery_bundle_sha256
    || authorization.checkpoint_sha256 !== record.delivery_checkpoint_sha256
    || authorization.attestation_sha256 !== record.delivery_attestation_sha256) {
    throw new Error("provisional delivery record does not bind the signed authorization");
  }
  return { record, event, deliveryFiles };
}

function assertOnlyOwnedDeliveryDrift(projectRoot: string, base: string, expectedFiles: string[]): void {
  const listed = (args: string[]) => String(execTrustedGitSync(projectRoot, args))
    .split("\n").filter(Boolean);
  try {
    execTrustedGitSync(projectRoot, ["merge-base", "--is-ancestor", base, "HEAD"]);
    const changed = [
      ...listed(["diff", "--name-only", `${base}..HEAD`, "--"]),
      ...listed(["diff", "--name-only", "HEAD", "--"]),
      ...listed(["ls-files", "--others", "--exclude-standard"]),
    ];
    const unique = [...new Set(changed)].sort();
    if (unique.length === 0 || !isDeepStrictEqual(unique, [...expectedFiles].sort())) {
      throw new Error("workflow publish-delivery requires that the post-verification revision contains exactly this session's recorded provisional delivery companions and no other source changes; re-run canonical review and verification after any other change");
    }
  } catch (error) {
    if (error instanceof Error && error.message.startsWith("workflow publish-delivery requires")) throw error;
    throw new Error("workflow publish-delivery could not prove that the provisional delivery base is an ancestor of the current checkout; re-run canonical review and verification");
  }
}

export async function withStableDeliverySnapshot<T>(capture: () => JsonRecord, seal: () => Promise<T>): Promise<{ snapshot: JsonRecord; result: T }> {
  const before = structuredClone(capture());
  const result = await seal();
  const after = capture();
  if (!isDeepStrictEqual(before, after)) {
    throw new Error("workflow publish-delivery source snapshot changed while sealing; re-run canonical review and verification");
  }
  return { snapshot: before, result };
}

export async function withStablePublishedDeliverySnapshot(
  expected: JsonRecord,
  capture: () => JsonRecord,
  publish: () => Promise<void>,
  rollback: () => void,
  commit: () => void,
): Promise<void> {
  try {
    await publish();
    if (!isDeepStrictEqual(expected, capture())) {
      throw new Error("workflow publish-delivery source snapshot changed while copying delivery evidence; the prior delivery was restored");
    }
    commit();
  } catch (error) {
    rollback();
    throw error;
  }
}

export function stageDeliveryDestination(projectRoot: string, slug: string, sessionDir: string, preparedBackup?: string): { rollback: () => void; commit: () => void } {
  const deliveryRoot = path.join(projectRoot, "delivery");
  if (fs.existsSync(deliveryRoot)) {
    const rootStat = fs.lstatSync(deliveryRoot);
    if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) throw new Error("workflow publish-delivery requires delivery to be a non-symlink directory");
  }
  const destination = path.join(deliveryRoot, slug);
  let backup: string | null = null;
  if (fs.existsSync(destination)) {
    const destinationStat = fs.lstatSync(destination);
    if (destinationStat.isSymbolicLink() || !destinationStat.isDirectory()) throw new Error("workflow publish-delivery requires its delivery destination to be a non-symlink directory");
    backup = preparedBackup ?? path.join(sessionDir, `.delivery-publish-backup-${randomBytes(16).toString("hex")}`);
    fs.renameSync(destination, backup);
    fsyncDeliveryMutation(destination, backup);
  }
  let settled = false;
  return {
    rollback: () => {
      if (settled) return;
      fs.rmSync(destination, { recursive: true, force: true });
      if (backup) fs.renameSync(backup, destination);
      fsyncDeliveryMutation(destination, backup);
      settled = true;
    },
    commit: () => {
      if (settled) return;
      if (backup) {
        fs.rmSync(backup, { recursive: true, force: true });
        fsyncDeliveryMutation(destination, backup);
      }
      settled = true;
    },
  };
}

function validateFreshCheckpointSeal(sessionDir: string, seal: TrustCheckpointSealResult): void {
  const checkpointPath = path.join(sessionDir, "trust.checkpoint.json");
  const attestationPath = path.join(sessionDir, "trust.checkpoint.attestation.json");
  const expectedCompanion = path.join(sessionDir, seal.status === "signed" ? "trust.checkpoint.sig.json" : "trust.checkpoint.intoto.json");
  const staleCompanion = path.join(sessionDir, seal.status === "signed" ? "trust.checkpoint.intoto.json" : "trust.checkpoint.sig.json");
  if (seal.checkpointPath !== checkpointPath || seal.attestationPath !== attestationPath || seal.companionPath !== expectedCompanion
    || !fs.existsSync(checkpointPath) || !fs.existsSync(attestationPath) || !fs.existsSync(expectedCompanion) || fs.existsSync(staleCompanion)) {
    throw new Error("workflow publish-delivery requires the fresh, mutually-exclusive checkpoint companions returned by the current seal attempt");
  }
  const checkpointBytes = fs.readFileSync(checkpointPath);
  const bundleBytes = fs.readFileSync(path.join(sessionDir, "trust.bundle"));
  if (createHash("sha256").update(checkpointBytes).digest("hex") !== seal.checkpointSha256
    || createHash("sha256").update(bundleBytes).digest("hex") !== seal.bundleSha256) {
    throw new Error("workflow publish-delivery checkpoint or trust bundle changed after the current seal attempt");
  }
  const attestation = readJsonFile(attestationPath, "workflow checkpoint attestation");
  if (attestation.status !== seal.status || attestation.path !== path.basename(expectedCompanion)) {
    throw new Error("workflow publish-delivery checkpoint attestation does not identify the companion emitted by the current seal attempt");
  }
  const statement = seal.status === "signed"
    ? readSignedCheckpointStatement(expectedCompanion)
    : readJsonFile(expectedCompanion, "workflow unsigned checkpoint statement");
  const subjects = Array.isArray(statement.subject) ? statement.subject : [];
  const subject = subjects.find((entry) => entry && typeof entry === "object" && (entry as JsonRecord).name === "trust.checkpoint.json") as JsonRecord | undefined;
  const digest = subject?.digest && typeof subject.digest === "object" ? (subject.digest as JsonRecord).sha256 : null;
  if (statement._type !== "https://in-toto.io/Statement/v1"
    || statement.predicateType !== "https://hachure.org/v1/bundle"
    || digest !== seal.checkpointSha256
    || !isDeepStrictEqual(statement.predicate, JSON.parse(bundleBytes.toString("utf8")))) {
    throw new Error("workflow publish-delivery checkpoint companion is not digest-bound to the current checkpoint and trust bundle");
  }
}

function existingCheckpointSeal(sessionDir: string): TrustCheckpointSealResult {
  const checkpointPath = path.join(sessionDir, "trust.checkpoint.json");
  const attestationPath = path.join(sessionDir, "trust.checkpoint.attestation.json");
  const attestation = readJsonFile(attestationPath, "workflow checkpoint attestation");
  if (attestation.status !== "signed" && attestation.status !== "unsigned") {
    throw new Error("workflow publish-provisional-delivery requires the exact checkpoint sealed for its signed authorization");
  }
  const companionPath = path.join(sessionDir, attestation.status === "signed" ? "trust.checkpoint.sig.json" : "trust.checkpoint.intoto.json");
  return {
    status: attestation.status,
    checkpointPath,
    attestationPath,
    companionPath,
    checkpointSha256: sha256File(checkpointPath),
    bundleSha256: sha256File(path.join(sessionDir, "trust.bundle")),
  };
}

function readSignedCheckpointStatement(file: string): JsonRecord {
  const envelope = readJsonFile(file, "workflow signed checkpoint envelope");
  if (envelope.payloadType !== "application/vnd.in-toto+json" || typeof envelope.payload !== "string" || !Array.isArray(envelope.signatures) || envelope.signatures.length === 0) {
    throw new Error("workflow publish-delivery signed checkpoint companion has an invalid DSSE envelope");
  }
  try {
    const decoded = JSON.parse(Buffer.from(envelope.payload, "base64").toString("utf8"));
    if (!decoded || typeof decoded !== "object" || Array.isArray(decoded)) throw new Error("not an object");
    return decoded as JsonRecord;
  } catch {
    throw new Error("workflow publish-delivery signed checkpoint companion payload is not valid JSON");
  }
}

async function drive(sessionDir: string, argv: string[], json: boolean): Promise<number> {
  const parsed = parseArgs(argv);
  assertOnlyFlags(parsed.flags, verbSpecOptions("drive"), "workflow drive");
  const adapterCommandFile = flagString(parsed.flags, "adapter-command-file");
  if (!adapterCommandFile) throw new Error("workflow drive requires --adapter-command-file <path>");
  const evidenceSigningKeyFile = flagString(parsed.flags, "evidence-signing-key-file");
  if (evidenceSigningKeyFile && !json) throw new Error("workflow drive --evidence-signing-key-file requires --json");
  const evidenceCheckpointDir = flagString(parsed.flags, "evidence-checkpoint-dir");
  if (evidenceCheckpointDir && !evidenceSigningKeyFile) {
    throw new Error("workflow drive --evidence-checkpoint-dir requires --evidence-signing-key-file");
  }
  if (evidenceCheckpointDir && !json) throw new Error("workflow drive --evidence-checkpoint-dir requires --json");
  const maxTurns = integerFlag(parsed.flags, "max-turns", 4, 1, 100);
  const turnTimeoutMs = integerFlag(parsed.flags, "turn-timeout-ms", 900_000, 1, 86_400_000);
  const barrierWaitMs = integerFlag(parsed.flags, "barrier-wait-ms", 300_000, 0, 86_400_000);
  const barrierPollMs = integerFlag(parsed.flags, "barrier-poll-ms", 1_000, 1, 60_000);
  const contextPolicy = enumFlag(parsed.flags, "context-policy", ["warm", "fresh"] as const, "warm");
  const { slug, projectRoot } = readBoundSession(sessionDir);
  assertOrdinaryMatchingAssignmentActor(sessionDir, slug);
  const adapterCommand = loadContinuationAdapterCommand(adapterCommandFile);
  if (evidenceCheckpointDir) validateContinuationEvidenceCheckpointDirectory(evidenceCheckpointDir);
  let evidenceSigner: EvidenceSigner | null = null;
  let observedAdapterTurns: Array<Record<string, unknown>> = [];
  const driven = await withContinuationDriverLock(sessionDir, async (lock) => {
    assertOrdinaryMatchingAssignmentActor(sessionDir, slug);
    evidenceSigner = evidenceSigningKeyFile ? consumeEvidenceSigningKey(evidenceSigningKeyFile) : null;
    const checkpointWriter = evidenceCheckpointDir && evidenceSigner
      ? createContinuationEvidenceCheckpointWriter({
          checkpointDir: evidenceCheckpointDir,
          signer: evidenceSigner,
          adapterCommandIdentity: adapterCommand.identity,
          maxTurns,
        })
      : null;
    const continuationStore = createFileContinuationStore(sessionDir);
    const outcome = await driveBuilderFlowSession({
      sessionDir,
      store: continuationStore,
      maxTurns,
      adapterCommandIdentity: adapterCommand.identity,
      contextPolicy,
      authorizeTurn: async () => { assertOrdinaryMatchingAssignmentActor(sessionDir, slug); },
      issueTurnAuthority: async (request) => {
        const currentAssignment = assertOrdinaryMatchingAssignmentActor(sessionDir, slug);
        assertLoadedContinuationAdapterIntegrity(adapterCommand);
        const authority = loadContinuationTurnAuthority();
        return authority.issueActiveTurnAuthority({
          sessionDir,
          runId: request.run_id,
          definitionId: request.definition_id,
          definitionVersion: request.definition_version,
          definitionDigest: request.definition_digest,
          currentStep: request.current_step,
          iteration: request.iteration,
          maxTurns: request.max_turns,
          adapterCommandIdentity: adapterCommand.identity,
          assignmentActor: currentAssignment.actorKey,
          assignmentActorStruct: currentAssignment.actor,
          lock,
          timeoutMs: turnTimeoutMs,
        });
      },
      execute: async (request, context) => executeLoadedContinuationAdapter(adapterCommand, request, {
        cwd: projectRoot,
        timeoutMs: turnTimeoutMs,
        continuationTurnSecret: context?.continuationTurnSecret,
        continuationRunId: context?.continuationRunId,
      }),
      ...(evidenceSigningKeyFile ? { preflightTurn: async (request) => {
        assertAcceptedTurnEvidenceCapacity(attestationTurns(continuationStore.acceptedTurns()), request);
      } } : {}),
      ...(checkpointWriter ? { onTurnAccepted: async (_request, _result, capture, synchronizedSession) => {
        checkpointWriter.publish(capture, canonicalGateProjection(synchronizedSession.run));
      } } : {}),
      waitForBarrier: async (barrier) => waitForContinuationBarrier(barrier, { maxWaitMs: barrierWaitMs, pollMs: barrierPollMs }),
    });
    if (evidenceSigningKeyFile) observedAdapterTurns = attestationTurns(continuationStore.acceptedTurns());
    const finalSession = await inspectBuilderFlowSession({ sessionDir });
    return { outcome, canonicalGateProjection: canonicalGateProjection(finalSession.run) };
  });
  const result = { ...driven.outcome, canonical_gate_projection: driven.canonicalGateProjection };
  const output = evidenceSigner
    ? { ...result, evidence_attestation: signDriveEvidence(evidenceSigner, adapterCommand.identity, maxTurns, result, observedAdapterTurns) }
    : result;
  if (json) console.log(JSON.stringify(output));
  else console.log(`Continuation driver ${result.outcome} after ${result.turns_started} turn(s); canonical Flow is ${result.snapshot.status} at ${result.snapshot.current_step}.`);
  return 0;
}

function attestationTurns(turns: Array<{ request: Record<string, unknown>; result: Record<string, unknown> }>): Array<Record<string, unknown>> {
  const covered = turns.map((turn) => ({ request: structuredClone(turn.request), result: structuredClone(turn.result) }));
  if (Buffer.byteLength(JSON.stringify(covered), "utf8") > 1_048_576) {
    throw new Error("continuation accepted-turn evidence must not exceed 1048576 aggregate bytes");
  }
  return covered;
}

export function assertAcceptedTurnEvidenceCapacity(observedTurns: Array<Record<string, unknown>>, request: Record<string, unknown>): void {
  const base = [...observedTurns, { request: structuredClone(request), result: null }];
  const bytesWithPlaceholder = Buffer.byteLength(JSON.stringify(base), "utf8");
  const exactReservedBytes = bytesWithPlaceholder - Buffer.byteLength("null", "utf8") + MAX_CONTINUATION_TURN_RESULT_BYTES;
  if (exactReservedBytes > 1_048_576) {
    throw new Error("continuation accepted-turn evidence lacks capacity for another bounded result");
  }
}

type EvidenceSigner = { privateKey: KeyObject; publicKeySpkiB64: string };

function consumeEvidenceSigningKey(fileInput: string): EvidenceSigner {
  if (!path.isAbsolute(fileInput) || fileInput !== path.normalize(fileInput)) {
    throw new Error("workflow drive evidence signing key file must be an absolute canonical path");
  }
  const stat = fs.lstatSync(fileInput, { bigint: true });
  if (stat.isSymbolicLink() || !stat.isFile()) throw new Error("workflow drive evidence signing key must be a regular file");
  const noFollow = typeof fs.constants.O_NOFOLLOW === "number" ? fs.constants.O_NOFOLLOW : 0;
  const fd = fs.openSync(fileInput, fs.constants.O_RDONLY | noFollow);
  let keyText: Buffer;
  try {
    const opened = fs.fstatSync(fd, { bigint: true });
    if (!opened.isFile() || opened.dev !== stat.dev || opened.ino !== stat.ino) {
      throw new Error("workflow drive evidence signing key changed while opening");
    }
    keyText = fs.readFileSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  const current = fs.lstatSync(fileInput, { bigint: true });
  if (current.dev !== stat.dev || current.ino !== stat.ino || !current.isFile() || current.isSymbolicLink()) {
    throw new Error("workflow drive evidence signing key changed before consumption");
  }
  let privateKey: KeyObject;
  try {
    privateKey = createPrivateKey(keyText);
    if (privateKey.asymmetricKeyType !== "ed25519") throw new Error("wrong key type");
  } catch {
    throw new Error("workflow drive evidence signing key must be a valid Ed25519 private key");
  }
  fs.unlinkSync(fileInput);
  const publicKeySpkiB64 = createPublicKey(privateKey as unknown as Parameters<typeof createPublicKey>[0])
    .export({ type: "spki", format: "der" }).toString("base64");
  return { privateKey, publicKeySpkiB64 };
}

function signDriveEvidence(
  signer: EvidenceSigner,
  adapterCommandIdentity: string,
  maxTurns: number,
  outcome: unknown,
  observedAdapterTurns: Array<Record<string, unknown>>,
): Record<string, unknown> {
  const payload = {
    schema: "kontour.flow-agents.continuation_evidence",
    version: "1.0",
    adapter_command_identity: adapterCommandIdentity,
    max_turns: maxTurns,
    outcome: structuredClone(outcome),
    adapter_turns: structuredClone(observedAdapterTurns),
  };
  const payloadBytes = Buffer.from(JSON.stringify(payload), "utf8");
  return {
    schema: "kontour.flow-agents.continuation_evidence_attestation",
    version: "1.0",
    public_key_spki_b64: signer.publicKeySpkiB64,
    payload_b64: payloadBytes.toString("base64"),
    signature_b64: sign(null, payloadBytes, signer.privateKey).toString("base64"),
  };
}

function loadContinuationTurnAuthority(): {
  issueActiveTurnAuthority(input: Record<string, unknown>): { runId: string; turnSecret: string; publicKeyDigest: string; cleanup(): boolean };
  validateSignedActiveTurnAssignmentAuthority(input: Record<string, unknown>): { valid: boolean; record?: { assignment_actor: string; assignment_actor_struct: Record<string, unknown> } };
} {
  return REQUIRE(path.resolve(PACKAGE_ROOT, "scripts", "hooks", "lib", "continuation-turn-authority.js")) as {
    issueActiveTurnAuthority(input: Record<string, unknown>): { runId: string; turnSecret: string; publicKeyDigest: string; cleanup(): boolean };
    validateSignedActiveTurnAssignmentAuthority(input: Record<string, unknown>): { valid: boolean; record?: { assignment_actor: string; assignment_actor_struct: Record<string, unknown> } };
  };
}

/**
 * One-pass contract report for `workflow start` (#1293).
 *
 * The prior shape validated one input per invocation, so a cold-start agent discovered the
 * contract as a ladder of single-fact refusals — measured live at 4+ invocations before the first
 * run ever started, each costing a full context read. This collects every diagnosable issue and,
 * when TWO OR MORE exist, reports them together with a complete runnable template naming the
 * producing verbs for derived inputs.
 *
 * When exactly ONE issue exists, the original single-fact error is thrown byte-identical: those
 * strings are matched by consumers (test_public_workflow_cli.sh substring-matches two of them),
 * and a lone missing input needs no template. The combined report embeds each original line
 * verbatim for the same reason — a consumer matching the substring keeps matching.
 *
 * Honesty rule for the template: provider-conditional requirements are labelled with their
 * condition. The template never claims completeness for providers not yet selected — a
 * complete-looking template that is incomplete would recreate the defect this exists to fix.
 */
function collectStartContractIssues(input: {
  flow: string; selectsWorkItem: boolean; workItem: string | undefined; taskSlug: string | undefined;
  assignmentProvider: string | undefined; effectiveStateJson: string | undefined;
}): string[] {
  const issues: string[] = [];
  const { flow, selectsWorkItem, workItem, taskSlug, assignmentProvider, effectiveStateJson } = input;
  // A flow that selects no Work Item (declares no `selected-work` expectation) creates a local
  // one named by --task-slug; this is a property of the flow's declaration, not of its name.
  if (!selectsWorkItem) {
    if (!taskSlug || !isSafeSlug(taskSlug)) issues.push(`workflow start --flow ${flow} requires an explicit safe --task-slug`);
    if (workItem) issues.push(`workflow start --flow ${flow} creates a local Work Item; omit --work-item`);
    // NO early return: the provider-combination checks below applied to shape before this
    // collector existed, and skipping them silently ACCEPTED previously-refused invocations
    // (review round 1, HIGH: shape + --assignment-provider github without effective state
    // passed preflight and downstream treated the ownership guard as "not evaluated" —
    // a fail-open widening, exactly the class a preflight must never introduce).
  }
  if (selectsWorkItem && !workItem) issues.push("workflow start requires --work-item <provider-ref>");
  if (selectsWorkItem && workItem && !workItem.startsWith("local:")) {
    // An unparseable reference must be a NUMBERED issue, not silently downgraded to template
    // placeholders (round-2 review: owner/repo#0 reported only the provider issues while the
    // actually-broken input went unmentioned).
    // The invalid-ref issue carries the CANONICAL parser's own diagnostic rather than a locally
    // authored paraphrase: the shared-reference-corpus conformance test (provider-bootstrap.test)
    // asserts bootstrap, start, and the sidecar judge refs with ONE vocabulary, and a third
    // spelling of the contract is exactly the divergence it exists to block (it caught this
    // line's first version in CI).
    try { workItemSlug(workItem); } catch (error) { issues.push(`workflow start --work-item ${JSON.stringify(workItem)} is not a valid provider reference: ${error instanceof Error ? error.message : String(error)}`); }
  }
  if (workItem && !workItem.startsWith("local:") && !assignmentProvider) {
    issues.push("workflow start requires --assignment-provider <kind> for a provider-backed Work Item; provider identity is never inferred from its reference");
  }
  if (assignmentProvider !== "local-file" && !effectiveStateJson) {
    issues.push(`workflow start requires --effective-state-json <path> for assignment provider ${assignmentProvider ?? "<kind>"}`);
  }
  if (assignmentProvider === "local-file" && effectiveStateJson) {
    issues.push("workflow start --effective-state-json is only valid for a non-local assignment provider");
  }
  return issues;
}

function startContractReport(issues: string[], workItem: string | undefined): string {
  // The template is github-scoped, so the caller's ref is bound into it ONLY when the real
  // GitHub identity parser accepts it. Anything else — including refs the provider-neutral
  // parser accepts (round-2 review: `jira:ABC` rendered as `gh issue view jira:ABC --repo
  // jira:AB`) — gets placeholders. The report path never throws while formatting a diagnostic
  // (round 1: a loose regex let workItemSlug() throw mid-report for owner/repo#0).
  let ownerRepo = "<owner>/<repo>"; let issueNumber = "<n>"; let ref = "<owner>/<repo>#<n>"; let slug = "<owner>-<repo>-<n>";
  if (workItem) {
    try {
      const identity = githubWorkItemIdentity(workItem);
      ownerRepo = `${identity.owner}/${identity.name}`; issueNumber = String(identity.issueNumber);
      ref = workItem; slug = workItemSlug(workItem);
    } catch { /* placeholders stand; the collector numbers the invalid ref as its own issue */ }
  }
  return [
    `workflow start: ${issues.length} missing or invalid input(s):`,
    ...issues.map((issue, index) => `  [${index + 1}] ${issue}`),
    "",
    "Known-required inputs and their producing chain for --assignment-provider github (steps",
    "marked (github) apply only to that provider; other providers differ, and requirements the",
    "runtime discovers at execution are not listed here):",
    "  0. hold the assignment: the status in step 2 must show a CLAIMED record for your identity.",
    "     If unclaimed, claim first: flow-agents assignment-provider render-claim --provider github \\",
    `       --subject-id ${slug} --actor-json <file: {runtime,session_id,host}> \\`,
    "       --input-json <file: {repo:{owner,name}, issue_number, work_item_ref, actor_key, branch, artifact_dir[, ttl_seconds]}>",
    "     then execute its gh_commands verbatim, under the SAME identity you will run start with   (github)",
    `  1. gh issue view ${issueNumber} --repo ${ownerRepo} --json number,state,assignees,labels,comments,body,url > issue.json`,
    `  2. flow-agents assignment-provider status --provider github --repo ${ownerRepo} \\`,
    `       --issue-json issue.json --subject-id ${slug} \\`,
    "       --liveness-events-json <path-or-'[]'-file> \\",
    "       --self-actor \"$(flow-agents-workflow-sidecar liveness whoami --json | jq -r .actor)\" > effective-state.json   (github)",
    `  3. author .kontourai/flow-agents/${slug}/${slug}--pull-work.md naming ${ref} and the selection rationale (a file you write, not a command)`,
    `  4. flow-agents workflow start --work-item ${ref} --assignment-provider github --effective-state-json effective-state.json   (github)`,
    "",
    "Identity rule: run start under the SAME canonical identity the claim was created with — if",
    "the claim was made under FLOW_AGENTS_ACTOR, set the identical value; if it was made with",
    "ambient session identity, do not set FLOW_AGENTS_ACTOR. The checkout must be on the claim's",
    "branch.",
  ].join("\n");
}

/**
 * #1280 / #1316: `workflow start` admits a flow only when it EXISTS, CONFORMS, CAN ACTUALLY RUN,
 * and would run THE BYTES THIS CHECK JUST VALIDATED — each answer derived, never enumerated in
 * core. Core spells no kit name here.
 *
 * The rule itself lives in `flow-admission.ts` because this verb is not the only door: the
 * installed sidecar's `ensure-session --flow-id` and `advance-state --flow-definition` reach the
 * same artifacts, and the #1315 review found them still admitting what this refused. One rule,
 * every door — see that module for the four questions and who answers each.
 */
function assertKitDeclaredFlow(flow: string, repoRoot: string): void {
  const refusal = flowAdmissionRefusal(flow, repoRoot, "workflow start --flow");
  if (refusal) throw new Error(refusal);
}

function defaultStartFlow(repoRoot: string): string {
  const resolution = resolveDefaultFlow(repoRoot, "workflow start");
  if (resolution.refusal !== undefined) throw new Error(resolution.refusal);
  return resolution.flow;
}

async function start(argv: string[]): Promise<number> {
  const parsed = parseArgs(argv);
  assertOnlyFlags(parsed.flags, verbSpecOptions("start"), "workflow start");
  const workItem = flagString(parsed.flags, "work-item");
  const artifactRoot = path.resolve(flagString(parsed.flags, "artifact-root", flowAgentsArtifactRoot())!);
  const repoRoot = findRepoRootFromDir(artifactRoot);
  // No --flow means the flow a kit declares as its `default_flow`; core names none of its own.
  const flow = flagString(parsed.flags, "flow") ?? defaultStartFlow(repoRoot);
  assertKitDeclaredFlow(flow, repoRoot);
  // #1341: whether the flow SELECTS A WORK ITEM decides the whole input contract below. Judged on
  // the definition admission just validated; fails closed (an unclassifiable definition keeps the
  // stricter provider-backed contract).
  const selectsWorkItem = flowSelectsWorkItem(admittedFlowDefinition(flow, repoRoot));
  const taskSlug = flagString(parsed.flags, "task-slug");
  const assignmentProvider = flagString(parsed.flags, "assignment-provider", !selectsWorkItem || workItem?.startsWith("local:") ? "local-file" : undefined);
  const effectiveStateJson = flagString(parsed.flags, "effective-state-json");
  const contractIssues = collectStartContractIssues({ flow, selectsWorkItem, workItem, taskSlug, assignmentProvider, effectiveStateJson });
  if (contractIssues.length === 1) throw new Error(contractIssues[0]);
  if (contractIssues.length > 1) {
    // The provider chain template only makes sense for a provider-backed flow; rendering it under
    // local-Work-Item issues would hand the caller a recipe for a different contract (caught by
    // this slice's own test before it shipped).
    throw new Error(!selectsWorkItem
      ? [`workflow start: ${contractIssues.length} missing or invalid input(s):`, ...contractIssues.map((issue, index) => `  [${index + 1}] ${issue}`)].join("\n")
      : startContractReport(contractIssues, workItem));
  }
  if (workItem?.startsWith("local:")) {
    const localSlug = workItem.slice("local:".length);
    if (!taskSlug || taskSlug !== localSlug || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(localSlug)) {
      throw new Error("local Work Item retries require the exact existing --task-slug binding");
    }
    const sessionDir = validateCanonicalSessionDir(path.join(artifactRoot, taskSlug));
    const localRecord = readJsonFile(path.join(sessionDir, "work-item.json"), "local Work Item binding");
    if (localRecord.id !== taskSlug || (localRecord.source_provider as JsonRecord | undefined)?.kind !== "local") {
      throw new Error("local Work Item retry does not match the existing session binding");
    }
  } else if (taskSlug && selectsWorkItem) {
    throw new Error("--task-slug is reserved for an existing local Work Item retry");
  }
  // #1415: a flow whose definition pins the reviewed commit refuses a missing, malformed,
  // non-HEAD, or dirty-tree head here, before any session artifact is written. The shared runtime
  // re-applies the same rule (and the resume comparison) when the run starts, for every door.
  // A bare `--source-head` becomes "" so it is refused rather than ignored.
  // A non-canonical --artifact-root has no project root to inspect; ensure-session refuses it with
  // the canonical-root error before any run starts, so the preflight defers to that refusal.
  const sourceHead = parsed.flags["source-head"] === undefined ? undefined : flagString(parsed.flags, "source-head", "");
  if (path.basename(artifactRoot) === "flow-agents" && path.basename(path.dirname(artifactRoot)) === ".kontourai") {
    assertSourceHeadStartable(resolveEffectiveFlowDefinition(flow, findRepoRootFromDir(artifactRoot)), flow, sourceHead, path.dirname(path.dirname(artifactRoot)));
  }
  const existingSlug = taskSlug ?? (workItem ? workItemSlug(workItem) : null);
  if (existingSlug && fs.existsSync(path.join(artifactRoot, existingSlug, "state.json"))) {
    try {
      const existing = await loadBuilderFlowRun({ cwd: path.dirname(path.dirname(artifactRoot)), runId: existingSlug });
      if (existing.definitionId !== flow) {
        // The run id is the Work Item slug, so a Work Item keeps the flow its run started with.
        // The local-session explanation applies when the EXISTING run is a local-Work-Item flow,
        // judged on the definition that run pinned rather than on its name.
        throw new Error(!flowSelectsWorkItem(existing.startDefinition)
          ? `workflow start cannot resume ${existing.definitionId} as ${flow}; local shape sessions are not build retries. Create or claim a provider Work Item for the ${flow} handoff.`
          : `workflow start cannot resume ${existing.definitionId} as ${flow}; this Work Item's run was started as ${existing.definitionId} and keeps that flow. Create or claim a different provider Work Item for ${flow}.`);
      }
    } catch (error) {
      if ((error as { code?: string }).code !== "flow.run_location.not_found") throw error;
    }
  }
  // #1341: selection evidence is required because the flow SELECTS A WORK ITEM, not because of its
  // name. Gating on the literal meant the ablation's treatment arm could start without the
  // `--pull-work.md` report the control demands — a difference in start-time strictness that would
  // have been read as an effect of gate removal. Fails closed on an unresolvable definition.
  if (selectsWorkItem && workItem && !workItem.startsWith("local:")) {
    const slug = workItemSlug(workItem);
    const report = path.join(artifactRoot, slug, `${slug}--pull-work.md`);
    try {
      const stat = fs.lstatSync(report);
      if (stat.isSymbolicLink() || !stat.isFile() || !fs.readFileSync(report, "utf8").includes(workItem)) {
        throw new Error("invalid");
      }
    } catch {
      throw new Error(`workflow start requires concrete pull-work selection evidence at ${report} naming ${workItem} before it can produce selected-work`);
    }
  }
  const sourceRequest = flagString(parsed.flags, "source-request", `Start ${flow} for ${workItem ?? `local:${taskSlug}`}`)!;
  const summary = flagString(parsed.flags, "summary", `Deliver ${workItem ?? `local:${taskSlug}`} through ${flow}.`)!;
  const forwarded = keepFlags(argv, new Set(["title", "criterion"]));
  return mainFromPublicWorkflow([
    "ensure-session",
    "--artifact-root", artifactRoot,
    "--flow-id", flow,
    ...(workItem ? ["--work-item", workItem] : []),
    ...(taskSlug ? ["--task-slug", taskSlug] : []),
    ...(assignmentProvider ? ["--assignment-provider", assignmentProvider] : []),
    ...(effectiveStateJson ? ["--effective-state-json", path.resolve(effectiveStateJson)] : []),
    "--source-request", sourceRequest,
    "--summary", summary,
    ...(sourceHead !== undefined ? ["--source-head", sourceHead] : []),
    ...forwarded,
  ]);
}

async function status(sessionDir: string, json: boolean): Promise<number> {
  const inspected = await inspectBuilderFlowSession({ sessionDir });
  const result = inspected.run;
  let verificationChecks;
  try {
    const checks = declaredVerificationChecks(inspected.projectRoot, { executeEmitter: false });
    verificationChecks = checks ? { status: "declared", checks } : { status: "not_declared", checks: [] };
  } catch (error) {
    verificationChecks = { status: errorMessage(error).includes("committed dynamic manifest") ? "deferred" : "unavailable", checks: [], reason: errorMessage(error) };
  }
  const report = {
    run_id: result.runId,
    definition_id: result.definitionId,
    definition_version: result.definitionVersion,
    status: result.state.status,
    current_step: result.state.current_step,
    session_dir: sessionDir,
    next_action: inspected.projection.next_action ?? null,
    verification_checks: verificationChecks,
  };
  if (json) console.log(JSON.stringify(report));
  else {
    console.log(`${report.definition_id}@${report.definition_version} ${report.run_id}`);
    console.log(`Status: ${report.status}`);
    console.log(`Step: ${report.current_step}`);
    console.log(`Next: ${String(report.next_action && typeof report.next_action === "object" ? (report.next_action as JsonRecord).summary ?? "" : "")}`);
  }
  return 0;
}

const EVIDENCE_FLAGS = new Set([
  "artifact-root", "session-dir", "json", "expectation", "status", "summary", "route-reason",
  // Accepted but not required: run state is the authority for which flow an evidence
  // write belongs to (see noteActiveFlow). Present so an operator can disambiguate a
  // shared expectation id by hand, and so the flag is not silently rejected.
  "flow",
  "evidence-ref-json", "criterion-json", "accepted-gap-reason", "waived-by", "command", "authorization-file",
]);

function evidenceAuthorizationRequest(parsed: ReturnType<typeof parseArgs>): JsonRecord {
  return {
    expectation: flagString(parsed.flags, "expectation"),
    status: flagString(parsed.flags, "status"),
    summary: flagString(parsed.flags, "summary"),
    route_reason: flagString(parsed.flags, "route-reason") ?? null,
    evidence_refs: flagList(parsed.flags, "evidence-ref-json"),
    criteria: flagList(parsed.flags, "criterion-json"),
    accepted_gap_reason: flagString(parsed.flags, "accepted-gap-reason") ?? null,
    waived_by: flagString(parsed.flags, "waived-by") ?? null,
    commands: flagList(parsed.flags, "command"),
  };
}

function validateEvidenceArguments(parsed: ReturnType<typeof parseArgs>, projectRoot: string): {
  expectation: string;
  requestedStatus: string;
  commands: string[];
  requestSha256: string;
} {
  if (!flagString(parsed.flags, "expectation")) throw new Error("workflow evidence requires --expectation <gate-expectation-id>");
  if (!flagString(parsed.flags, "status")) throw new Error("workflow evidence requires --status <pass|fail|not_verified>");
  if (!flagString(parsed.flags, "summary")) throw new Error("workflow evidence requires --summary <text>");
  const commands = flagList(parsed.flags, "command");
  if (Object.hasOwn(parsed.flags, "command") && commands.length === 0) {
    throw new Error("workflow evidence --command requires a shell command value");
  }
  const expectation = flagString(parsed.flags, "expectation")!;
  const requestedStatus = flagString(parsed.flags, "status")!;
  assertRunnableEvidenceCommands(commands, projectRoot, expectation === "tests-evidence" && requestedStatus === "pass");
  return { expectation, requestedStatus, commands, requestSha256: canonicalSha256(evidenceAuthorizationRequest(parsed)) };
}

const ABSENT_HOST_EVIDENCE_TRUST_BUNDLE_SHA256 = createHash("sha256")
  .update("kontourai.host-workflow.absent-trust-bundle.v1")
  .digest("hex");

function hostEvidencePreimage(sessionDir: string, projectRoot: string, slug: string): {
  bundleSha256: string;
  manifestSha256: string;
} {
  const bundle = readProtectedRegularFileBytes(
    path.join(sessionDir, "trust.bundle"),
    "host workflow evidence trust bundle",
    4 * 1024 * 1024,
    true,
  );
  const manifest = readProtectedRegularFileBytes(
    path.join(projectRoot, ".kontourai", "flow", "runs", slug, "evidence", "manifest.json"),
    "host workflow evidence Flow manifest",
    16 * 1024 * 1024,
  );
  if (!manifest) throw new Error("host workflow evidence requires the current Flow evidence preimage");
  return {
    bundleSha256: bundle
      ? createHash("sha256").update(bundle).digest("hex")
      : ABSENT_HOST_EVIDENCE_TRUST_BUNDLE_SHA256,
    manifestSha256: createHash("sha256").update(manifest).digest("hex"),
  };
}

async function evidenceRequest(sessionDir: string, argv: string[]): Promise<number> {
  const parsed = parseArgs(argv);
  assertOnlyFlags(parsed.flags, verbSpecOptions("evidence-request"), "workflow evidence-request");
  if (flagString(parsed.flags, "authorization-file")) throw new Error("workflow evidence-request does not accept --authorization-file");
  const { slug, projectRoot } = readBoundSession(sessionDir);
  const validated = validateEvidenceArguments(parsed, projectRoot);
  const request = await withSubjectLock(path.dirname(sessionDir), slug, async () => {
    const repaired = await recoverBuilderFlowSession({ sessionDir });
    const caller = await assertMatchingAssignmentActor(sessionDir, slug);
    if (!caller.hostRecovery) throw new Error("workflow evidence-request is only available for an active host recovery binding");
    const preimage = hostEvidencePreimage(sessionDir, repaired.projectRoot, slug);
    const canonicalProjectRoot = fs.realpathSync(repaired.projectRoot);
    const now = new Date();
    const expiresAt = new Date(Math.min(now.getTime() + 10 * 60_000, Date.parse(caller.hostRecovery.expiresAt)));
    if (expiresAt.getTime() <= now.getTime()) throw new Error("host workflow recovery binding expires before an authorization can be issued");
    return buildUnsignedHostWorkflowAuthority({
      project_root: canonicalProjectRoot,
      run_id: slug,
      subject: repaired.run.state.subject,
      assignment_generation: caller.assignmentSnapshot.rawSha256,
      actor_key: caller.assignmentActorKey,
      actor: caller.assignmentActor,
      binding_actor_key: caller.hostRecovery.actorKey,
      binding_id: caller.hostRecovery.bindingId,
      binding_sha256: caller.hostRecovery.pointerDigest,
      flow_run_head: caller.expectedRunHead,
      flow_manifest_sha256: preimage.manifestSha256,
      trust_bundle_sha256: preimage.bundleSha256,
      evidence_request_sha256: validated.requestSha256,
      nonce: `workflow-evidence-${slug}-${now.getTime()}-${randomBytes(6).toString("hex")}`,
      issued_at: now.toISOString(),
      expires_at: expiresAt.toISOString(),
    });
  });
  console.log(JSON.stringify({ authorization: request.unsigned, signing_payload: request.signingPayload }, null, 2));
  return 0;
}

function redeemHostEvidenceAuthority(
  authorityRequest: {
    action: "authorize-workflow-evidence";
    project_root: string;
    session_dir: string;
    authorization_file: string;
  },
  authority: ReturnType<typeof validateHostWorkflowAuthority>,
  slug: string,
): void {
  const authorized = invokeExternalLifecycleAuthority(authorityRequest);
  const completion = verifyLifecycleAuthorityCompletion(authorized.completion);
  const requestSha256 = lifecycleAuthorityResultDigest(authorityRequest);
  if (
    authorized.run_id !== slug
    || completion.action !== authorityRequest.action
    || completion.request_sha256 !== requestSha256
    || completion.run_id !== slug
  ) {
    throw new Error("host workflow evidence authority completion does not bind the exact action, request, and run");
  }
  const expectedResult = lifecycleAuthorityResultDigest({
    authorization_sha256: canonicalSha256(authority),
    evidence_request_sha256: authority.evidence_request_sha256,
  });
  if (completion.result_core_sha256 !== expectedResult) {
    throw new Error("host workflow evidence authority completion does not bind the exact authorization");
  }
}

async function runHostAuthorizedEvidence(input: {
  sessionDir: string;
  slug: string;
  parsed: ReturnType<typeof parseArgs>;
  validated: ReturnType<typeof validateEvidenceArguments>;
  repaired: Awaited<ReturnType<typeof recoverBuilderFlowSession>>;
  caller: Awaited<ReturnType<typeof assertMatchingAssignmentActor>>;
  run: (beforeCanonicalMutation?: () => void) => ReturnType<typeof runEvidenceTransaction>;
}): Promise<Awaited<ReturnType<typeof runEvidenceTransaction>>> {
  const { sessionDir, slug, parsed, validated, repaired, caller, run } = input;
  if (!caller.hostRecovery) throw new Error("host workflow recovery binding is required");
  const authorizationFile = flagString(parsed.flags, "authorization-file");
  if (!authorizationFile) throw new Error("host-session evidence requires workflow evidence-request and a signed --authorization-file");
  const preimage = hostEvidencePreimage(sessionDir, repaired.projectRoot, slug);
  const projectRoot = fs.realpathSync(repaired.projectRoot);
  const authorityBytes = readProtectedRegularFileBytes(authorizationFile, "host workflow evidence authorization", 256 * 1024);
  if (!authorityBytes) throw new Error("host workflow evidence authorization is missing");
  const authority = validateHostWorkflowAuthority(JSON.parse(authorityBytes.toString("utf8")) as unknown, {
    project_root: projectRoot, run_id: slug, subject: repaired.run.state.subject,
    assignment_generation: caller.assignmentSnapshot.rawSha256,
    actor_key: caller.assignmentActorKey, actor: caller.assignmentActor,
    binding_actor_key: caller.hostRecovery.actorKey,
    binding_id: caller.hostRecovery.bindingId, binding_sha256: caller.hostRecovery.pointerDigest,
    flow_run_head: caller.expectedRunHead, flow_manifest_sha256: preimage.manifestSha256,
    trust_bundle_sha256: preimage.bundleSha256, evidence_request_sha256: validated.requestSha256,
  });
  redeemHostEvidenceAuthority({
    action: "authorize-workflow-evidence", project_root: projectRoot,
    session_dir: sessionDir, authorization_file: path.resolve(authorizationFile),
  }, authority, slug);
  return withHostWorkflowSessionActorBinding({
    artifactRoot: path.dirname(sessionDir), artifactDir: sessionDir,
    actorKey: caller.hostRecovery.actorKey, assignmentActor: caller.hostRecovery.actor,
    assignmentSnapshot: caller.assignmentSnapshot,
  }, caller.hostRecovery, async (assertCurrent) => {
    return run(() => {
      assertCurrent();
      if (Date.now() > Date.parse(authority.expires_at)) {
        throw new Error("host workflow evidence authorization expired before canonical mutation");
      }
      const currentPreimage = hostEvidencePreimage(sessionDir, repaired.projectRoot, slug);
      if (currentPreimage.bundleSha256 !== authority.trust_bundle_sha256
          || currentPreimage.manifestSha256 !== authority.flow_manifest_sha256) {
        throw new Error("host workflow evidence signed preimage changed before canonical mutation");
      }
    });
  }) as Promise<Awaited<ReturnType<typeof runEvidenceTransaction>>>;
}

function reportEvidenceOutcome(
  outcome: Awaited<ReturnType<typeof runEvidenceTransaction>>,
  json: boolean,
): number {
  if ("error" in outcome) {
    if (outcome.state === "safely_rolled_back") throw outcome.error;
    throw new Error(`workflow evidence recovery required; inspect canonical workflow state: ${errorMessage(outcome.error)}`);
  }
  const report = outcome.report;
  if (json) console.log(JSON.stringify(report));
  else if (outcome.state === "recovered") console.log(`Recovered committed evidence; canonical run is ${report.status} at ${report.current_step}. No retry is required.`);
  else console.log(report.attached
    ? `Recorded evidence (${report.gate_verdict.persisted_value}; commands: ${formatCommandOutcomes(report.command_observations)}); canonical run is ${report.status} at ${report.current_step}.`
    : `Recorded evidence (${report.gate_verdict.persisted_value}; commands: ${formatCommandOutcomes(report.command_observations)}); canonical run is awaiting the remaining gate expectations at ${report.current_step}.`);
  // Both branches exit 0, so the exit code cannot distinguish a gate that advanced from
  // one still refusing to. Record the verdict itself.
  // The report carries `awaiting_evidence` as a boolean, not the missing ids: which
  // expectations remain is known to the gate evaluator and dropped before here. The
  // verdict is recorded; the missing set stays absent rather than invented.
  noteGateOutcome({ attached: report.attached === true });
  return 0;
}

/**
 * #1302: the freshness turnstile. Both instrumented dogfood runs reached a terminal state whose
 * honest delivery the publish preflight then refused, because the cursor-advancing gate after
 * verify accepted while verification was stale — freshness guards existed at the exits but not at
 * the turnstile that commits the run to the exit. Any gate that declares
 * `requires_current_verification` now runs the SAME predicate the publish preflight runs before a
 * passing claim may advance the cursor, and surfaces that predicate's exact vocabulary (one
 * predicate, quoted everywhere — a paraphrase here would recreate the #1299/#1300 class). Failing
 * claims are exempt: they are the repair path the route-back map exists for.
 */
export function assertGateFreshnessTurnstile(
  sessionDir: string,
  run: { definition: unknown; state: { current_step: string } },
  expectation: string,
  requestedStatus: string,
): void {
  if (requestedStatus !== "pass") return;
  const gates = openGates(run.definition as never, run.state as never) as JsonRecord[];
  const gate = gates.find((candidate) => Array.isArray(candidate.expects)
    && (candidate.expects as JsonRecord[]).some((requirement) => (requirement as JsonRecord).id === expectation));
  if (!gate || gate.requires_current_verification !== true) return;
  try {
    // Delivery-tolerant form: the session's own hash-bound provisional delivery commit is the
    // one legitimate post-verification revision at this gate (see assertTerminalDeliveryWorkspaceEvidence).
    const { projectRoot, slug } = readBoundSession(sessionDir);
    assertTerminalDeliveryWorkspaceEvidence(sessionDir, projectRoot, slug);
  } catch (error) {
    const inner = error instanceof Error ? error.message : String(error);
    throw new Error(
      `${String(gate.id ?? "gate")} declares requires_current_verification: a passing ${expectation} claim cannot advance the cursor past its last verification repair point while evidence is stale. ${inner}`,
      { cause: error },
    );
  }
}

/**
 * #1304: route-back cost disclosure — the factual POST half. `routeBackDisclosureLines` (the
 * subjunctive PRE half, shared with the sidecar writer) states only declared/persisted facts
 * before the mutation; this half reports what evaluation ACTUALLY did, derived verbatim from the
 * transitions the committed mutation appended to canonical state — never from a re-derivation of
 * route semantics. Exactly one of three truths is reported:
 *   - a `route_back` transition was appended and the run left/looped its step → routed, with the
 *     transition's own attempt/max/reason;
 *   - a `route_back` transition was appended with `limit_exceeded` and the run is blocked →
 *     budget exhausted, the run did not route;
 *   - no `route_back` transition was appended → the non-pass claim sits LIVE at the unchanged
 *     step (the run-4 trap: an unpublished `not_verified` at a `requires_current_verification`
 *     gate is withheld, not routed).
 */
export function routeBackOutcomeLines(
  postState: { status?: unknown; current_step: string; transitions?: unknown },
  preTransitionCount: number,
  expectation: string,
  requestedStatus: string,
): string[] {
  const transitions = Array.isArray(postState.transitions) ? postState.transitions as JsonRecord[] : [];
  const appended = transitions.slice(preTransitionCount)
    .filter((transition) => transition && typeof transition === "object" && (transition as JsonRecord).type === "route_back");
  if (appended.length === 0) {
    return [`[workflow evidence] NOTICE: recorded ${requestedStatus} for ${expectation}; the run did not route — it remains at '${postState.current_step}', and a non-pass claim recorded here sits live until superseded.`];
  }
  const routeBack = appended[appended.length - 1]!;
  const attempt = String(routeBack.attempt);
  const max = String(routeBack.max_attempts);
  if (routeBack.limit_exceeded === true && postState.status === "blocked") {
    return [`[workflow evidence] NOTICE: route-back budget exhausted (attempt ${attempt} of ${max}); the run did not route and is BLOCKED at '${postState.current_step}'.`];
  }
  const reason = typeof routeBack.route_reason === "string" && routeBack.route_reason.length > 0 ? `, reason ${routeBack.route_reason}` : "";
  return [`[workflow evidence] NOTICE: recorded ${requestedStatus} for ${expectation} routed the run back to '${String(routeBack.to_step)}' (route-back attempt ${attempt} of ${max}${reason}); current-visit verification evidence (critique/tests) must be re-recorded.`];
}

async function evidence(sessionDir: string, argv: string[], json: boolean): Promise<number> {
  const parsed = parseArgs(argv);
  assertOnlyFlags(parsed.flags, verbSpecOptions("evidence"), "workflow evidence");
  const forwarded = stripPublicFlags(argv, new Set(["artifact-root", "session-dir", "json", "authorization-file"]));
  const { slug, projectRoot } = readBoundSession(sessionDir);
  const validated = validateEvidenceArguments(parsed, projectRoot);
  const { expectation, requestedStatus } = validated;
  // Operation-bound expectations deliberately have no generic evidence writer.
  // Check before recovery, locking, or actor resolution so a locally authored
  // operation result cannot cause any canonical or projection mutation.
  const inspected = await inspectBuilderFlowSession({ sessionDir });
  // The scorer cannot attribute a shared expectation id without knowing the flow, and
  // this is where the flow is actually known.
  noteActiveFlow(inspected.run.definitionId);
  const operation = declaredOperationForExpectation(inspected.run.definitionId, expectation, projectRoot, "workflow evidence");
  if (operation) {
    throw new Error(`workflow evidence cannot satisfy operation-bound expectation ${expectation}; ${operation} requires authenticated external ChangeProvider completion`);
  }
  assertExecuteFailureRouteBeforeMutation(
    inspected.run.definition as JsonRecord,
    inspected.run.state.current_step,
    requestedStatus,
    flagString(parsed.flags, "route-reason"),
  );
  await assertMatchingAssignmentActor(sessionDir, slug);
  const ciPublished = ciReconciliationEnabled(inspected.run, projectRoot);
  preflightGateClaimEvidence(sessionDir, {
    expectation, status: requestedStatus, commands: validated.commands,
    evidenceRefs: flagList(parsed.flags, "evidence-ref-json"), criteria: flagList(parsed.flags, "criterion-json"),
    requirePublicationCompatibility: ciPublished,
  });
  const outcome = await withSubjectLock(path.dirname(sessionDir), slug, async () => {
    // Validate the owner after the lock is held, then keep the lock through command
    // execution, evidence recording, and postcondition capture so assignment and
    // session state cannot change mid-invocation.
    const repaired = await recoverBuilderFlowSession({ sessionDir });
    const caller = await assertMatchingAssignmentActor(sessionDir, slug);
    preflightGateClaimEvidence(sessionDir, {
      expectation, status: requestedStatus, commands: validated.commands,
      evidenceRefs: flagList(parsed.flags, "evidence-ref-json"), criteria: flagList(parsed.flags, "criterion-json"),
      requirePublicationCompatibility: ciReconciliationEnabled(repaired.run, repaired.projectRoot),
    });
    assertGateFreshnessTurnstile(sessionDir, repaired.run, expectation, requestedStatus);
    // #1304 PRE: declared route map + persisted per-identity attempt history, emitted under the
    // lock after authorization and immediately before the mutation — facts only, never a
    // prediction of what evaluation will decide (an unauthorized or refused invocation
    // discloses nothing). The publish-first guidance is suppressed ONLY by a VERIFYING
    // provisional delivery record (production record verifier) — never by fresh current
    // verification evidence, which is the pre-trap state.
    const routeFacts = routeBackDisclosureLines(repaired.run, expectation, requestedStatus,
      () => assertVerifiedProvisionalDeliveryRecord(sessionDir, repaired.projectRoot, slug));
    for (const line of routeFacts) process.stderr.write(`${line}\n`);
    const preTransitionCount = Array.isArray((repaired.run.state as JsonRecord).transitions)
      ? ((repaired.run.state as JsonRecord).transitions as unknown[]).length
      : 0;
    const run = (beforeCanonicalMutation?: () => void) => runEvidenceTransaction({
      sessionDir,
      slug,
      projectRoot: repaired.projectRoot,
      callerActor: caller.actorKey,
      expectedRunHead: caller.expectedRunHead,
      forwarded,
      expectation,
      requestedStatus,
      beforeRun: repaired.run,
      beforeCanonicalMutation,
    });
    let result: Awaited<ReturnType<typeof runEvidenceTransaction>>;
    if (!caller.hostRecovery) {
      if (flagString(parsed.flags, "authorization-file")) throw new Error("workflow evidence --authorization-file is only valid for host recovery");
      result = await run();
    } else {
      result = await runHostAuthorizedEvidence({ sessionDir, slug, parsed, validated, repaired, caller, run });
    }
    // #1304 POST: report what evaluation actually did, derived from the canonical state this
    // invocation just committed (still under the subject lock, so the read is race-free).
    // "recovered" means THIS invocation's candidate was canonically attached and only a later
    // operation failed — its observed outcome is reported exactly like the fresh-commit path.
    if (routeFacts.length > 0 && (result.state === "attached" || result.state === "recovered")) {
      const post = await loadBuilderFlowRun({ cwd: repaired.projectRoot, runId: slug });
      const outcomeLines = routeBackOutcomeLines(
        post.state as { status?: unknown; current_step: string; transitions?: unknown },
        preTransitionCount,
        expectation,
        requestedStatus,
      );
      for (const line of outcomeLines) process.stderr.write(`${line}\n`);
    }
    return result;
  });
  return reportEvidenceOutcome(outcome, json);
}

async function resealVerificationEvidence(sessionDir: string, argv: string[], json: boolean): Promise<number> {
  const parsed = parseArgs(argv);
  assertOnlyFlags(parsed.flags, verbSpecOptions("reseal-verification-evidence"), "workflow reseal-verification-evidence");
  const authorizationFile = flagString(parsed.flags, "authorization-file");
  if (!authorizationFile) throw new Error("workflow reseal-verification-evidence requires a signed --authorization-file <path>");
  const canonicalSessionDir = validateCanonicalSessionDir(sessionDir);
  const projectRoot = path.dirname(path.dirname(path.dirname(canonicalSessionDir)));
  const report = invokeExternalLifecycleAuthority({
    action: "reseal-verification-evidence",
    project_root: projectRoot,
    session_dir: canonicalSessionDir,
    authorization_file: path.resolve(authorizationFile),
  });
  try {
    await recoverBuilderFlowSession({ sessionDir: canonicalSessionDir });
  } catch (error) {
    throw new Error(
      `verification evidence reseal was ${report.operation_status}, but the Flow Agents projection requires recovery`,
      { cause: error },
    );
  }
  if (json) console.log(JSON.stringify(report));
  else console.log(report.operation_status === "replayed" ? "Verification evidence reseal was already applied." : "Resealed verification evidence atomically.");
  return 0;
}

async function recoverExactCurrentCompletion(sessionDir: string, argv: string[], json: boolean): Promise<number> {
  const parsed = parseArgs(argv);
  assertOnlyFlags(parsed.flags, verbSpecOptions("recover-exact-current-completion"), "workflow recover-exact-current-completion");
  const authorizationFile = flagString(parsed.flags, "authorization-file");
  if (!authorizationFile) throw new Error("workflow recover-exact-current-completion requires a signed --authorization-file <path>");
  const canonicalSessionDir = validateCanonicalSessionDir(sessionDir);
  const projectRoot = path.dirname(path.dirname(path.dirname(canonicalSessionDir)));
  const report = invokeExternalLifecycleAuthority({
    action: "recover-exact-current-completion", project_root: projectRoot, session_dir: canonicalSessionDir, authorization_file: path.resolve(authorizationFile),
  });
  try {
    await recoverBuilderFlowSession({ sessionDir: canonicalSessionDir });
  } catch (error) {
    throw new Error(`exact-current completion recovery was ${report.operation_status}, but the Flow Agents projection requires recovery`, { cause: error });
  }
  if (json) console.log(JSON.stringify(report));
  else console.log(report.operation_status === "replayed" ? "Exact-current completion recovery was already applied." : "Recovered exact-current completion without rewriting evidence.");
  return 0;
}

function lifecycleRuntimeJsonSha256(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

export function assertRecoveryLedgerCoverage(bundle: JsonRecord, events: JsonRecord[], projectRoot: string, runId: string, subject: string): void {
  const edges = (Array.isArray(bundle.claims) ? bundle.claims as JsonRecord[] : [])
    .filter((claim) => (claim.metadata as JsonRecord | undefined)?.origin === "critique"
      && ((claim.metadata as JsonRecord | undefined)?.critique_resolution as JsonRecord | undefined)?.kind === "cross-reviewer")
    .map((claim) => (claim.metadata as JsonRecord).critique_resolution as JsonRecord);
  const seen = new Set<string>(); let predecessor = "0".repeat(64);
  for (const [index, event] of events.entries()) {
    const edge = event.edge as JsonRecord | undefined;
    const matches = edges.filter((candidate) => isDeepStrictEqual(candidate, edge));
    const signed = event.signed_authorization as JsonRecord | undefined;
    if (matches.length !== 1 || typeof event.event_id !== "string" || seen.has(event.event_id)
        || event.schema_version !== "1.0" || event.sequence !== index + 1 || event.predecessor_hash !== predecessor
        || !["resolve-critique", "repair-critique-resolution-history"].includes(String(event.operation))
        || event.run_id !== runId || event.subject !== subject || !signed || signed.project_root !== projectRoot || signed.run_id !== runId || signed.subject !== subject
        || event.authorization_sha256 !== lifecycleRuntimeJsonSha256(signed)) throw new Error("exact-current completion recovery requires a complete strict resolution ledger");
    const { event_hash: eventHash, ...unsigned } = event;
    if (eventHash !== lifecycleRuntimeJsonSha256(unsigned)) throw new Error("exact-current completion recovery requires a complete strict resolution ledger");
    seen.add(event.event_id);
    predecessor = String(eventHash);
  }
  if (seen.size !== edges.length) throw new Error("exact-current completion recovery requires complete resolution ledger coverage; repair is required");
}

async function recoverExactCurrentCompletionRequest(sessionDir: string, argv: string[]): Promise<number> {
  const parsed = parseArgs(argv);
  assertOnlyFlags(parsed.flags, verbSpecOptions("recover-exact-current-completion-request"), "workflow recover-exact-current-completion-request");
  const hours = Number(flagString(parsed.flags, "expires-in-hours") ?? "24");
  if (!Number.isFinite(hours) || hours <= 0 || hours > 8760) throw new Error("expires-in-hours must be between 0 and 8760");
  const { slug, projectRoot } = readBoundSession(sessionDir);
  const request = await withSubjectLock(path.dirname(sessionDir), slug, async () => {
    const repaired = await recoverBuilderFlowSession({ sessionDir });
    if (!declaredStepBindsInterface(repaired.run.definitionId, repaired.run.state.current_step, "workflow.critique", projectRoot)) {
      throw new Error(`exact-current completion recovery is allowed only at the canonical review gate — a step whose declaring kit binds an expectation to workflow.critique; ${repaired.run.definitionId}/${repaired.run.state.current_step} declares none`);
    }
    const gates = openGates(repaired.run.definition, repaired.run.state) as JsonRecord[];
    if (gates.length !== 1 || typeof gates[0]?.id !== "string") throw new Error("exact-current completion recovery requires exactly one canonical current review gate");
    const bundleBytes = readProtectedRegularFileBytes(path.join(sessionDir, "trust.bundle"), "exact-current completion recovery trust bundle", 4 * 1024 * 1024);
    if (!bundleBytes) throw new Error("exact-current completion recovery requires a current trust.bundle");
    const bundle = JSON.parse(bundleBytes.toString("utf8")) as JsonRecord;
    const ledgerFile = path.join(sessionDir, "lifecycle-authority.resolution-events.json");
    const ledgerBytes = readProtectedRegularFileBytes(ledgerFile, "exact-current completion recovery resolution ledger", 4 * 1024 * 1024, true) ?? Buffer.alloc(0);
    const events = ledgerBytes.length === 0 ? [] : (JSON.parse(ledgerBytes.toString("utf8")) as JsonRecord).events;
    if (!Array.isArray(events)) throw new Error("exact-current completion recovery resolution ledger is invalid");
    const completionBytes = readProtectedRegularFileBytes(path.join(sessionDir, "lifecycle-authority.completion.json"), "exact-current completion recovery stale completion", 256 * 1024);
    if (!completionBytes) throw new Error("exact-current completion recovery requires a stale lifecycle completion");
    const stale = verifyHistoricalLifecycleAuthorityCompletion(JSON.parse(completionBytes.toString("utf8")));
    if (stale.operation_status !== "applied" || stale.run_id !== slug || lifecycleAuthorityCompletionBindsExactState(stale, slug, bundle, events as JsonRecord[])) throw new Error("exact-current completion recovery requires an authenticated stale same-run completion");
    const state = readJsonFile(path.join(sessionDir, "state.json"), "workflow state");
    const subject = Array.isArray(state.work_item_refs) && state.work_item_refs.length === 1 ? String(state.work_item_refs[0]) : "";
    if (!subject || subject !== repaired.run.state.subject) throw new Error("exact-current completion recovery requires one matching canonical subject");
    assertRecoveryLedgerCoverage(bundle, events as JsonRecord[], projectRoot, slug, subject);
    const flowRoot = path.join(projectRoot, ".kontourai", "flow", "runs", slug);
    const manifestBytes = readProtectedRegularFileBytes(path.join(flowRoot, "evidence", "manifest.json"), "exact-current completion recovery Flow manifest", 16 * 1024 * 1024);
    if (!manifestBytes) throw new Error("exact-current completion recovery canonical Flow manifest is missing");
    const definitionBytes = readProtectedRegularFileBytes(path.join(flowRoot, "definition.json"), "exact-current completion recovery Flow definition", 4 * 1024 * 1024);
    const flowStateBytes = readProtectedRegularFileBytes(path.join(flowRoot, "state.json"), "exact-current completion recovery Flow state", 4 * 1024 * 1024);
    if (!definitionBytes || !flowStateBytes) throw new Error("exact-current completion recovery canonical Flow definition or state is missing");
    const definition = JSON.parse(definitionBytes.toString("utf8")) as JsonRecord;
    const flowState = JSON.parse(flowStateBytes.toString("utf8")) as JsonRecord;
    if (flowState.definition_digest !== undefined && flowState.definition_digest !== definitionDigest(definition)) throw new Error("exact-current completion recovery Flow definition does not match the canonical state digest");
    const now = new Date();
    const claims = Array.isArray(bundle.claims) ? bundle.claims as JsonRecord[] : [];
    const critique = critiqueHistoryProjectionSummary(claims);
    const edges = critiqueResolutionEdgeProjectionSummary(claims);
    return buildUnsignedExactCurrentCompletionRecoveryAuthorization({
      project_root: projectRoot, run_id: slug, subject, permitted_transition: "exact-current-completion-only",
      stale_completion_sha256: createHash("sha256").update(completionBytes).digest("hex"), stale_completion_action: stale.action as "resolve-critique" | "repair-critique-resolution-history" | "reseal-verification-evidence" | "recover-exact-current-completion",
      stale_completion_request_sha256: String(stale.request_sha256), stale_completion_result_core_sha256: String(stale.result_core_sha256), stale_completion_coordinator_runtime_sha256: String(stale.coordinator_runtime_sha256),
      current_bundle_sha256: createHash("sha256").update(bundleBytes).digest("hex"), current_ledger_sha256: createHash("sha256").update(ledgerBytes).digest("hex"), current_ledger_length: events.length, current_ledger_tail_hash: String(events.at(-1)?.event_hash ?? "0".repeat(64)),
      critique_projection_sha256: String(critique.digest), resolution_edge_projection_sha256: String(edges.digest), resolution_edge_projection_count: Number(edges.count),
      flow_definition_id: repaired.run.definitionId, flow_definition_sha256: createHash("sha256").update(definitionBytes).digest("hex"), flow_step_id: repaired.run.state.current_step, flow_gate_id: gates[0]!.id as string, flow_gate_policy_sha256: canonicalSha256({ gate_id: gates[0]!.id, requirements: gates[0]!.expects }), flow_run_head: flowRunHead(repaired.run.state), flow_manifest_sha256: createHash("sha256").update(manifestBytes).digest("hex"),
      nonce: `exact-current-recovery-${slug}-${now.getTime()}-${randomBytes(6).toString("hex")}`, requested_at: now.toISOString(), expires_at: new Date(now.getTime() + hours * 3_600_000).toISOString(),
    });
  });
  console.log(JSON.stringify({ authorization: request.unsigned, signing_payload: request.signingPayload }, null, 2));
  return 0;
}

async function resealVerificationEvidenceRequest(sessionDir: string, argv: string[]): Promise<number> {
  const parsed = parseArgs(argv);
  assertOnlyFlags(parsed.flags, verbSpecOptions("reseal-verification-evidence-request"), "workflow reseal-verification-evidence-request");
  const expectation = flagString(parsed.flags, "expectation");
  const requestedStatus = flagString(parsed.flags, "status");
  if (!expectation || !requestedStatus || !flagString(parsed.flags, "summary")) {
    throw new Error("workflow reseal-verification-evidence-request requires --expectation, --status, and --summary");
  }
  const commands = flagList(parsed.flags, "command");
  if (Object.hasOwn(parsed.flags, "command") && commands.length === 0) throw new Error("workflow reseal-verification-evidence-request --command requires a shell command value");
  const { slug, projectRoot } = readBoundSession(sessionDir);
  const hours = Number(flagString(parsed.flags, "expires-in-hours") ?? "24");
  if (!Number.isFinite(hours) || hours <= 0 || hours > 8760) throw new Error("expires-in-hours must be between 0 and 8760");
  const forwarded = stripPublicFlags(argv, new Set(["artifact-root", "session-dir", "json", "expires-in-hours"]));
  const request = await withSubjectLock(path.dirname(sessionDir), slug, async () => {
    const repaired = await recoverBuilderFlowSession({ sessionDir });
    if (!declaredStepBindsInterface(repaired.run.definitionId, repaired.run.state.current_step, "workflow.critique", projectRoot)) {
      throw new Error(`verification evidence reseal is allowed only at the canonical review gate — a step whose declaring kit binds an expectation to workflow.critique; ${repaired.run.definitionId}/${repaired.run.state.current_step} declares none`);
    }
    const currentGates = openGates(repaired.run.definition, repaired.run.state) as JsonRecord[];
    if (currentGates.length !== 1 || typeof currentGates[0]?.id !== "string") {
      throw new Error("verification evidence reseal requires exactly one canonical current review gate");
    }
    const currentGate = currentGates[0]!;
    const currentRequirements = Array.isArray(currentGate.expects) ? currentGate.expects as JsonRecord[] : [];
    const targetRequirements = currentRequirements.filter((requirement) => requirement.id === expectation);
    if (targetRequirements.length !== 1) {
      throw new Error("verification evidence reseal target must occur exactly once in the canonical current verify gate");
    }
    const targetRequirement = targetRequirements[0]!;
    const targetBundleClaim = targetRequirement.bundle_claim as JsonRecord | undefined;
    if (typeof targetBundleClaim?.claimType !== "string" || typeof targetBundleClaim.subjectType !== "string") {
      throw new Error("verification evidence reseal target must declare canonical gate-claim metadata");
    }
    const operation = declaredOperationForExpectation(repaired.run.definitionId, expectation, projectRoot, "verification evidence reseal");
    if (operation) throw new Error(`verification evidence reseal cannot satisfy operation-bound expectation ${expectation}`);
    assertExecuteFailureRouteBeforeMutation(repaired.run.definition as JsonRecord, repaired.run.state.current_step, requestedStatus, flagString(parsed.flags, "route-reason"));
    assertRunnableEvidenceCommands(commands, repaired.projectRoot, expectation === "tests-evidence" && requestedStatus === "pass");
    warnIfEvidenceCommandUnreconcilable(commands, repaired.projectRoot);
    const caller = await assertMatchingAssignmentActor(sessionDir, slug);
    const bundleFile = path.join(sessionDir, "trust.bundle");
    const bundleBytes = readProtectedRegularFileBytes(bundleFile, "verification evidence reseal current trust bundle", 4 * 1024 * 1024);
    if (!bundleBytes) throw new Error("verification evidence reseal requires a current trust.bundle");
    const bundle = JSON.parse(bundleBytes.toString("utf8")) as JsonRecord;
    const ledgerFile = path.join(sessionDir, "lifecycle-authority.resolution-events.json");
    const ledgerBytes = readProtectedRegularFileBytes(ledgerFile, "verification evidence reseal resolution ledger", 4 * 1024 * 1024, true) ?? Buffer.alloc(0);
    const events = ledgerBytes.length === 0 ? [] : ((JSON.parse(ledgerBytes.toString("utf8")) as JsonRecord).events as JsonRecord[]);
    if (!Array.isArray(events)) throw new Error("verification evidence reseal resolution ledger is invalid");
    const completionBytes = readProtectedRegularFileBytes(path.join(sessionDir, "lifecycle-authority.completion.json"), "verification evidence reseal current completion", 256 * 1024);
    if (!completionBytes) throw new Error("verification evidence reseal requires a current lifecycle completion");
    const completion = verifyLifecycleAuthorityCompletion(JSON.parse(completionBytes.toString("utf8")));
    if (!lifecycleAuthorityCompletionBindsExactState(completion, slug, bundle, events)) throw new Error("verification evidence reseal current completion does not bind the exact bundle and resolution ledger");
    const flowRoot = path.join(projectRoot, ".kontourai", "flow", "runs", slug);
    const manifestBytes = readProtectedRegularFileBytes(path.join(flowRoot, "evidence", "manifest.json"), "verification evidence reseal Flow manifest", 16 * 1024 * 1024);
    if (!manifestBytes) throw new Error("verification evidence reseal canonical Flow manifest is missing");
    const staged = await stageWorkflowEvidenceCandidate(sessionDir, [
      "record-gate-claim", sessionDir, ...forwarded, "--actor", caller.actorKey, "--flow-run-head", caller.expectedRunHead,
    ]);
    if (staged.bytes.length === 0) throw new Error("verification evidence reseal writer produced no candidate bytes");
    if (!fs.readFileSync(bundleFile).equals(bundleBytes)
        || !fs.readFileSync(path.join(flowRoot, "evidence", "manifest.json")).equals(manifestBytes)
        || !(readProtectedRegularFileBytes(path.join(sessionDir, "lifecycle-authority.completion.json"), "verification evidence reseal current completion", 256 * 1024)?.equals(completionBytes))) {
      throw new Error("verification evidence reseal preimage changed while staging the candidate");
    }
    const candidateBundle = JSON.parse(staged.bytes.toString("utf8")) as JsonRecord;
    const currentClaims = Array.isArray(bundle.claims) ? bundle.claims as JsonRecord[] : [];
    const candidateClaims = Array.isArray(candidateBundle.claims) ? candidateBundle.claims as JsonRecord[] : [];
    const claimExpectation = (claim: JsonRecord): string | null => {
      const metadata = claim.metadata as JsonRecord | undefined;
      const gateClaim = metadata?.gate_claim as JsonRecord | undefined;
      return typeof gateClaim?.expectation_id === "string" ? gateClaim.expectation_id : null;
    };
    const predecessorMatches = currentClaims.map((claim, index) => ({ claim, index })).filter(({ claim }) => claimExpectation(claim) === expectation);
    const currentMatches = candidateClaims.map((claim, index) => ({ claim, index })).filter(({ claim }) => claimExpectation(claim) === expectation);
    if (predecessorMatches.length !== 1 || currentMatches.length !== 1
        || currentClaims.length !== candidateClaims.length
        || predecessorMatches[0]!.index !== currentMatches[0]!.index) {
      throw new Error(`verification evidence reseal requires exactly one in-place target expectation claim replacement (predecessor=${predecessorMatches.length}, current=${currentMatches.length}, claims=${currentClaims.length}->${candidateClaims.length})`);
    }
    const predecessorClaim = predecessorMatches[0]!;
    const currentClaim = currentMatches[0]!;
    currentClaims.forEach((claim, index) => {
      if (index !== predecessorClaim.index && JSON.stringify(claim) !== JSON.stringify(candidateClaims[index])) {
        throw new Error("verification evidence reseal writer changed the ordered claim set outside the target expectation");
      }
    });
    for (const [label, claim] of [["predecessor", predecessorClaim.claim], ["current", currentClaim.claim]] as const) {
      if (typeof claim.id !== "string" || !claim.id || typeof claim.status !== "string" || !claim.status) {
        throw new Error(`verification evidence reseal ${label} claim identity or status is invalid`);
      }
      const metadata = claim.metadata as JsonRecord | undefined;
      const gateClaim = metadata?.gate_claim as JsonRecord | undefined;
      if (gateClaim?.expectation_id !== targetRequirement.id
          || gateClaim?.step_id !== repaired.run.state.current_step
          || gateClaim?.claim_type !== targetBundleClaim.claimType
          || gateClaim?.subject_type !== targetBundleClaim.subjectType) {
        throw new Error(`verification evidence reseal ${label} claim does not bind the canonical current verify gate requirement`);
      }
    }
    const state = readJsonFile(path.join(sessionDir, "state.json"), "workflow state");
    const subject = Array.isArray(state.work_item_refs) && state.work_item_refs.length === 1 ? String(state.work_item_refs[0]) : "";
    if (!subject || subject !== repaired.run.state.subject) throw new Error("verification evidence reseal requires one matching canonical subject");
    const now = new Date();
    return buildUnsignedVerificationEvidenceResealAuthorization({
      project_root: projectRoot,
      run_id: slug,
      subject,
      assignment_generation_sha256: caller.assignmentSnapshot.rawSha256,
      assignment_actor_key: caller.assignmentActorKey,
      assignment_actor: caller.assignmentActor,
      preimage_bundle_sha256: createHash("sha256").update(bundleBytes).digest("hex"),
      candidate_bundle_sha256: staged.digest,
      candidate_transaction_id: staged.transaction_id,
      preimage_ledger_sha256: createHash("sha256").update(ledgerBytes).digest("hex"),
      preimage_ledger_length: events.length,
      preimage_ledger_tail_hash: String(events.at(-1)?.event_hash ?? "0".repeat(64)),
      current_completion_sha256: createHash("sha256").update(completionBytes).digest("hex"),
      current_completion_request_sha256: String(completion.request_sha256),
      current_completion_result_core_sha256: String(completion.result_core_sha256),
      flow_definition_id: repaired.run.definitionId,
      flow_step_id: repaired.run.state.current_step,
      flow_gate_id: currentGate.id as string,
      flow_run_head: caller.expectedRunHead,
      flow_manifest_sha256: createHash("sha256").update(manifestBytes).digest("hex"),
      critique_projection_sha256: String(critiqueHistoryProjectionSummary(Array.isArray(bundle.claims) ? bundle.claims as JsonRecord[] : []).digest),
      target_expectation_id: expectation,
      predecessor_claim_id: String(predecessorClaim.claim.id),
      predecessor_claim_status: String(predecessorClaim.claim.status),
      predecessor_claim_sha256: createHash("sha256").update(JSON.stringify(predecessorClaim.claim)).digest("hex"),
      predecessor_claim_index: predecessorClaim.index,
      current_claim_id: String(currentClaim.claim.id),
      current_claim_status: String(currentClaim.claim.status),
      current_claim_sha256: createHash("sha256").update(JSON.stringify(currentClaim.claim)).digest("hex"),
      current_claim_index: currentClaim.index,
      claim_delta: "replace",
      nonce: `verification-reseal-${slug}-${now.getTime()}-${randomBytes(6).toString("hex")}`,
      requested_at: now.toISOString(),
      expires_at: new Date(now.getTime() + hours * 3_600_000).toISOString(),
    });
  });
  console.log(JSON.stringify({ authorization: request.unsigned, signing_payload: request.signingPayload }, null, 2));
  return 0;
}

type CommandObservationReport = { ordinal: number; observation_id: string; exit_code: number; output_sha256: string; outcome: "pass" | "fail" };
type EvidenceReceipt = {
  runId: string; subject: string | null; gateId: string; stepId: string | null; expectedRunHead: string;
  expectationIds: string[]; expectation: string; visit: { enteredAt: number; initial: boolean };
  recordedAt: string | null; digest: string; claimSubject: string | null; claimStepId: string | null;
  claimExpectation: string | null; claimRunHead: string | null;
};
type EvidenceReport = { run_id: string; status: string; current_step: string; attached: boolean; awaiting_evidence: boolean; next_action: unknown; gate_verdict: { requested_status: string; persisted_value: string | null; persisted_status: string | null }; command_observations: CommandObservationReport[]; recovery?: { committed: boolean; retry: "none" } };
type EvidenceTransactionSuccess = { state: "attached" | "recovered"; report: EvidenceReport };
type EvidenceTransactionFailure = { state: "safely_rolled_back" | "recovery_required"; error: unknown };
type EvidenceTransactionResult = EvidenceTransactionSuccess | EvidenceTransactionFailure;
/** Test-only fault boundary for the otherwise atomic public-evidence transaction. */
export let workflowEvidenceTransactionTestHooks: {
  afterRecord?: () => void | Promise<void>; beforePostconditions?: () => void | Promise<void>; beforeSidecarRead?: () => void | Promise<void>;
  afterCandidateResourceAcquired?: (resource: "artifact-directory" | "session-directory" | "trust-snapshot" | "abort-capability" | "candidate-directory" | "candidate-file") => void;
  candidateWrite?: typeof fs.writeSync;
  beforeCandidateReread?: (descriptor: number) => void;
  beforeCandidateCommit?: () => void;
  candidateCommitWrite?: typeof fs.writeSync;
  beforeCanonicalCommitReread?: (descriptor: number) => void;
  afterCanonicalCreate?: (canonicalFile: string) => void;
  beforeCandidateCommitDirectoryFsync?: () => void;
  afterCandidateCommitDirectoryFsync?: () => void;
  candidateResourceClose?: (resource: "canonical-trust" | "trust-snapshot" | "candidate-file" | "candidate-directory" | "session-directory" | "artifact-directory") => void;
  candidateResourceClosed?: (resource: "canonical-trust" | "trust-snapshot" | "candidate-file" | "candidate-directory" | "session-directory" | "artifact-directory") => void;
} | undefined;
export function setWorkflowEvidenceTransactionTestHooksForTest(hooks: typeof workflowEvidenceTransactionTestHooks): void {
  workflowEvidenceTransactionTestHooks = hooks;
}

export type StagedWorkflowEvidenceCandidate = { transaction_id: string; directory: string; file: string; digest: string; bytes: Buffer };
type StagedWorkflowEvidenceContext = StagedWorkflowEvidenceCandidate & {
  writerError: unknown | null;
  abortCapability: WriterTransactionAbortCapability;
  descriptor: number;
  identity: { dev: number; ino: number };
  sessionDescriptor: number;
  sessionIdentity: { dev: number; ino: number };
  baseline: { exists: boolean; descriptor: number | null; identity: { dev: number; ino: number } | null; bytes: Buffer | null; digest: string | null };
};
class StagedEvidenceSetupRecoveryRequiredError extends Error {}

/** Wave-2 internal seam. Candidates are retained audit residue and never become authoritative here. */
export async function stageWorkflowEvidenceCandidate(sessionDir: string, argv: string[]): Promise<StagedWorkflowEvidenceCandidate> {
  return withStagedWorkflowEvidenceCandidate(sessionDir, argv, async ({ writerError, abortCapability: _abortCapability, descriptor: _descriptor, identity: _identity, sessionDescriptor: _sessionDescriptor, sessionIdentity: _sessionIdentity, baseline: _baseline, ...candidate }) => {
    if (writerError) throw writerError;
    return candidate;
  });
}

async function withStagedWorkflowEvidenceCandidate<T>(
  sessionDir: string,
  argv: string[],
  consume: (candidate: StagedWorkflowEvidenceContext) => Promise<T>,
): Promise<T> {
  const transactionId = randomBytes(16).toString("hex");
  let artifactDescriptor: number | null = null;
  let sessionDescriptor: number | null = null;
  let trustDescriptor: number | null = null;
  let trustBytes: Buffer | null = null;
  let trustIdentity: { dev: number; ino: number } | null = null;
  let candidateDirectoryDescriptor: number | null = null;
  let candidateDescriptor: number | null = null;
  let candidateDirectory = "";
  let candidateFile = "";
  let abortCapability: WriterTransactionAbortCapability | null = null;
  let primaryError: unknown = null;
  let result: T | undefined;
  let hasResult = false;
  try {
    const artifactRoot = path.dirname(sessionDir);
    artifactDescriptor = openStableDirectoryDescriptor(artifactRoot, "artifact root");
    workflowEvidenceTransactionTestHooks?.afterCandidateResourceAcquired?.("artifact-directory");
    sessionDescriptor = openStableDirectoryDescriptor(sessionDir, "session directory");
    workflowEvidenceTransactionTestHooks?.afterCandidateResourceAcquired?.("session-directory");

    const canonical = path.join(sessionDir, "trust.bundle");
    try {
      const current = fs.lstatSync(canonical);
      if (current.isSymbolicLink() || !current.isFile()) {
        throw new StagedEvidenceSetupRecoveryRequiredError("workflow evidence canonical trust entry is present or uncertain; no retry is required");
      }
      trustDescriptor = fs.openSync(canonical, fs.constants.O_RDWR | fs.constants.O_NOFOLLOW);
      const stat = fs.fstatSync(trustDescriptor);
      if (!stat.isFile() || stat.dev !== current.dev || stat.ino !== current.ino) throw new StagedEvidenceSetupRecoveryRequiredError("workflow evidence canonical trust identity is uncertain; no retry is required");
      trustIdentity = { dev: stat.dev, ino: stat.ino };
      trustBytes = readDescriptorBytes(trustDescriptor);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        if (error instanceof StagedEvidenceSetupRecoveryRequiredError) throw error;
        throw new StagedEvidenceSetupRecoveryRequiredError(`workflow evidence canonical trust presence is uncertain; no retry is required: ${errorMessage(error)}`);
      }
      trustDescriptor = null;
    }
    workflowEvidenceTransactionTestHooks?.afterCandidateResourceAcquired?.("trust-snapshot");

    abortCapability = createWriterTransactionAbortCapability(sessionDir);
    workflowEvidenceTransactionTestHooks?.afterCandidateResourceAcquired?.("abort-capability");

    candidateDirectory = path.join(sessionDir, `.workflow-evidence-transaction-${transactionId}`);
    fs.mkdirSync(candidateDirectory, { mode: 0o700 });
    candidateDirectoryDescriptor = openStableDirectoryDescriptor(candidateDirectory, "candidate directory");
    workflowEvidenceTransactionTestHooks?.afterCandidateResourceAcquired?.("candidate-directory");

    candidateFile = path.join(candidateDirectory, "trust.bundle.candidate");
    candidateDescriptor = fs.openSync(candidateFile, fs.constants.O_RDWR | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW, 0o600);
    const candidateStat = fs.fstatSync(candidateDescriptor);
    const candidateParentStat = fs.fstatSync(candidateDirectoryDescriptor);
    const sessionStat = fs.fstatSync(sessionDescriptor);
    if (!candidateStat.isFile() || !candidateParentStat.isDirectory()) throw new Error("workflow evidence candidate resources are not regular file/directory descriptors");
    workflowEvidenceTransactionTestHooks?.afterCandidateResourceAcquired?.("candidate-file");

    const writerTarget: TrustBundleWriterTarget = {
      file: candidateFile,
      descriptor: candidateDescriptor,
      identity: { dev: candidateStat.dev, ino: candidateStat.ino },
      parentDescriptor: candidateDirectoryDescriptor,
      parentIdentity: { dev: candidateParentStat.dev, ino: candidateParentStat.ino },
      write: workflowEvidenceTransactionTestHooks?.candidateWrite,
      beforeReread: workflowEvidenceTransactionTestHooks?.beforeCandidateReread,
    };
    let writerError: unknown | null = null;
    try { await mainFromPublicWorkflow(argv, { writerTransactionId: transactionId, writerTarget }); }
    catch (error) { writerError = error; }
    const bytes = readDescriptorBytes(candidateDescriptor);
    if (bytes.length > 0) fs.fsyncSync(candidateDirectoryDescriptor);
    result = await consume({
      transaction_id: transactionId,
      directory: candidateDirectory,
      file: candidateFile,
      digest: createHash("sha256").update(bytes).digest("hex"),
      bytes,
      writerError,
      abortCapability,
      descriptor: candidateDescriptor,
      identity: { dev: candidateStat.dev, ino: candidateStat.ino },
      sessionDescriptor,
      sessionIdentity: { dev: sessionStat.dev, ino: sessionStat.ino },
      baseline: {
        exists: trustDescriptor !== null,
        descriptor: trustDescriptor,
        identity: trustIdentity,
        bytes: trustBytes,
        digest: trustBytes ? createHash("sha256").update(trustBytes).digest("hex") : null,
      },
    });
    hasResult = true;
  } catch (error) {
    primaryError = error;
    if (candidateDirectory && abortCapability) {
      const aborted = appendWriterTransactionAbort(abortCapability, transactionId, new Date().toISOString());
      if (!aborted) primaryError = new StagedEvidenceSetupRecoveryRequiredError(`workflow evidence staged setup failed and its correlated abort could not be persisted: ${errorMessage(error)}`);
    }
  }
  const cleanupFailures = closeCandidateResources([
    [candidateDescriptor, "candidate-file"],
    [candidateDirectoryDescriptor, "candidate-directory"],
    [trustDescriptor, "trust-snapshot"],
    [sessionDescriptor, "session-directory"],
    [artifactDescriptor, "artifact-directory"],
  ]);
  if (primaryError !== null) {
    if (cleanupFailures.length > 0) {
      process.stderr.write("[workflow evidence] cleanup uncertainty retained recovery residue after the primary outcome\n");
      throw cleanupUncertaintyError(primaryError, cleanupFailures);
    }
    throw primaryError;
  }
  if (!hasResult) throw new Error("workflow evidence staging completed without a transaction result");
  const completedResult = result as T;
  if (cleanupFailures.length === 0) return completedResult;
  if (isEvidenceTransactionFailure(completedResult)) {
    return { ...completedResult, error: cleanupUncertaintyError(completedResult.error, cleanupFailures) } as T;
  }
  throw new StagedEvidenceSetupRecoveryRequiredError(`workflow evidence cleanup uncertainty requires recovery; no retry is required (${cleanupFailures.join(", ")})`);
}

type CandidateResourceName = "canonical-trust" | "trust-snapshot" | "candidate-file" | "candidate-directory" | "session-directory" | "artifact-directory";

function isEvidenceTransactionFailure(value: unknown): value is EvidenceTransactionFailure {
  return typeof value === "object" && value !== null
    && (value as { state?: unknown }).state !== "attached"
    && (value as { state?: unknown }).state !== "recovered"
    && ((value as { state?: unknown }).state === "safely_rolled_back" || (value as { state?: unknown }).state === "recovery_required")
    && "error" in value;
}

function cleanupUncertaintyError(primary: unknown, cleanupFailures: readonly CandidateResourceName[]): Error {
  const message = `${errorMessage(primary)}; workflow evidence cleanup uncertainty requires recovery; no retry is required (${cleanupFailures.join(", ")})`;
  return primary instanceof StagedEvidenceSetupRecoveryRequiredError
    ? new StagedEvidenceSetupRecoveryRequiredError(message, { cause: primary })
    : new Error(message, { cause: primary });
}

/** Close every acquired descriptor even when a prior close is uncertain. */
function closeCandidateResources(resources: readonly (readonly [number | null, CandidateResourceName])[]): CandidateResourceName[] {
  const failures: CandidateResourceName[] = [];
  for (const [descriptor, resource] of resources) {
    if (descriptor === null) continue;
    try {
      workflowEvidenceTransactionTestHooks?.candidateResourceClose?.(resource);
      fs.closeSync(descriptor);
    } catch {
      failures.push(resource);
    } finally {
      try { workflowEvidenceTransactionTestHooks?.candidateResourceClosed?.(resource); }
      catch { if (!failures.includes(resource)) failures.push(resource); }
    }
  }
  return failures;
}

function openStableDirectoryDescriptor(directory: string, label: string): number {
  const descriptor = fs.openSync(directory, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
  try {
    const opened = fs.fstatSync(descriptor);
    const current = fs.lstatSync(directory);
    if (!opened.isDirectory() || current.isSymbolicLink() || !current.isDirectory() || opened.dev !== current.dev || opened.ino !== current.ino) {
      throw new Error(`workflow evidence ${label} must be a stable non-symlink directory`);
    }
    return descriptor;
  } catch (error) {
    fs.closeSync(descriptor);
    throw error;
  }
}

function commitStagedWorkflowEvidence(candidate: StagedWorkflowEvidenceContext, canonicalFile: string): void {
  workflowEvidenceTransactionTestHooks?.beforeCandidateCommit?.();
  assertPinnedSessionPathIdentity(candidate, path.dirname(canonicalFile));
  const candidateBytes = readDescriptorBytes(candidate.descriptor);
  const digest = createHash("sha256").update(candidateBytes).digest("hex");
  const candidateStat = fs.fstatSync(candidate.descriptor);
  if (!candidateStat.isFile() || candidateStat.dev !== candidate.identity.dev || candidateStat.ino !== candidate.identity.ino || digest !== candidate.digest) {
    throw new Error("workflow evidence candidate descriptor identity or bytes changed before commit");
  }
  if (candidate.baseline.exists) {
    assertCanonicalBaselineUnchanged(candidate, canonicalFile);
    const descriptor = candidate.baseline.descriptor!;
    writeDescriptorFully(descriptor, candidateBytes);
    fs.ftruncateSync(descriptor, candidateBytes.length);
    fs.fsyncSync(descriptor);
    if (!readDescriptorBytes(descriptor).equals(candidateBytes)) throw new Error("workflow evidence canonical trust reread did not match committed candidate bytes");
    const current = fs.lstatSync(canonicalFile);
    const identity = candidate.baseline.identity!;
    if (current.isSymbolicLink() || !current.isFile() || current.dev !== identity.dev || current.ino !== identity.ino) {
      throw new Error("workflow evidence canonical trust pathname changed during pinned-descriptor commit");
    }
  } else {
    assertCanonicalAbsent(canonicalFile);
    let canonicalDescriptor: number | null = null;
    let commitError: unknown = null;
    try {
      canonicalDescriptor = fs.openSync(canonicalFile, fs.constants.O_RDWR | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW, 0o600);
      const canonicalIdentity = descriptorIdentity(canonicalDescriptor, "workflow evidence exclusively-created canonical trust");
      workflowEvidenceTransactionTestHooks?.afterCanonicalCreate?.(canonicalFile);
      assertPinnedSessionPathIdentity(candidate, path.dirname(canonicalFile));
      writeDescriptorFully(canonicalDescriptor, candidateBytes, workflowEvidenceTransactionTestHooks?.candidateCommitWrite);
      fs.ftruncateSync(canonicalDescriptor, candidateBytes.length);
      fs.fsyncSync(canonicalDescriptor);
      workflowEvidenceTransactionTestHooks?.beforeCanonicalCommitReread?.(canonicalDescriptor);
      assertCanonicalDescriptorBytes(canonicalDescriptor, canonicalIdentity, candidateBytes, candidate.digest, canonicalFile);
      assertCanonicalPathIdentity(canonicalFile, canonicalIdentity);
      workflowEvidenceTransactionTestHooks?.beforeCandidateCommitDirectoryFsync?.();
      fs.fsyncSync(candidate.sessionDescriptor);
      workflowEvidenceTransactionTestHooks?.afterCandidateCommitDirectoryFsync?.();
      assertPinnedSessionPathIdentity(candidate, path.dirname(canonicalFile));
      assertCanonicalDescriptorBytes(canonicalDescriptor, canonicalIdentity, candidateBytes, candidate.digest, canonicalFile);
      assertCanonicalPathIdentity(canonicalFile, canonicalIdentity);
    } catch (error) {
      commitError = new Error(`workflow evidence exclusively-created canonical commit requires recovery without retry: ${errorMessage(error)}`, { cause: error });
    } finally {
      const cleanupFailures = closeCandidateResources([[canonicalDescriptor, "canonical-trust"]]);
      if (cleanupFailures.length > 0) {
        commitError = commitError === null
          ? new Error(`workflow evidence exclusively-created canonical commit requires recovery without retry: cleanup uncertainty (${cleanupFailures.join(", ")})`)
          : cleanupUncertaintyError(commitError, cleanupFailures);
      }
    }
    if (commitError !== null) throw commitError;
    return;
  }
  workflowEvidenceTransactionTestHooks?.beforeCandidateCommitDirectoryFsync?.();
  fs.fsyncSync(candidate.sessionDescriptor);
  workflowEvidenceTransactionTestHooks?.afterCandidateCommitDirectoryFsync?.();
  assertPinnedSessionPathIdentity(candidate, path.dirname(canonicalFile));
}

/** Detects persistent cooperative pathname drift; it is not an atomic defense against hostile same-user ABA. */
function assertPinnedSessionPathIdentity(candidate: StagedWorkflowEvidenceContext, sessionDir: string): void {
  const descriptor = fs.fstatSync(candidate.sessionDescriptor);
  let current: fs.Stats;
  try {
    current = fs.lstatSync(sessionDir);
  } catch {
    throw new Error("workflow evidence pinned session directory pathname changed");
  }
  if (!descriptor.isDirectory() || !current.isDirectory() || current.isSymbolicLink()
    || descriptor.dev !== candidate.sessionIdentity.dev || descriptor.ino !== candidate.sessionIdentity.ino
    || current.dev !== candidate.sessionIdentity.dev || current.ino !== candidate.sessionIdentity.ino) {
    throw new Error("workflow evidence pinned session directory pathname changed");
  }
}

function assertCanonicalBaselineUnchanged(candidate: StagedWorkflowEvidenceContext, canonicalFile: string): void {
  if (!candidate.baseline.exists) {
    assertCanonicalAbsent(canonicalFile);
    return;
  }
  const identity = candidate.baseline.identity!;
  const descriptor = fs.fstatSync(candidate.baseline.descriptor!);
  const current = fs.lstatSync(canonicalFile);
  if (!descriptor.isFile() || current.isSymbolicLink() || !current.isFile()
    || descriptor.dev !== identity.dev || descriptor.ino !== identity.ino
    || current.dev !== identity.dev || current.ino !== identity.ino
    || createHash("sha256").update(readDescriptorBytes(candidate.baseline.descriptor!)).digest("hex") !== candidate.baseline.digest) {
    throw new Error("workflow evidence canonical trust baseline changed");
  }
}

function assertCanonicalAbsent(canonicalFile: string): void {
  try {
    fs.lstatSync(canonicalFile);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw new Error(`workflow evidence canonical trust absence is uncertain: ${errorMessage(error)}`);
  }
  throw new Error("workflow evidence canonical trust appeared after absent baseline");
}

function descriptorIdentity(descriptor: number, label: string): { dev: number; ino: number } {
  const stat = fs.fstatSync(descriptor);
  if (!stat.isFile()) throw new Error(`${label} is not a regular descriptor`);
  return { dev: stat.dev, ino: stat.ino };
}

function assertCanonicalPathIdentity(canonicalFile: string, identity: { dev: number; ino: number }): void {
  const current = fs.lstatSync(canonicalFile);
  if (current.isSymbolicLink() || !current.isFile() || current.dev !== identity.dev || current.ino !== identity.ino) {
    throw new Error("workflow evidence canonical trust pathname changed after exclusive creation");
  }
}

function assertCanonicalDescriptorBytes(descriptor: number, identity: { dev: number; ino: number }, expected: Buffer, expectedDigest: string, canonicalFile: string): void {
  const current = descriptorIdentity(descriptor, "workflow evidence canonical trust");
  if (current.dev !== identity.dev || current.ino !== identity.ino) throw new Error("workflow evidence canonical trust descriptor identity changed after exclusive creation");
  const bytes = readDescriptorBytes(descriptor);
  if (!bytes.equals(expected) || createHash("sha256").update(bytes).digest("hex") !== expectedDigest) {
    throw new Error("workflow evidence canonical trust reread did not match the staged candidate bytes");
  }
  assertCanonicalPathIdentity(canonicalFile, identity);
}

function writeDescriptorFully(descriptor: number, bytes: Buffer, write: typeof fs.writeSync = fs.writeSync): void {
  let offset = 0;
  while (offset < bytes.length) {
    const count = write(descriptor, bytes, offset, bytes.length - offset, offset);
    if (!Number.isSafeInteger(count) || count <= 0) throw new Error("workflow evidence canonical trust write returned zero or invalid byte count");
    offset += count;
  }
}

async function runEvidenceTransaction(input: {
  sessionDir: string; slug: string; projectRoot: string; callerActor: string; expectedRunHead: string; forwarded: string[];
  expectation: string; requestedStatus: string; beforeRun: Awaited<ReturnType<typeof recoverBuilderFlowSession>>["run"];
  beforeCanonicalMutation?: () => void;
}): Promise<EvidenceTransactionResult> {
  const trustBundleFile = path.join(input.sessionDir, "trust.bundle");
  const beforeEvidence = manifestEvidenceIdentity(input.beforeRun.manifest);
  const preMutationReceipt = captureEvidenceReceipt(input.beforeRun, input.expectation, input.expectedRunHead);
  try {
    return await withStagedWorkflowEvidenceCandidate(input.sessionDir, [
      "record-gate-claim", input.sessionDir, ...input.forwarded, "--actor", input.callerActor,
      "--flow-run-head", input.expectedRunHead,
    ], async (candidate) => {
      let receipt: EvidenceReceipt | null = null;
      let commitAttempted = false;
      let commitSucceeded = false;
      try {
        if (candidate.writerError) throw candidate.writerError;
        if (candidate.bytes.length === 0) throw new Error("workflow evidence staged writer produced no candidate bytes");
        await workflowEvidenceTransactionTestHooks?.afterRecord?.();
        receipt = receiptForGateClaim(candidate.file, preMutationReceipt, candidate.digest);
        const commitCanonicalEvidence = async (): Promise<EvidenceTransactionSuccess> => {
          input.beforeCanonicalMutation?.();
          const synchronized = await syncBuilderFlowSession({
            sessionDir: input.sessionDir,
            expectedRunHead: input.expectedRunHead,
            stagedTrustBundle: { file: candidate.file, descriptor: candidate.descriptor, identity: candidate.identity, expectedSha256: candidate.digest },
          });
          if (synchronized.attached) {
            receipt = { ...receipt!, expectationIds: [...(synchronized.attachmentExpectationIds ?? [])] };
          }
          const run = await loadBuilderFlowRun({ cwd: input.projectRoot, runId: input.slug });
          await workflowEvidenceTransactionTestHooks?.beforePostconditions?.();
          assertEvidencePostconditions(synchronized.attached, beforeEvidence, run, receipt!);
          commitAttempted = true;
          commitStagedWorkflowEvidence(candidate, trustBundleFile);
          commitSucceeded = true;
          await workflowEvidenceTransactionTestHooks?.beforeSidecarRead?.();
          const updatedSidecar = readBoundSession(input.sessionDir).sidecar;
          const gateVerdict = readGateVerdict(trustBundleFile, input.expectation);
          return {
            state: "attached",
            report: immutableReport({
              run_id: run.runId, status: run.state.status, current_step: run.state.current_step,
              attached: synchronized.attached, awaiting_evidence: !synchronized.attached,
              next_action: updatedSidecar.next_action ?? null,
              gate_verdict: { requested_status: input.requestedStatus, persisted_value: gateVerdict.value, persisted_status: gateVerdict.status },
              command_observations: gateVerdict.observations,
            }),
          };
        };
        return await commitCanonicalEvidence();
      } catch (error) {
        const attachment = receipt
          ? await canonicalEvidenceAttachment(input.projectRoot, input.slug, receipt, beforeEvidence)
          : await canonicalManifestStillUnchanged(input.projectRoot, input.slug, beforeEvidence) ? "unattached" : "unknown";
        if (attachment === "attached") {
          if (commitAttempted && !commitSucceeded) return { state: "recovery_required", error: new Error(`workflow evidence is canonically attached; no retry is required, but candidate commit needs recovery: ${errorMessage(error)}`) };
          try {
            if (!commitSucceeded) {
              commitAttempted = true;
              commitStagedWorkflowEvidence(candidate, trustBundleFile);
              commitSucceeded = true;
            }
            const recovered = await recoverBuilderFlowSession({ sessionDir: input.sessionDir });
            const gateVerdict = readGateVerdict(trustBundleFile, receipt!.expectation);
            return {
              state: "recovered",
              report: immutableReport({
                run_id: recovered.run.runId, status: recovered.run.state.status, current_step: recovered.run.state.current_step,
                attached: true, awaiting_evidence: false, next_action: recovered.projection.next_action ?? null,
                gate_verdict: { requested_status: input.requestedStatus, persisted_value: gateVerdict.value, persisted_status: gateVerdict.status },
                command_observations: gateVerdict.observations, recovery: { committed: true, retry: "none" },
              }),
            };
          } catch (commitError) {
            return { state: "recovery_required", error: new Error(`workflow evidence is canonically attached; no retry is required: ${errorMessage(commitError)}`) };
          }
        }
        if (attachment !== "unattached") return { state: "recovery_required", error };
        try {
          assertCanonicalBaselineUnchanged(candidate, trustBundleFile);
          if (!appendWriterTransactionAbort(candidate.abortCapability, candidate.transaction_id, new Date().toISOString())) {
            return { state: "recovery_required", error: new Error(`workflow evidence retained staged candidate but could not append its correlated abort marker: ${errorMessage(error)}`) };
          }
          return { state: "safely_rolled_back", error };
        } catch (abortError) {
          return { state: "recovery_required", error: evidenceRollbackError(error, abortError) };
        }
      }
    });
  } catch (error) {
    return error instanceof StagedEvidenceSetupRecoveryRequiredError
      ? { state: "recovery_required", error }
      : { state: "safely_rolled_back", error };
  }
}

async function canonicalManifestStillUnchanged(projectRoot: string, slug: string, beforeEvidence: readonly JsonRecord[]): Promise<boolean> {
  try {
    const raw = await withFlowRunRecoveryFenceReadAsync(projectRoot, slug, () => loadRun(slug, projectRoot));
    return isDeepStrictEqual(manifestEvidenceIdentity(raw.manifest as JsonRecord), beforeEvidence);
  } catch { return false; }
}

function readDescriptorBytes(descriptor: number): Buffer {
  const stat = fs.fstatSync(descriptor);
  if (!stat.isFile() || stat.size > Number.MAX_SAFE_INTEGER) throw new Error("workflow evidence expected a readable regular file descriptor");
  const bytes = Buffer.alloc(stat.size);
  let offset = 0;
  while (offset < bytes.length) {
    const read = fs.readSync(descriptor, bytes, offset, bytes.length - offset, offset);
    if (read === 0) throw new Error("workflow evidence encountered a short descriptor read");
    offset += read;
  }
  return bytes;
}

function captureEvidenceReceipt(
  beforeRun: Awaited<ReturnType<typeof recoverBuilderFlowSession>>["run"], expectation: string, expectedRunHead: string,
): Omit<EvidenceReceipt, "recordedAt" | "digest" | "claimSubject" | "claimStepId" | "claimExpectation" | "claimRunHead"> {
  if (flowRunHead(beforeRun.state) !== expectedRunHead) {
    throw new Error("workflow evidence cannot bind a stale canonical Flow run head");
  }
  const gates = openGates(beforeRun.definition, beforeRun.state) as Array<JsonRecord>;
  if (gates.length !== 1) throw new Error("workflow evidence requires exactly one canonical open gate before recording a claim");
  const gate = gates[0]!;
  const gateId = typeof gate.id === "string" ? gate.id : null;
  const stepId = typeof gate.step === "string" ? gate.step : null;
  if (!gateId || !stepId) throw new Error("workflow evidence cannot bind a canonical gate identifier and step");
  const expectationIds = (expectationsForGate(gate as never, beforeRun.config) as Array<JsonRecord>)
    .filter((candidate) => candidate.required === true || candidate.id === expectation)
    .map((candidate) => typeof candidate.id === "string" ? candidate.id : null);
  if (expectationIds.some((id) => !id) || new Set(expectationIds).size !== expectationIds.length || !expectationIds.includes(expectation)) {
    throw new Error("workflow evidence cannot bind an exact canonical expectation set");
  }
  return {
    runId: beforeRun.runId,
    subject: typeof beforeRun.state.subject === "string" ? beforeRun.state.subject : null,
    gateId,
    stepId,
    expectedRunHead,
    expectationIds: (expectationIds as string[]).sort(),
    expectation,
    visit: currentGateVisit(beforeRun.state, stepId),
  };
}

function receiptForGateClaim(
  bundleFile: string,
  canonical: Omit<EvidenceReceipt, "recordedAt" | "digest" | "claimSubject" | "claimStepId" | "claimExpectation" | "claimRunHead">,
  digest: string,
): EvidenceReceipt {
  const gate = readGateClaim(bundleFile, canonical.expectation);
  const metadata = gate.metadata as JsonRecord;
  const gateClaim = metadata.gate_claim as JsonRecord;
  return {
    ...canonical,
    recordedAt: typeof gateClaim.recorded_at === "string" ? gateClaim.recorded_at : null,
    digest,
    claimSubject: typeof metadata.workflow_subject_ref === "string" ? metadata.workflow_subject_ref : null,
    claimStepId: typeof gateClaim.step_id === "string" ? gateClaim.step_id : null,
    claimExpectation: typeof gateClaim.expectation_id === "string" ? gateClaim.expectation_id : null,
    claimRunHead: typeof gateClaim.flow_run_head === "string" ? gateClaim.flow_run_head : null,
  };
}

/**
 * Exact, deliberately conservative classifier used after a failed public-evidence
 * transaction.  It has no transition scan: the receipt's visit boundary was
 * captured by the runtime before the writer was invoked.
 */
export function classifyCanonicalEvidenceAttachment(
  receipt: EvidenceReceipt,
  run: { runId: string; state: JsonRecord; manifest: JsonRecord },
  beforeEvidence: readonly JsonRecord[],
): "attached" | "unattached" | "unknown" {
  if (!validReceipt(receipt) || run.runId !== receipt.runId || run.state.subject !== receipt.subject) return "unknown";
  const evidence = Array.isArray(run.manifest.evidence) ? run.manifest.evidence : null;
  if (!evidence) return "unknown";
  const beforeById = new Map<string, JsonRecord>();
  for (const entry of beforeEvidence) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry) || typeof entry.id !== "string" || beforeById.has(entry.id)) return "unknown";
    beforeById.set(entry.id, entry);
  }
  const allIds = new Set<string>();
  for (const entry of evidence) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) return "unknown";
    const id = (entry as JsonRecord).id;
    if (typeof id !== "string" || allIds.has(id)) return "unknown";
    allIds.add(id);
  }
  const newEntries = evidence.filter((entry) => {
    const id = (entry as JsonRecord).id;
    return !beforeById.has(id as string);
  });
  if (newEntries.length === 0) {
    return priorManifestEvidenceIsUnchanged(evidence as JsonRecord[], beforeById) ? "unattached" : "unknown";
  }
  if (newEntries.length !== 1) return "unknown";
  const entry = newEntries[0];
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) return "unknown";
  const candidate = entry as JsonRecord;
  if (typeof candidate.id !== "string" || (Object.hasOwn(candidate, "superseded_by") && candidate.superseded_by !== null)) return "unknown";
  if (candidate.gate_id !== receipt.gateId || candidate.sha256 !== receipt.digest) return "unknown";
  if (!sameStringSet(candidate.expectation_ids, receipt.expectationIds)) return "unknown";
  const recordedAt = parseEvidenceTimestamp(receipt.recordedAt);
  const attachedAt = parseEvidenceTimestamp(candidate.attached_at);
  if (recordedAt === null || attachedAt === null || recordedAt < receipt.visit.enteredAt || attachedAt < recordedAt) return "unknown";
  if (!priorManifestEvidenceMatchesAttachment(evidence as JsonRecord[], beforeById, candidate)) return "unknown";
  return "attached";
}

function priorManifestEvidenceIsUnchanged(evidence: JsonRecord[], beforeById: ReadonlyMap<string, JsonRecord>): boolean {
  if (evidence.length !== beforeById.size) return false;
  return evidence.every((entry) => typeof entry.id === "string" && isDeepStrictEqual(stableManifestEvidenceIdentity(entry), beforeById.get(entry.id)));
}

function priorManifestEvidenceMatchesAttachment(evidence: JsonRecord[], beforeById: ReadonlyMap<string, JsonRecord>, candidate: JsonRecord): boolean {
  const priorEntries = evidence.filter((entry) => entry.id !== candidate.id);
  if (priorEntries.length !== beforeById.size || typeof candidate.id !== "string") return false;
  return priorEntries.every((entry) => {
    if (typeof entry.id !== "string") return false;
    const before = beforeById.get(entry.id);
    if (!before) return false;
    const normalizedEntry = stableManifestEvidenceIdentity(entry);
    const normalizedBefore = { ...before };
    if (isDeepStrictEqual(normalizedEntry, normalizedBefore)) return true;
    if (normalizedEntry.gate_id !== candidate.gate_id || normalizedEntry.superseded_by !== candidate.id) return false;
    delete normalizedEntry.superseded_by;
    if (normalizedBefore.superseded_by === null) delete normalizedBefore.superseded_by;
    return isDeepStrictEqual(normalizedEntry, normalizedBefore);
  });
}

function validReceipt(receipt: EvidenceReceipt): boolean {
  return typeof receipt.runId === "string"
    && (typeof receipt.subject === "string" || receipt.subject === null)
    && typeof receipt.gateId === "string"
    && typeof receipt.stepId === "string"
    && typeof receipt.expectedRunHead === "string"
    && typeof receipt.expectation === "string"
    && Array.isArray(receipt.expectationIds)
    && receipt.expectationIds.length > 0
    && new Set(receipt.expectationIds).size === receipt.expectationIds.length
    && receipt.expectationIds.includes(receipt.expectation)
    && Number.isFinite(receipt.visit?.enteredAt)
    && typeof receipt.digest === "string"
    && receipt.claimSubject === receipt.subject
    && receipt.claimStepId === receipt.stepId
    && receipt.claimExpectation === receipt.expectation
    && receipt.claimRunHead === receipt.expectedRunHead;
}

function sameStringSet(value: unknown, expected: readonly string[]): boolean {
  return Array.isArray(value)
    && value.every((entry) => typeof entry === "string")
    && value.length === expected.length
    && new Set(value).size === value.length
    && value.every((entry) => expected.includes(entry));
}

function parseEvidenceTimestamp(value: unknown): number | null {
  if (typeof value !== "string") return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function assertEvidencePostconditions(attached: boolean, beforeEvidence: readonly JsonRecord[], run: { runId: string; state: JsonRecord; manifest: JsonRecord }, receipt: EvidenceReceipt): void {
  const classification = classifyCanonicalEvidenceAttachment(receipt, run, beforeEvidence);
  if (attached && classification !== "attached") {
    throw new Error("workflow evidence did not attach exactly this invocation's resulting trust.bundle digest");
  }
  if (!attached && classification !== "unattached") {
    throw new Error("workflow evidence changed the canonical manifest while synchronization reported no attachment");
  }
}

async function canonicalEvidenceAttachment(projectRoot: string, slug: string, receipt: EvidenceReceipt | null, beforeEvidence: readonly JsonRecord[]): Promise<"attached" | "unattached" | "unknown"> {
  if (!receipt) return "unknown";
  try {
    const run = await loadBuilderFlowRun({ cwd: projectRoot, runId: slug });
    return classifyCanonicalEvidenceAttachment(receipt, run, beforeEvidence);
  } catch {
    // A valid but not-yet-shipped definition amendment makes the Builder adapter
    // intentionally reject its own identity.  The raw Flow manifest can still
    // prove a clean absence: any new entry remains uncertain for a later exact
    // receipt classifier, but no new entry permits the transaction-owned bundle
    // to be restored safely.
    try {
      const raw = await withFlowRunRecoveryFenceReadAsync(projectRoot, slug, () => loadRun(slug, projectRoot));
      return classifyCanonicalEvidenceAttachment(receipt, { runId: slug, state: raw.state as JsonRecord, manifest: raw.manifest as JsonRecord }, beforeEvidence);
    } catch {
      return "unknown";
    }
  }
}

function evidenceRollbackError(operationError: unknown, rollbackError: unknown): Error {
  return new Error(`workflow evidence failed and rollback was incomplete: ${errorMessage(operationError)}; rollback error: ${errorMessage(rollbackError)}`);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function readGateClaim(bundleFile: string, expectationId: string): JsonRecord {
  const bundle = readJsonFile(bundleFile, "workflow trust bundle");
  const claims = Array.isArray(bundle.claims) ? bundle.claims : [];
  const claim = claims.find((candidate) => {
    if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) return false;
    const metadata = (candidate as JsonRecord).metadata;
    if (!metadata || typeof metadata !== "object" || Array.isArray(metadata)) return false;
    const gateClaim = (metadata as JsonRecord).gate_claim;
    return Boolean(gateClaim && typeof gateClaim === "object" && !Array.isArray(gateClaim) && (gateClaim as JsonRecord).expectation_id === expectationId);
  }) as JsonRecord | undefined;
  if (!claim) throw new Error(`workflow evidence did not persist a gate claim for expectation ${expectationId}`);
  return claim;
}

function readGateVerdict(bundleFile: string, expectationId: string): { value: string | null; status: string | null; observations: CommandObservationReport[] } {
  const claim = readGateClaim(bundleFile, expectationId);
  const metadata = claim.metadata as JsonRecord;
  const observations = Array.isArray(metadata.observed_commands)
    ? metadata.observed_commands.flatMap((entry): CommandObservationReport[] => {
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) return [];
      const observation = entry as JsonRecord;
      if (typeof observation.command !== "string" || !Number.isInteger(observation.exit_code) || typeof observation.output_sha256 !== "string") return [];
      const digest = createHash("sha256").update(observation.command).digest("hex");
      return [{ ordinal: 0, observation_id: `command:${digest}`, exit_code: observation.exit_code as number, output_sha256: observation.output_sha256, outcome: observation.exit_code === 0 ? "pass" : "fail" }];
    })
    .map((observation, index) => ({ ...observation, ordinal: index + 1 }))
    : [];
  return {
    value: typeof claim.value === "string" ? claim.value : null,
    status: typeof claim.status === "string" ? claim.status : null,
    observations,
  };
}

function formatCommandOutcomes(observations: CommandObservationReport[]): string {
  return observations.length === 0 ? "none" : observations.map((observation) => `${observation.outcome} (exit ${observation.exit_code})`).join(", ");
}

// Exported for the #1304 byte-stability tests: these refusal strings predate the route-back
// disclosure and consumers substring-match them, so they must stay byte-identical. The step id is
// interpolated where the original text said "execute"; for Builder's execute step that reproduces
// the original bytes exactly.
//
// Which step requires a route reason is derived, not named: the gate at the current step declares
// route-back reasons with no `default` route (gateRequiresFailureRouteReason, the same predicate
// the runtime applies at synchronization). The exported name is kept for existing callers.
export function assertExecuteFailureRouteBeforeMutation(
  definition: JsonRecord,
  currentStep: string,
  status: string,
  routeReason: string | undefined,
): void {
  if (status !== "fail") return;
  const gates = definition.gates;
  if (!gates || typeof gates !== "object" || Array.isArray(gates)) {
    throw new Error(`workflow evidence cannot resolve the active ${currentStep} gate route map`);
  }
  const routedGate = Object.values(gates).find((candidate) => {
    if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) return false;
    return (candidate as JsonRecord).step === currentStep && gateRequiresFailureRouteReason(candidate);
  }) as JsonRecord | undefined;
  if (!routedGate) return;
  if (!routeReason) {
    throw new Error(`workflow evidence --route-reason is required for failed ${currentStep} evidence`);
  }
  const routes = routedGate.on_route_back as JsonRecord;
  if (typeof routes[routeReason] !== "string") {
    throw new Error(`workflow evidence --route-reason ${routeReason} is not declared by the active ${currentStep} gate`);
  }
}

/**
 * The external operation the DECLARING kit binds `expectationId` to in `flowId`, or null when the
 * kit binds it to a local interface. Resolved through the same kit binding the run adapter pinned,
 * so a flow of any kit (packaged or project-local) gets the same pre-mutation refusal.
 *
 * Fails closed: a flow whose declaring kit cannot be resolved, or whose step-action metadata is
 * invalid, throws rather than answering "not operation-bound".
 */
function declaredOperationForExpectation(flowId: string, expectationId: string, projectRoot: string, verb: string): string | null {
  const binding = resolveKitFlowBinding(flowId, kitFlowSourceRoots(PACKAGE_ROOT, projectRoot));
  if (!binding) throw new Error(`${verb} cannot resolve the declaring kit's expectation bindings for ${flowId}`);
  const parsed = parseKitFlowStepActions(binding.manifest, binding.manifestPath);
  if (parsed.errors.length) throw new Error(`${binding.kitId} kit metadata is invalid: ${parsed.errors.join("; ")}`);
  for (const action of parsed.entries) {
    if (action.flow_id !== flowId) continue;
    const expectationBinding = action.expectation_bindings.find((candidate) => candidate.expectation_id === expectationId);
    if (expectationBinding?.interface === "operation") return expectationBinding.operation ?? "the declared external operation";
  }
  return null;
}

function flowDeclaresPublication(flowId: string, projectRoot: string): boolean {
  const binding = resolveKitFlowBinding(flowId, kitFlowSourceRoots(PACKAGE_ROOT, projectRoot));
  if (!binding) throw new Error("workflow evidence cannot resolve the declaring kit's publication contract");
  const actions = parseKitFlowStepActions(binding.manifest, binding.manifestPath);
  if (actions.errors.length) throw new Error(`workflow publication metadata is invalid: ${actions.errors.join("; ")}`);
  return actions.entries.some(action => action.flow_id === flowId && action.operations.includes("publish-change"));
}

function ciReconciliationEnabled(run: Awaited<ReturnType<typeof inspectBuilderFlowSession>>["run"], projectRoot: string): boolean {
  return Object.values(run.definition.gates ?? {}).some(gate => gate !== null && typeof gate === "object" && !Array.isArray(gate) && gate.requires_current_verification === true)
    && flowDeclaresPublication(run.definitionId, projectRoot)
    && hasDeclaredVerificationChecks(projectRoot);
}

async function critique(sessionDir: string, argv: string[], json: boolean): Promise<number> {
  const parsed = parseArgs(argv);
  assertOnlyFlags(parsed.flags, verbSpecOptions("critique"), "workflow critique");
  if (!flagString(parsed.flags, "summary")) throw new Error("workflow critique requires --summary <text>");
  if (Object.hasOwn(parsed.flags, "reviewer")) throw new Error("workflow critique derives reviewer identity from the authenticated assignment actor; --reviewer is not accepted");
  const { slug, projectRoot } = readBoundSession(sessionDir);
  const forwarded = stripPublicFlags(argv, new Set(["artifact-root", "session-dir", "json"]));
  const report = await withSubjectLock(path.dirname(sessionDir), slug, async () => {
    const { caller, reviewerAssurance } = assertDistinctReviewActor(sessionDir, slug);
    const current = await loadBuilderFlowRun({ cwd: projectRoot, runId: slug });
    // #1336: `workflow.critique` is the interface a kit BINDS an expectation to. Asking the
    // declaring kit whether the run's current step carries that binding is the same question the
    // old `builder.build`/`verify` pair approximated, asked of the declaration instead of the name.
    if (!declaredStepBindsInterface(current.definitionId, current.state.current_step, "workflow.critique", projectRoot)) {
      throw new Error(`workflow critique is allowed only at a step whose declaring kit binds an expectation to the workflow.critique interface; ${current.definitionId}/${current.state.current_step} declares none`);
    }
    // #1092: record how the reviewer identity was established, and refuse a passing critique whose
    // identity the caller chose when the kit requires more. The gate recomputes from the record.
    const requiredAssurance = declaredCritiqueReviewerAssurance(current.definitionId, current.state.current_step, projectRoot);
    const recoveryWhere = holderRecoveryWhere(sessionDir, slug);
    if (flagString(parsed.flags, "verdict") === "pass" && requiredAssurance && !reviewerAssuranceMeets(reviewerAssurance, requiredAssurance)) {
      throw new Error(insufficientReviewerAssuranceMessage(reviewerAssurance, requiredAssurance, `${current.definitionId}/${current.state.current_step}`, recoveryWhere));
    }
    // Observe mode (#1648 fix round): only a HOST runtime session bound to the assignment
    // establishes the implementer. Process ancestry identifies whatever process ran the claim (an
    // orchestrator's own process, for example), so a review recorded against it could be the
    // worker reviewing itself before its own session is known. Refuse; separation is undetermined.
    if (flagString(parsed.flags, "verdict") === "pass" && definitionObservesEvidence(current.startDefinition ?? current.definition)
      && !(reviewerAssurance.implementer && typeof reviewerAssurance.implementer.resolved_by === "string" && reviewerAssurance.implementer.resolved_by.startsWith("runtime-session-id:"))) {
      throw new Error(insufficientReviewerAssuranceMessage({ ...reviewerAssurance, implementer: null }, requiredAssurance ?? "runtime-derived", `${current.definitionId}/${current.state.current_step}`, recoveryWhere));
    }
    const beforeManifest = JSON.parse(JSON.stringify(current.manifest)) as JsonRecord;
    const beforeTrustBundle = optionalFileDigest(path.join(sessionDir, "trust.bundle"));
    const legacySidecars = ["critique.json", "evidence.json"].map((name) => ({ name, digest: optionalFileDigest(path.join(sessionDir, name)) }));
    await mainFromPublicWorkflow(["record-critique", sessionDir, ...forwarded, "--reviewer", caller.actorKey], { reviewerAssurance });
    const result = await recoverBuilderFlowSession({ sessionDir });
    const digest = fileSha256(path.join(sessionDir, "trust.bundle"));
    if (!isDeepStrictEqual(result.run.manifest, beforeManifest)) {
      throw new Error("workflow critique must not attach or otherwise mutate the Flow manifest");
    }
    if (beforeTrustBundle === digest) {
      throw new Error("workflow critique did not change trust.bundle");
    }
    if (legacySidecars.some(({ name, digest: legacyDigest }) => optionalFileDigest(path.join(sessionDir, name)) !== legacyDigest)) {
      throw new Error("workflow critique must persist only through trust.bundle");
    }
    return immutableReport({ run_id: slug, recorded: true });
  });
  if (json) console.log(JSON.stringify(report));
  else console.log("Recorded critique in the trust bundle.");
  return 0;
}

async function resolveCritique(sessionDir: string, argv: string[], json: boolean): Promise<number> {
  const parsed = parseArgs(argv);
  assertOnlyFlags(parsed.flags, verbSpecOptions("resolve-critique"), "workflow resolve-critique");
  if (!flagString(parsed.flags, "prior-record-id") || !flagString(parsed.flags, "resolving-record-id")) {
    throw new Error("workflow resolve-critique requires --prior-record-id <id> and --resolving-record-id <id>");
  }
  const authorizationFile = flagString(parsed.flags, "authorization-file");
  if (!authorizationFile) throw new Error("workflow resolve-critique requires a signed --authorization-file <path>");
  const { projectRoot } = readBoundSession(sessionDir);
  const report = invokeExternalLifecycleAuthority({ action: "resolve-critique", project_root: projectRoot, session_dir: path.resolve(sessionDir), authorization_file: path.resolve(authorizationFile), prior_record_id: flagString(parsed.flags, "prior-record-id")!, resolving_record_id: flagString(parsed.flags, "resolving-record-id")! });
  if (json) console.log(JSON.stringify(report));
  else console.log(report.operation_status === "replayed" ? "Critique resolution was already recorded." : "Resolved historical critique in the trust bundle.");
  return 0;
}

async function resolveCritiqueRequest(sessionDir: string, argv: string[]): Promise<number> {
  const parsed = parseArgs(argv);
  assertOnlyFlags(parsed.flags, verbSpecOptions("resolve-critique-request"), "workflow resolve-critique-request");
  const priorRecordId = flagString(parsed.flags, "prior-record-id");
  const resolvingRecordId = flagString(parsed.flags, "resolving-record-id");
  if (!priorRecordId || !resolvingRecordId) throw new Error("workflow resolve-critique-request requires both critique record ids");
  const { slug, projectRoot } = readBoundSession(sessionDir);
  const bundleFile = path.join(sessionDir, "trust.bundle");
  const bundleBytes = fs.readFileSync(bundleFile);
  const bundle = JSON.parse(bundleBytes.toString("utf8")) as JsonRecord;
  const claims = normalizedCritiqueClaims(Array.isArray(bundle.claims) ? bundle.claims as JsonRecord[] : []);
  const metadata = (id: string): JsonRecord => {
    const matches = claims.filter((claim) => (claim.metadata as JsonRecord | undefined)?.critique_record_id === id);
    if (matches.length !== 1) throw new Error(`critique record ${id} is missing or ambiguous`);
    return matches[0]!.metadata as JsonRecord;
  };
  const prior = metadata(priorRecordId);
  const resolving = metadata(resolvingRecordId);
  const unresolvedLaneIds = (Array.isArray(prior.lanes) ? prior.lanes as JsonRecord[] : []).filter((lane) => lane.status !== "pass").map((lane) => String(lane.id)).sort();
  const unresolvedFindingIds = (Array.isArray(prior.findings) ? prior.findings as JsonRecord[] : []).filter((finding) => finding.status === "open").map((finding) => String(finding.id)).sort();
  const snapshot = (record: JsonRecord): JsonRecord => {
    const target = record.review_target as JsonRecord | undefined;
    return target?.workspace_snapshot && typeof target.workspace_snapshot === "object" ? target.workspace_snapshot as JsonRecord : {};
  };
  const priorWorkspace = snapshot(prior);
  const resolvingWorkspace = snapshot(resolving);
  const state = readJsonFile(path.join(sessionDir, "state.json"), "workflow state");
  const subject = Array.isArray(state.work_item_refs) && state.work_item_refs.length === 1 ? String(state.work_item_refs[0]) : "";
  if (!subject) throw new Error("workflow resolve-critique-request requires one bound subject");
  const now = new Date();
  const hours = Number(flagString(parsed.flags, "expires-in-hours") ?? "24");
  if (!Number.isFinite(hours) || hours <= 0 || hours > 8760) throw new Error("expires-in-hours must be between 0 and 8760");
  const request = buildUnsignedCritiqueResolutionAuthorization({
    project_root: projectRoot, run_id: slug, subject, prior_bundle_sha256: createHash("sha256").update(bundleBytes).digest("hex"),
    prior_record_id: priorRecordId, prior_record_hash: String(prior.critique_record_hash),
    resolving_record_id: resolvingRecordId, resolving_record_hash: String(resolving.critique_record_hash),
    expected_resolver: String(resolving.reviewer), resolved_lane_ids: unresolvedLaneIds, resolved_finding_ids: unresolvedFindingIds,
    prior_snapshot_sha256: String(priorWorkspace.digest), resolving_snapshot_sha256: String(resolvingWorkspace.digest), prior_head_sha: String(priorWorkspace.head_sha ?? "none"), resolving_head_sha: String(resolvingWorkspace.head_sha ?? "none"),
    nonce: `critique-resolution-${slug}-${now.getTime()}-${randomBytes(6).toString("hex")}`,
    requested_at: now.toISOString(), expires_at: new Date(now.getTime() + hours * 3_600_000).toISOString(),
  });
  console.log(JSON.stringify({ authorization: request.unsigned, signing_payload: request.signingPayload }, null, 2));
  return 0;
}

async function repairCritiqueResolutionHistory(sessionDir: string, argv: string[], json: boolean): Promise<number> {
  const parsed = parseArgs(argv);
  assertOnlyFlags(parsed.flags, verbSpecOptions("repair-critique-resolution-history"), "workflow repair-critique-resolution-history");
  const priorRecordId = flagString(parsed.flags, "prior-record-id");
  const resolvingRecordId = flagString(parsed.flags, "resolving-record-id");
  const authorizationFile = flagString(parsed.flags, "authorization-file");
  if (!priorRecordId || !resolvingRecordId || !authorizationFile) throw new Error("workflow repair-critique-resolution-history requires both critique record ids and a signed --authorization-file <path>");
  const { projectRoot } = readBoundSession(sessionDir);
  const report = invokeExternalLifecycleAuthority({ action: "repair-critique-resolution-history", project_root: projectRoot, session_dir: path.resolve(sessionDir), authorization_file: path.resolve(authorizationFile), prior_record_id: priorRecordId, resolving_record_id: resolvingRecordId });
  if (json) console.log(JSON.stringify(report));
  else console.log(report.operation_status === "replayed" ? "Critique history repair was already recorded." : "Recorded a signed critique-resolution history repair.");
  return 0;
}

async function repairCritiqueResolutionHistoryRequest(sessionDir: string, argv: string[]): Promise<number> {
  const parsed = parseArgs(argv);
  assertOnlyFlags(parsed.flags, verbSpecOptions("repair-critique-resolution-history-request"), "workflow repair-critique-resolution-history-request");
  const priorRecordId = flagString(parsed.flags, "prior-record-id");
  const resolvingRecordId = flagString(parsed.flags, "resolving-record-id");
  if (!priorRecordId || !resolvingRecordId) throw new Error("workflow repair-critique-resolution-history-request requires both critique record ids");
  const { slug, projectRoot } = readBoundSession(sessionDir);
  const { bundleBytes, bundle, ledgerBytes, events } = readCritiqueResolutionHistoryRepairPreimage(sessionDir);
  if (Object.hasOwn(bundle, "critique_resolution_events")) throw new Error("workflow history repair refuses a Trust Bundle containing external authority events");
  const claims = normalizedCritiqueClaims(Array.isArray(bundle.claims) ? bundle.claims as JsonRecord[] : []);
  const claimFor = (id: string): JsonRecord => {
    const matches = claims.filter((claim) => (claim.metadata as JsonRecord | undefined)?.critique_record_id === id);
    if (matches.length !== 1) throw new Error(`critique record ${id} is missing or ambiguous`);
    return matches[0]!;
  };
  const priorClaim = claimFor(priorRecordId); const resolvingClaim = claimFor(resolvingRecordId);
  const prior = priorClaim.metadata as JsonRecord; const resolving = resolvingClaim.metadata as JsonRecord;
  const edge = prior.critique_resolution as JsonRecord | undefined;
  if (priorClaim.status !== "superseded" || prior.superseded_by !== resolvingRecordId || !edge || edge.kind !== "cross-reviewer") throw new Error("workflow history repair requires an already-superseded cross-reviewer edge");
  if (String(edge.prior_record_id) !== priorRecordId || String(edge.resolving_record_id) !== resolvingRecordId || String(edge.resolver) !== String(resolving.reviewer)) throw new Error("workflow history repair edge does not bind the selected critiques");
  const originalEventId = String(edge.resolution_event_id); const originalAuthorization = String(edge.authorization_sha256);
  if (events.some((event) => event.event_id === originalEventId || event.authorization_sha256 === originalAuthorization)) throw new Error("workflow history repair refuses an edge whose original signed event is already present");
  if (events.some((event) => event.operation === "repair-critique-resolution-history" && (event.missing_resolution_event_id === originalEventId || event.missing_authorization_sha256 === originalAuthorization))) throw new Error("workflow history repair already exists for the selected edge");
  const completionBytes = readProtectedRegularFileBytes(path.join(sessionDir, "lifecycle-authority.completion.json"), "workflow history repair lifecycle completion", 256 * 1024);
  if (!completionBytes) throw new Error("workflow history repair lifecycle completion is missing");
  const completion = verifyHistoricalLifecycleAuthorityCompletion(JSON.parse(completionBytes.toString("utf8")));
  if (!(["resolve-critique", "repair-critique-resolution-history"] as string[]).includes(String(completion.action)) || completion.run_id !== slug) throw new Error("workflow history repair requires an authenticated historical lifecycle completion for this run");
  const bridge = discoverCritiqueResolutionHistoryRepairBridge({ sessionDir, slug, projectRoot, bundleBytes, bundle, ledgerBytes, events, completion });
  const state = readJsonFile(path.join(sessionDir, "state.json"), "workflow state");
  const subject = Array.isArray(state.work_item_refs) && state.work_item_refs.length === 1 ? String(state.work_item_refs[0]) : "";
  if (!subject || subject !== prior.workflow_subject_ref || subject !== resolving.workflow_subject_ref) throw new Error("workflow history repair requires one matching bound subject");
  const snapshot = (record: JsonRecord): JsonRecord => record.review_target && typeof record.review_target === "object" && (record.review_target as JsonRecord).workspace_snapshot && typeof (record.review_target as JsonRecord).workspace_snapshot === "object" ? (record.review_target as JsonRecord).workspace_snapshot as JsonRecord : {};
  const priorWorkspace = snapshot(prior); const resolvingWorkspace = snapshot(resolving);
  const hours = Number(flagString(parsed.flags, "expires-in-hours") ?? "24");
  if (!Number.isFinite(hours) || hours <= 0 || hours > 8760) throw new Error("expires-in-hours must be between 0 and 8760");
  const now = new Date(); const tail = events.at(-1);
  const request = buildUnsignedCritiqueResolutionHistoryRepairAuthorization({
    project_root: projectRoot, run_id: slug, subject,
    prior_record_id: priorRecordId, prior_record_hash: String(prior.critique_record_hash), resolving_record_id: resolvingRecordId, resolving_record_hash: String(resolving.critique_record_hash), expected_resolver: String(resolving.reviewer),
    prior_snapshot_sha256: String(priorWorkspace.digest), resolving_snapshot_sha256: String(resolvingWorkspace.digest), prior_head_sha: String(priorWorkspace.head_sha ?? "none"), resolving_head_sha: String(resolvingWorkspace.head_sha ?? "none"),
    preimage_bundle_sha256: createHash("sha256").update(bundleBytes).digest("hex"), preimage_ledger_sha256: createHash("sha256").update(ledgerBytes).digest("hex"), preimage_ledger_length: events.length, preimage_ledger_tail_hash: String(tail?.event_hash ?? "0".repeat(64)),
    current_completion_sha256: String(bridge.historical_completion_sha256), ...bridge, preserved_resolution_sha256: createHash("sha256").update(JSON.stringify(edge)).digest("hex"),
    missing_resolution_event_id: originalEventId, missing_authorization_sha256: originalAuthorization, reason_code: "coordinator-external-ledger-overwrite-v1",
    nonce: `critique-history-repair-${slug}-${now.getTime()}-${randomBytes(6).toString("hex")}`, requested_at: now.toISOString(), expires_at: new Date(now.getTime() + hours * 3_600_000).toISOString(),
  });
  console.log(JSON.stringify({ authorization: request.unsigned, signing_payload: request.signingPayload }, null, 2));
  return 0;
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") {
    const record = value as JsonRecord;
    return `{${Object.keys(record).sort().map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

function canonicalSha256(value: unknown): string {
  return createHash("sha256").update(canonicalJson(value)).digest("hex");
}

type HistoricalRepairBridgeInput = {
  sessionDir: string;
  slug: string;
  projectRoot: string;
  bundleBytes: Buffer;
  bundle: JsonRecord;
  ledgerBytes: Buffer;
  events: JsonRecord[];
  completion: JsonRecord;
};

type HistoricalCompletionIdentity = {
  requestSha256: string;
  resultCoreSha256: string;
  action: "resolve-critique" | "repair-critique-resolution-history";
};

function historicalCompletionIdentity(completion: JsonRecord, slug: string): HistoricalCompletionIdentity {
  if (completion.run_id !== slug || !(["resolve-critique", "repair-critique-resolution-history"] as unknown[]).includes(completion.action)) {
    throw new Error("historical lifecycle completion does not bind the canonical repair run");
  }
  const requestSha256 = String(completion.request_sha256);
  const resultCoreSha256 = String(completion.result_core_sha256);
  if (!/^[a-f0-9]{64}$/.test(requestSha256) || !/^[a-f0-9]{64}$/.test(resultCoreSha256)) {
    throw new Error("historical lifecycle completion identity is invalid");
  }
  return { requestSha256, resultCoreSha256, action: completion.action as HistoricalCompletionIdentity["action"] };
}

function readHistoricalRepairAttachment(input: HistoricalRepairBridgeInput, identity: HistoricalCompletionIdentity): {
  attachmentId: string; entry: JsonRecord; storedPath: string; storedBytes: Buffer; historicalBundle: JsonRecord;
} {
  const { sessionDir, projectRoot, slug } = input;
  const flowRoot = path.join(projectRoot, ".kontourai", "flow", "runs", slug);
  const manifestBytes = readProtectedRegularFileBytes(path.join(flowRoot, "evidence", "manifest.json"), "canonical Flow evidence manifest", 16 * 1024 * 1024);
  if (!manifestBytes) throw new Error("canonical Flow evidence manifest is missing");
  const manifest = JSON.parse(manifestBytes.toString("utf8")) as JsonRecord;
  if (!Array.isArray(manifest.evidence)) throw new Error("canonical Flow evidence manifest is invalid");
  const attachmentId = `lifecycle-authority:${identity.requestSha256}`;
  const entries = (manifest.evidence as unknown[]).filter((entry): entry is JsonRecord =>
    Boolean(entry) && typeof entry === "object" && !Array.isArray(entry) && (entry as JsonRecord).id === attachmentId,
  );
  if (entries.length !== 1) throw new Error("historical Flow attachment must occur exactly once");
  const entry = entries[0]!;
  const storedPath = `evidence/${attachmentId}.json`;
  const expectedOriginalPath = path.relative(projectRoot, path.join(sessionDir, "trust.bundle"));
  if (
    entry.kind !== "trust.bundle"
    || entry.stored_path !== storedPath
    || (entry.original_path !== undefined && entry.original_path !== expectedOriginalPath)
    || typeof entry.sha256 !== "string"
    || (entry.superseded_by !== undefined && entry.superseded_by !== null)
  ) {
    throw new Error("historical Flow attachment does not match the deterministic repair anchor");
  }
  const storedFile = path.resolve(flowRoot, storedPath);
  const evidenceRoot = path.join(flowRoot, "evidence");
  if (path.dirname(storedFile) !== evidenceRoot || storedFile !== path.join(evidenceRoot, `${attachmentId}.json`)) {
    throw new Error("historical Flow stored path escapes the canonical evidence directory");
  }
  const storedBytes = readProtectedRegularFileBytes(storedFile, "historical Flow stored trust bundle", 4 * 1024 * 1024);
  if (!storedBytes || createHash("sha256").update(storedBytes).digest("hex") !== entry.sha256) {
    throw new Error("historical Flow stored trust bundle digest does not match its manifest");
  }
  const historicalBundle = JSON.parse(storedBytes.toString("utf8")) as JsonRecord;
  if (!historicalBundle || typeof historicalBundle !== "object" || Array.isArray(historicalBundle) || !Array.isArray(historicalBundle.claims)) {
    throw new Error("historical Flow stored trust bundle is invalid");
  }
  return { attachmentId, entry, storedPath, storedBytes, historicalBundle };
}

function historicalRepairAuthorizationIdentity(input: HistoricalRepairBridgeInput, identity: HistoricalCompletionIdentity, historicalBundle: JsonRecord): {
  prefix: ReturnType<typeof selectUniqueHistoricalLedgerPrefix>;
  historicalAuthorization: JsonRecord;
  signature: JsonRecord;
} {
  const prefix = selectUniqueHistoricalLedgerPrefix(historicalBundle, input.events, identity.resultCoreSha256);
  const historicalEvent = prefix.events.at(-1) as JsonRecord | undefined;
  const historicalAuthorization = historicalEvent?.signed_authorization as JsonRecord | undefined;
  const signature = historicalAuthorization?.signature as JsonRecord | undefined;
  if (
    !historicalEvent || !historicalAuthorization || !signature
    || historicalEvent.operation !== identity.action
    || historicalEvent.run_id !== input.slug
    || historicalAuthorization.project_root !== input.projectRoot
    || typeof signature.key_id !== "string"
    || typeof historicalAuthorization.nonce !== "string"
  ) {
    throw new Error("historical completion has no matching signed ledger authorization");
  }
  return { prefix, historicalAuthorization, signature };
}

function buildHistoricalRepairBridgeBindings(
  input: HistoricalRepairBridgeInput,
  identity: HistoricalCompletionIdentity,
  attachment: ReturnType<typeof readHistoricalRepairAttachment>,
  authority: ReturnType<typeof historicalRepairAuthorizationIdentity>,
): CritiqueResolutionHistoryRepairBridgeBindings {
  const { projectRoot, slug, bundleBytes, bundle, ledgerBytes, events, completion } = input;
  const { attachmentId, entry, storedPath, storedBytes, historicalBundle } = attachment;
  const { prefix, historicalAuthorization, signature } = authority;
  const continuity = assertAppendOnlyCritiqueHistory(historicalBundle.claims as JsonRecord[], bundle.claims as JsonRecord[]);
  const currentEdges = critiqueResolutionEdgeProjectionSummary(bundle.claims as JsonRecord[]);
  const historicalAuthorizationSha256 = canonicalSha256(historicalAuthorization);
  const historicalCompletionSha256 = createHash("sha256").update(JSON.stringify(completion)).digest("hex");
  const operationId = canonicalSha256({
    project: path.resolve(projectRoot),
    run_id: slug,
    action: identity.action,
    key_id: signature.key_id,
    nonce: historicalAuthorization.nonce,
  });
  const durableRecord = {
    authorization_sha256: historicalAuthorizationSha256,
    request_sha256: identity.requestSha256,
    result_core_sha256: identity.resultCoreSha256,
    completion,
  };
  const bridge = {
    historical_completion_sha256: historicalCompletionSha256,
    historical_completion_request_sha256: identity.requestSha256,
    historical_completion_action: identity.action,
    historical_completion_result_core_sha256: identity.resultCoreSha256,
    historical_attachment_id: attachmentId,
    historical_manifest_entry_sha256: canonicalSha256(entry),
    historical_stored_path: storedPath,
    historical_stored_raw_sha256: createHash("sha256").update(storedBytes).digest("hex"),
    historical_stored_bundle_sha256: canonicalSha256(historicalBundle),
    historical_durable_operation_id: operationId,
    historical_durable_completion_record_sha256: canonicalSha256(durableRecord),
    historical_ledger_prefix_length: prefix.length,
    historical_ledger_prefix_raw_sha256: prefix.raw_sha256,
    historical_ledger_prefix_canonical_sha256: prefix.canonical_sha256,
    historical_ledger_prefix_tail_hash: prefix.tail_hash,
    historical_critique_projection_version: continuity.historical.version,
    historical_critique_projection_sha256: continuity.historical.digest,
    historical_critique_projection_length: continuity.historical.length,
    historical_critique_projection_tail_hash: continuity.historical.tail_hash,
    current_critique_projection_version: continuity.current.version,
    current_critique_projection_sha256: continuity.current.digest,
    current_critique_projection_length: continuity.current.length,
    current_critique_projection_tail_hash: continuity.current.tail_hash,
    historical_resolution_edge_projection_sha256: continuity.historical_edges.digest,
    historical_resolution_edge_projection_count: continuity.historical_edges.count,
    current_resolution_edge_projection_sha256: currentEdges.digest,
    current_resolution_edge_projection_count: currentEdges.count,
    current_bundle_sha256: createHash("sha256").update(bundleBytes).digest("hex"),
    current_ledger_sha256: createHash("sha256").update(ledgerBytes).digest("hex"),
    current_ledger_length: events.length,
    current_ledger_tail_hash: String(events.at(-1)?.event_hash ?? "0".repeat(64)),
  };
  return { ...bridge, historical_bridge_sha256: critiqueResolutionHistoryBridgeDigest(bridge) };
}

export function discoverCritiqueResolutionHistoryRepairBridge(input: HistoricalRepairBridgeInput): CritiqueResolutionHistoryRepairBridgeBindings {
  const identity = historicalCompletionIdentity(input.completion, input.slug);
  const attachment = readHistoricalRepairAttachment(input, identity);
  const authority = historicalRepairAuthorizationIdentity(input, identity, attachment.historicalBundle);
  return buildHistoricalRepairBridgeBindings(input, identity, attachment, authority);
}

function normalizedCritiqueClaims(claims: JsonRecord[]): JsonRecord[] {
  const critiqueClaims = claims.filter((claim) => (claim.metadata as JsonRecord | undefined)?.origin === "critique");
  const records = critiqueClaims.map((claim) => {
    const metadata = claim.metadata as JsonRecord;
    return { ...metadata, verdict: claim.value, summary: claim.fieldOrBehavior };
  });
  const normalized = normalizeCritiqueChainRecords(records).records;
  let index = 0;
  return claims.map((claim) => (claim.metadata as JsonRecord | undefined)?.origin === "critique"
    ? { ...claim, metadata: { ...(claim.metadata as JsonRecord), ...normalized[index++] } }
    : claim);
}

/**
 * #1056: warn — at RECORD time — when an evidence command cannot be reconciled against the CI
 * manifest.
 *
 * `publish-delivery` refuses any command claim whose text is not a manifest/required-lane command,
 * because CI cannot self-declare an arbitrary command. That refusal is correct. What is not correct
 * is *when* the operator learns about it: by then the run is `completed`, `workflow evidence`
 * refuses to rebind an earlier step's expectation, and a complete, passing evidence set is stranded
 * with no supported way to publish it. Recording a `git diff` here is the natural thing to do and
 * costs nothing until the very last step, where it costs everything.
 *
 * So this is advisory only — never a refusal. A command may legitimately be session-local, and
 * `record-gate-claim` still decides what is admissible. The warning exists so the operator can fix
 * the claim while the run is still at the step that owns it, rather than discovering it after the
 * point of no return. Fail-open in every direction: an unresolvable manifest, an unreadable repo,
 * or a helper that will not load produces silence, never an error.
 */
export function warnIfEvidenceCommandUnreconcilable(commands: string[], projectRoot: string): void {
  if (commands.length === 0) return;
  let declared: Set<string>;
  try {
    const helperPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../scripts/ci/trust-reconcile.js");
    const helper = REQUIRE(helperPath) as {
      resolveManifest?: (args: { manifest: string | null }, repoRoot: string, canonical: string[]) => { entries?: Array<{ command?: unknown }> };
      normalizeCmd?: (value: unknown) => string;
    };
    if (typeof helper.resolveManifest !== "function" || typeof helper.normalizeCmd !== "function") return;
    const resolution = helper.resolveManifest({ manifest: null }, projectRoot, []);
    const entries = Array.isArray(resolution?.entries) ? resolution.entries : [];
    if (entries.length === 0) return; // nothing declared: cannot judge, so say nothing
    declared = new Set(entries.map((entry) => helper.normalizeCmd!(entry?.command)).filter(Boolean));
  } catch {
    return;
  }
  const unreconcilable = commands.filter((command) => !declared.has(command.trim().replace(/\s+/g, " ")));
  if (unreconcilable.length === 0) return;
  process.stderr.write(
    `[workflow evidence] NOTE: ${unreconcilable.length} recorded command(s) are not in the trust-reconcile-manifest, ` +
      `so \`workflow publish-delivery\` will refuse this claim later and the run cannot be rebound once it advances:\n` +
      unreconcilable.map((command) => `  - ${command}\n`).join("") +
      `Fix it now, while this step still owns the expectation: either drop --command and put the observation in ` +
      `--summary (correct for a measurement such as a diff), or use the exact verbatim manifest command.\n`
  );
}

function assertRunnableEvidenceCommands(commands: string[], projectRoot: string, requiresTestEvidence: boolean): void {
  const helperPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../scripts/hooks/lib/runnable-command.js");
  const { isRunnableCommandText } = REQUIRE(helperPath) as { isRunnableCommandText: (text: string) => boolean };
  if (commands.length > 1 && new Set(commands).size !== commands.length) {
    throw new Error("workflow evidence --command values must be unique because observations are matched by exact command text");
  }
  for (const command of commands) {
    if (!isRunnableCommandText(command)) {
      throw new Error(`workflow evidence ${publicCommandReference(commands, command)} is not a runnable shell command — prose belongs in --summary, which is never executed.`);
    }
    if (requiresTestEvidence && !isMeaningfulTestCommand(command, projectRoot)) {
      throw new Error("workflow evidence tests-evidence command must resolve through a non-vacuous package script or a known test/check/verify/eval runner or project-local test path; shell wrappers, no-ops, version/help commands, and arbitrary node -e commands are not evidence");
    }
  }
}

function publicCommandReference(commands: readonly string[], command: string): string {
  const ordinal = commands.indexOf(command) + 1;
  const digest = createHash("sha256").update(command).digest("hex");
  return `command #${ordinal > 0 ? ordinal : "?"} (sha256:${digest})`;
}

function resolveSessionDir(flags: ReturnType<typeof parseArgs>["flags"]): string {
  const explicit = flagString(flags, "session-dir");
  if (explicit) return validateCanonicalSessionDir(path.resolve(explicit));
  const artifactRoot = path.resolve(flagString(flags, "artifact-root", defaultArtifactRootForRead())!);
  const candidate = currentWorkflowSessionDir(artifactRoot);
  if (!candidate || !isWithin(candidate, artifactRoot) || !fs.existsSync(path.join(candidate, "state.json"))) {
    throw new Error("current workflow pointer does not resolve to a valid session; pass --session-dir explicitly");
  }
  return validateCanonicalSessionDir(candidate);
}

/** One packaged flow definition doctor compares against the project's installed copy. */
interface DoctorDefinition {
  id: string;
  packageFile: string;
  installedFile: string;
  packageDefinition: JsonRecord | null;
  installedDefinition: JsonRecord | null;
}

/** One kit doctor checks: its packaged manifest, the project's installed copy, and its flows. */
interface DoctorKit {
  id: string;
  /** The packaged manifest's display name, used verbatim in warnings ("Builder Kit"). */
  name: string;
  /** Activated by the install record; only an activated kit's absence is a warning. */
  active: boolean;
  packageKitFile: string;
  packageKit: JsonRecord;
  installedKitFile: string;
  installedKit: JsonRecord | null;
  definitions: DoctorDefinition[];
}

const DOCTOR_KIT_ID_RE = /^[a-z][a-z0-9-]*$/;

/**
 * The kits doctor checks: every ACTIVE kit, then every other kit the executing package's catalog
 * ships whose copy is present in the project (installed bytes that drift from the CLI's are
 * reported whether or not the kit is active). Each kit's definitions are the flows its PACKAGED
 * kit.json `flows[]` declares, through the same declaration predicate the run binding uses.
 *
 * Doctor compares installed bytes with packaged bytes, so a kit the package does not ship has
 * nothing to be compared with: an active installed local kit is left to the kit verbs, and an
 * active id that is neither shipped nor installed is a problem, never a silent skip.
 */
function doctorCheckedKits(activeKitIds: string[], packageRoot: string, projectRoot: string): { kits: DoctorKit[]; problems: string[] } {
  const kits: DoctorKit[] = [];
  const problems: string[] = [];
  const packageKitsRoot = path.join(packageRoot, "kits");
  const presentCatalogIds = catalogKitIds(packageRoot)
    .filter((id) => !activeKitIds.includes(id) && DOCTOR_KIT_ID_RE.test(id) && fs.existsSync(path.join(projectRoot, "kits", id, "kit.json")));
  for (const [id, active] of [...activeKitIds.map((id) => [id, true] as const), ...presentCatalogIds.map((id) => [id, false] as const)]) {
    if (!DOCTOR_KIT_ID_RE.test(id)) {
      problems.push(`Activated kit id ${JSON.stringify(id)} is not a valid kit id.`);
      continue;
    }
    const packageKitFile = path.join(packageKitsRoot, id, "kit.json");
    const packageKit = readOptionalJson(packageKitFile);
    if (!packageKit) {
      if (active && !hasRegisteredInstalledKit(projectRoot, id)) problems.push(`Activated kit ${id} is neither shipped by Flow Agents ${CLI_VERSION} nor an installed local kit.`);
      continue;
    }
    const installedKitFile = path.join(projectRoot, "kits", id, "kit.json");
    const definitions = (kitManifestFlowDeclarations(packageKitsRoot, id) ?? []).map((declaration) => {
      const packageFile = path.join(packageKitsRoot, id, declaration.relativePath);
      const installedFile = path.join(projectRoot, "kits", id, declaration.relativePath);
      return { id: declaration.flowId, packageFile, installedFile, packageDefinition: readOptionalJson(packageFile), installedDefinition: readOptionalJson(installedFile) };
    });
    kits.push({
      id,
      name: typeof packageKit.name === "string" && packageKit.name ? packageKit.name : `${id} kit`,
      active,
      packageKitFile,
      packageKit,
      installedKitFile,
      installedKit: readOptionalJson(installedKitFile),
      definitions,
    });
  }
  return { kits, problems };
}

/**
 * Whether the installed copy of a declared definition is valid. A packaged definition that does
 * not validate on its own (a composition fragment, e.g. one reused through `uses_flow`) gives
 * standalone validation of the installed copy nothing to mean, so that copy is judged by byte
 * identity with the packaged one instead.
 */
function doctorInstalledDefinitionValidity(definition: DoctorDefinition): { valid: boolean; error: string | null } {
  if (!definition.installedDefinition) return { valid: false, error: null };
  const standalone = !definition.packageDefinition || validateFlowDefinition(definition.id, definition.packageDefinition) === null;
  if (!standalone) return { valid: fileSha256(definition.installedFile) === fileSha256(definition.packageFile), error: null };
  const error = validateFlowDefinition(definition.id, definition.installedDefinition);
  return { valid: error === null, error };
}

function doctor(argv: string[]): number {
  const parsed = parseArgs(argv);
  const projectRoot = path.resolve(flagString(parsed.flags, "project-root", process.cwd())!);
  const artifactRoot = path.resolve(flagString(parsed.flags, "artifact-root", defaultArtifactRootForRead(projectRoot))!);
  const packageRoot = PACKAGE_ROOT;
  const packageJson = PACKAGE_METADATA;
  const cliVersion = CLI_VERSION;
  const installFile = path.join(projectRoot, ".flow-agents", "install.json");
  const install = readOptionalJson(installFile);
  const state = readCurrentState(artifactRoot);
  const resolvedFlowPackage = readOptionalJson(resolveDependencyPackageJson("@kontourai/flow"));
  const installedVersion = typeof install?.version === "string" ? install.version : null;
  const staleInstall = installedVersion !== null && installedVersion !== cliVersion;
  // An install record that lists its active kits is the authority. Without one, doctor keeps its
  // behaviour from before kits were recorded: a project carrying the Builder kit tree is checked
  // as a Builder install, and anything else as an install with no active kits.
  const activeKitIds = Array.isArray(install?.active_kit_ids)
    ? install.active_kit_ids.map(String)
    : (fs.existsSync(path.join(projectRoot, "kits", "builder", "kit.json")) ? ["builder"] : []);
  const runtime = typeof install?.runtime === "string" ? install.runtime : "base";
  // #1288: never recommend the bare (destructive) init command -- the remedy previews with
  // --dry-run first; the dry-run output itself explains how to apply (and when --force is needed).
  const remediation = pinnedFlowAgentsCommand(cliVersion, ["init", "--runtime", runtime, "--dest", projectRoot, ...activeKitIds.flatMap((id) => ["--activate-kit", id]), "--yes", "--dry-run"]);
  const localDependencyFile = path.join(projectRoot, "node_modules", "@kontourai", "flow-agents", "package.json");
  const localDependency = readOptionalJson(localDependencyFile);
  const installIntegrity = verifyInstalledAssets(projectRoot, packageRoot, runtime);
  const { kits, problems: kitProblems } = doctorCheckedKits(activeKitIds, packageRoot, projectRoot);
  const definitions = kits.flatMap((kit) => kit.definitions);
  const warnings: string[] = [];
  if (!install) warnings.push(`No installed hook/bundle version found at ${installFile}. Run: ${remediation}`);
  else if (staleInstall) warnings.push(`Installed hook/writer version ${installedVersion} is incompatible with CLI ${cliVersion}. Run: ${remediation}`);
  if (!installIntegrity.ok) warnings.push(`Installed hook/writer assets failed integrity verification: ${installIntegrity.problems.join("; ")}. Run: ${remediation}`);
  if (localDependency?.version && localDependency.version !== cliVersion) warnings.push(`Repository-local Flow Agents ${String(localDependency.version)} differs from executing CLI ${cliVersion}; keep automation explicitly versioned.`);
  for (const problem of kitProblems) warnings.push(`${problem} Run: ${remediation}`);
  for (const kit of kits) {
    if (kit.active && !kit.installedKit) warnings.push(`Activated ${kit.name} is missing at ${kit.installedKitFile}. Run: ${remediation}`);
    for (const definition of kit.definitions) {
      if (kit.active && !definition.installedDefinition) {
        warnings.push(`Activated ${definition.id} definition is missing at ${definition.installedFile}. Run: ${remediation}`);
        continue;
      }
      if (!definition.installedDefinition) continue;
      const validity = doctorInstalledDefinitionValidity(definition);
      if (validity.error) warnings.push(`Installed ${definition.id} definition is invalid: ${validity.error}. Run: ${remediation}`);
      if (definition.installedDefinition.id !== definition.packageDefinition?.id) {
        warnings.push(`Installed ${definition.id} definition id ${String(definition.installedDefinition.id)} differs from CLI definition ${String(definition.packageDefinition?.id)}. Run: ${remediation}`);
      }
      if (definition.installedDefinition.version !== definition.packageDefinition?.version) {
        warnings.push(`Installed ${definition.id} version ${String(definition.installedDefinition.version)} differs from CLI version ${String(definition.packageDefinition?.version)}. Run: ${remediation}`);
      } else if (fileSha256(definition.installedFile) !== fileSha256(definition.packageFile)) {
        warnings.push(`Installed ${definition.id} content differs from Flow Agents ${cliVersion}. Run: ${remediation}`);
      }
    }
    if (kit.installedKit && kit.installedKit.schema_version !== kit.packageKit.schema_version) {
      warnings.push(`Installed ${kit.name} schema ${String(kit.installedKit.schema_version)} differs from CLI schema ${String(kit.packageKit.schema_version)}. Run: ${remediation}`);
    }
    if (kit.installedKit && fileSha256(kit.installedKitFile) !== fileSha256(kit.packageKitFile)) {
      warnings.push(`Installed ${kit.name} content differs from Flow Agents ${cliVersion}. Run: ${remediation}`);
    }
  }
  // Locate the current run's declared source, packaged first, then the project's kits. This
  // source/version diagnostic does not establish composed-flow admission or producer bindings.
  const sourceRoots = kitFlowSourceRoots(packageRoot, projectRoot);
  const currentRun = state?.flow_run && typeof state.flow_run === "object" ? state.flow_run as JsonRecord : null;
  const currentBinding = currentRun?.definition_id ? resolveKitFlowBinding(String(currentRun.definition_id), sourceRoots) : null;
  const currentDefinition = currentBinding ? readOptionalJson(currentBinding.definitionPath) : null;
  if (currentRun?.definition_id && !currentDefinition) {
    warnings.push(`Current run uses unsupported Flow definition ${String(currentRun.definition_id)}; recover or migrate before mutation.`);
  } else if (currentRun && currentBinding && currentDefinition && currentRun.definition_version !== currentDefinition.version
    && typeof currentRun.definition_digest !== "string") {
    warnings.push(`Current run uses ${currentBinding.flowId}@${String(currentRun.definition_version)} while CLI resolves ${currentBinding.flowId}@${String(currentDefinition.version)}; recover or migrate before mutation.`);
  }
  if (state && state.schema_version !== "1.0") warnings.push(`Artifact schema ${String(state.schema_version)} is unsupported; recreate or migrate the session with CLI ${cliVersion}.`);
  const trustBundleSchema = readCurrentTrustBundleSchema(artifactRoot);
  if (trustBundleSchema !== null && trustBundleSchema !== "1.0") warnings.push(`Trust bundle schema ${String(trustBundleSchema)} is unsupported; recreate or migrate the session with CLI ${cliVersion}.`);
  const resolvedFlowVersion = typeof resolvedFlowPackage?.version === "string" ? resolvedFlowPackage.version : null;
  const expectedFlowRange = packageJson.dependencies && typeof packageJson.dependencies === "object" ? String((packageJson.dependencies as JsonRecord)["@kontourai/flow"] ?? "") : "";
  if (!resolvedFlowVersion || !flowVersionCompatible(resolvedFlowVersion, expectedFlowRange)) {
    warnings.push(`Resolved Flow runtime ${resolvedFlowVersion ?? "missing"} does not satisfy ${expectedFlowRange || "the package contract"}. Reinstall Flow Agents ${cliVersion}.`);
  }
  // Only a missing current definition consults startup defaults. A refusal is a diagnostic
  // warning here; start uses the same selector and refuses before creating a session.
  let defaultDefinition: JsonRecord | null = null;
  if (!currentRun?.definition_id) {
    const resolution = resolveDefaultFlow(projectRoot, "workflow doctor");
    if (resolution.refusal !== undefined) warnings.push(resolution.refusal);
    else defaultDefinition = admittedFlowDefinition(resolution.flow, projectRoot);
  }
  const kitReports = kits.map((kit) => ({
    id: kit.packageKit.id ?? null,
    resolved_schema_version: kit.packageKit.schema_version ?? null,
    installed_schema_version: kit.installedKit?.schema_version ?? null,
    resolved_content_sha256: fileSha256(kit.packageKitFile),
    installed_content_sha256: kit.installedKit ? fileSha256(kit.installedKitFile) : null,
    source: kit.installedKit ? kit.installedKitFile : kit.packageKitFile,
  }));
  const report = {
    ok: warnings.length === 0,
    project_root: projectRoot,
    cli: { version: cliVersion, workflow_contract_version: WORKFLOW_CONTRACT_VERSION, package_root: packageRoot },
    writer: { contract_version: WORKFLOW_WRITER_CONTRACT_VERSION, package_version: cliVersion },
    hook: { contract_version: install && !staleInstall && installIntegrity.ok ? WORKFLOW_CONTRACT_VERSION : null, install_version: installedVersion, path: installIntegrity.hook_config, integrity: installIntegrity },
    local_dependency: {
      version: localDependency?.version ?? null,
      path: localDependency ? path.dirname(localDependencyFile) : null,
      selected: localDependency ? fs.realpathSync(path.dirname(localDependencyFile)) === fs.realpathSync(packageRoot) : false,
    },
    installed: {
      hooks: { version: installedVersion, source: installIntegrity.hook_config, compatible: Boolean(install && !staleInstall && installIntegrity.ok) },
      writer: { version: cliVersion, source: packageRoot, compatible: true },
      runtime: install?.runtime ?? null,
      active_kit_ids: activeKitIds,
    },
    // `kit` is the first checked kit, kept for single-kit consumers; `kits` lists every one.
    kit: kitReports[0] ?? { id: null, resolved_schema_version: null, installed_schema_version: null, resolved_content_sha256: null, installed_content_sha256: null, source: null },
    kits: kitReports,
    flow_runtime: { package_version: resolvedFlowVersion, expected_range: expectedFlowRange, compatible: resolvedFlowVersion ? flowVersionCompatible(resolvedFlowVersion, expectedFlowRange) : false },
    definition: { id: currentRun?.definition_id ?? defaultDefinition?.id ?? null, version: currentRun?.definition_version ?? defaultDefinition?.version ?? null },
    definitions: definitions.map((definition) => ({
      id: definition.id,
      resolved_version: definition.packageDefinition?.version ?? null,
      installed_version: definition.installedDefinition?.version ?? null,
      installed_valid: doctorInstalledDefinitionValidity(definition).valid,
    })),
    artifact: {
      state_schema_version: state?.schema_version ?? null,
      trust_bundle_schema_version: trustBundleSchema,
      session: state ? resolveStateSession(artifactRoot) : null,
    },
    warnings,
    remediation: warnings.length ? remediation : null,
  };
  if (flagBool(parsed.flags, "json")) console.log(JSON.stringify(report));
  else {
    console.log(`Flow Agents CLI: ${cliVersion}`);
    console.log(`Installed hooks/writer: ${installedVersion ?? "missing"}`);
    for (const kit of kits) console.log(`${kit.name} schema: installed=${String(kit.installedKit?.schema_version ?? "missing")} resolved=${String(kit.packageKit.schema_version ?? "missing")}`);
    console.log(`Flow: ${String(report.definition.id ?? "none")}@${String(report.definition.version ?? "unknown")}`);
    console.log(`Artifact schema: state=${String(report.artifact.state_schema_version ?? "none")} trust=${String(report.artifact.trust_bundle_schema_version ?? "none")}`);
    for (const warning of warnings) console.log(`WARNING: ${warning}`);
  }
  return report.ok ? 0 : 2;
}

function readCurrentState(artifactRoot: string): JsonRecord | null {
  try {
    const session = resolveSessionDir({ "artifact-root": artifactRoot });
    return readJsonFile(path.join(session, "state.json"), "workflow state");
  } catch {
    return null;
  }
}

function resolveStateSession(artifactRoot: string): string | null {
  try { return resolveSessionDir({ "artifact-root": artifactRoot }); } catch { return null; }
}

function readJsonFile(file: string, label: string): JsonRecord {
  const descriptor = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try {
    const stat = fs.fstatSync(descriptor);
    if (!stat.isFile() || stat.size > 1024 * 1024) throw new Error(`${label} must be a regular file no larger than 1 MiB`);
    // Same shape as the lstat case above: the label is in hand and a bare SyntaxError
    // discarded it, so a corrupt state file reported the parser's position and not which
    // file of the run was unreadable.
    //
    // The read is deliberately OUTSIDE the parser's catch. Wrapping both would report a
    // mid-read I/O fault (EIO on a failing disk, say) as "not valid JSON" and send the
    // operator off to repair content that was never the problem.
    const contents = fs.readFileSync(descriptor, "utf8");
    let value: unknown;
    try {
      value = JSON.parse(contents) as unknown;
    } catch (error) {
      throw new Error(`${label} is not valid JSON (${file}): ${error instanceof Error ? error.message : String(error)}`);
    }
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`${label} must be a JSON object`);
    return value as JsonRecord;
  } finally {
    fs.closeSync(descriptor);
  }
}

function readProtectedRegularFileBytes(file: string, label: string, maxBytes: number, optional = false): Buffer | null {
  let descriptor: number;
  try {
    descriptor = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  } catch (error) {
    if (optional && (error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
  try {
    const stat = fs.fstatSync(descriptor);
    if (!stat.isFile() || stat.size > maxBytes || (stat.mode & 0o022) !== 0) {
      throw new Error(`${label} must be a protected regular file no larger than ${maxBytes} bytes`);
    }
    return fs.readFileSync(descriptor);
  } finally {
    fs.closeSync(descriptor);
  }
}

export function readCritiqueResolutionHistoryRepairPreimage(sessionDir: string): {
  bundleBytes: Buffer;
  bundle: JsonRecord;
  ledgerBytes: Buffer;
  events: JsonRecord[];
} {
  const bundleBytes = readProtectedRegularFileBytes(path.join(sessionDir, "trust.bundle"), "workflow history repair trust bundle", 4 * 1024 * 1024);
  if (!bundleBytes) throw new Error("workflow history repair trust bundle is missing");
  const bundle = JSON.parse(bundleBytes.toString("utf8")) as unknown;
  if (!bundle || typeof bundle !== "object" || Array.isArray(bundle)) throw new Error("workflow history repair trust bundle must be a JSON object");

  const storedLedgerBytes = readProtectedRegularFileBytes(
    path.join(sessionDir, "lifecycle-authority.resolution-events.json"),
    "workflow history repair resolution event ledger",
    4 * 1024 * 1024,
    true,
  );
  const ledgerBytes = storedLedgerBytes ?? Buffer.alloc(0);
  const ledger = storedLedgerBytes === null
    ? { schema_version: "1.0", events: [] }
    : JSON.parse(storedLedgerBytes.toString("utf8")) as unknown;
  if (
    !ledger
    || typeof ledger !== "object"
    || Array.isArray(ledger)
    || JSON.stringify(Object.keys(ledger).sort()) !== JSON.stringify(["events", "schema_version"])
    || (ledger as JsonRecord).schema_version !== "1.0"
    || !Array.isArray((ledger as JsonRecord).events)
  ) {
    throw new Error("workflow history repair requires an exact external resolution event ledger shape");
  }
  return {
    bundleBytes,
    bundle: bundle as JsonRecord,
    ledgerBytes,
    events: (ledger as JsonRecord).events as JsonRecord[],
  };
}

function readOptionalJson(file: string): JsonRecord | null {
  try { return readJsonFile(file, file); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

function validateFlowDefinition(expectedId: string, definition: JsonRecord): string | null {
  if (definition.id !== expectedId) return `expected id ${expectedId}, received ${String(definition.id)}`;
  try {
    validateDefinition(definition as never);
    return null;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

function isSafeSlug(value: string): boolean {
  return /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(value);
}

function readBoundSession(sessionDir: string): { sidecar: JsonRecord; slug: string; projectRoot: string } {
  const resolvedSessionDir = path.resolve(sessionDir);
  const slug = path.basename(resolvedSessionDir);
  if (!isSafeSlug(slug)) throw new Error("workflow session basename must be a safe task slug");
  const projectRoot = path.dirname(path.dirname(path.dirname(resolvedSessionDir)));
  assertFlowRunRecoveryFenceOpen(projectRoot, slug);
  const sidecar = readJsonFile(path.join(resolvedSessionDir, "state.json"), "workflow state");
  if (sidecar.task_slug !== slug) throw new Error("workflow state task_slug must exactly match the safe session basename");
  return { sidecar, slug, projectRoot };
}

function readAssignment(sessionDir: string, slug: string): JsonRecord {
  const artifactRoot = path.dirname(sessionDir);
  const assignmentRoot = path.join(artifactRoot, "assignment");
  const stat = fs.lstatSync(assignmentRoot);
  if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error("workflow assignment directory must be a non-symlink directory");
  const file = path.join(assignmentRoot, `${slug}.json`);
  const fileStat = fs.lstatSync(file);
  if (fileStat.isSymbolicLink() || !fileStat.isFile()) throw new Error("workflow assignment must be a non-symlink regular file");
  return readJsonFile(file, "workflow assignment");
}

type ActiveAssignmentSnapshot = {
  assignment: JsonRecord;
  file: string;
  identity: { dev: number; ino: number };
  rawSha256: string;
};

function readActiveAssignmentSnapshot(sessionDir: string, slug: string): ActiveAssignmentSnapshot {
  const file = path.join(path.dirname(sessionDir), "assignment", `${slug}.json`);
  const descriptor = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try {
    const opened = fs.fstatSync(descriptor);
    const named = fs.lstatSync(file);
    const raw = fs.readFileSync(descriptor);
    if (!opened.isFile() || named.isSymbolicLink() || !named.isFile()
        || opened.dev !== named.dev || opened.ino !== named.ino) {
      throw new Error("workflow assignment changed while accepting its active generation");
    }
    const assignment = JSON.parse(raw.toString("utf8")) as JsonRecord;
    assertActiveAssignmentShape(assignment, slug, sessionDir);
    return {
      assignment,
      file,
      identity: { dev: opened.dev, ino: opened.ino },
      rawSha256: createHash("sha256").update(raw).digest("hex"),
    };
  } finally {
    fs.closeSync(descriptor);
  }
}

type MatchingAssignmentActor = ReturnType<typeof resolveCurrentAssignmentActor> & {
  expectedRunHead: string;
  assignmentSnapshot: ActiveAssignmentSnapshot;
  assignmentActorKey: string;
  assignmentActor: ReturnType<typeof resolveCurrentAssignmentActor>["actor"];
  hostRecovery?: HostWorkflowRecoveryCapability;
};

async function assertMatchingAssignmentActor(sessionDir: string, slug: string): Promise<MatchingAssignmentActor> {
  const { assignment, snapshot, caller, matches } = assignmentActorContext(sessionDir, slug);
  const { projectRoot } = readBoundSession(sessionDir);
  const canonical = await loadBuilderFlowRun({ cwd: projectRoot, runId: slug });
  const expectedRunHead = flowRunHead(canonical.state);
  const assignmentActorKey = String(assignment.actor_key);
  const assignmentActor = normalizeAssignmentActor(assignment.actor)! as ReturnType<typeof resolveCurrentAssignmentActor>["actor"];
  if (matches) return {
    ...caller, expectedRunHead, assignmentSnapshot: snapshot, assignmentActorKey, assignmentActor,
  };

  const authority = loadContinuationTurnAuthority().validateSignedActiveTurnAssignmentAuthority({
    sessionDir,
    runId: process.env.FLOW_AGENTS_CONTINUATION_RUN_ID,
    turnSecret: process.env.FLOW_AGENTS_CONTINUATION_TURN_SECRET,
    definitionVersion: canonical.definitionVersion,
    definitionDigest: canonical.definitionDigest,
  });
  if (authority.valid && authority.record
    && assignment.actor_key === authority.record.assignment_actor
    && isDeepStrictEqual(normalizeAssignmentActor(assignment.actor), normalizeAssignmentActor(authority.record.assignment_actor_struct))) {
    return {
      actorKey: authority.record.assignment_actor,
      actor: normalizeAssignmentActor(authority.record.assignment_actor_struct)! as ReturnType<typeof resolveCurrentAssignmentActor>["actor"],
      expectedRunHead,
      assignmentSnapshot: snapshot,
      assignmentActorKey,
      assignmentActor,
    };
  }
  const hostRecovery = recoverHostWorkflowSessionActor({
    artifactRoot: path.dirname(sessionDir),
    artifactDir: sessionDir,
    actorKey: caller.actorKey,
    assignmentActor: normalizeAssignmentActor(assignment.actor)! as ReturnType<typeof resolveCurrentAssignmentActor>["actor"],
    assignmentSnapshot: {
      file: snapshot.file,
      identity: snapshot.identity,
      rawSha256: snapshot.rawSha256,
    },
  });
  if (hostRecovery) {
    return {
      actorKey: hostRecovery.actorKey,
      actor: hostRecovery.actor,
      expectedRunHead,
      assignmentSnapshot: snapshot,
      assignmentActorKey,
      assignmentActor,
      hostRecovery,
    };
  }
  throw new Error(
    "workflow mutation requires the session's active, matching assignment actor\n\n" +
      assignmentClaimRemediation(sessionDir, slug, assignment),
  );
}

function assertOrdinaryMatchingAssignmentActor(sessionDir: string, slug: string): ReturnType<typeof resolveCurrentAssignmentActor> {
  const { caller, matches, assignment } = assignmentActorContext(sessionDir, slug);
  if (!matches) throw new Error(
    "workflow mutation requires the session's active, matching assignment actor\n\n" +
      assignmentClaimRemediation(sessionDir, slug, assignment),
  );
  return caller;
}

function assignmentActorContext(sessionDir: string, slug: string): {
  assignment: JsonRecord;
  snapshot: ActiveAssignmentSnapshot;
  caller: ReturnType<typeof resolveCurrentAssignmentActor>;
  matches: boolean;
} {
  const snapshot = readActiveAssignmentSnapshot(sessionDir, slug);
  const assignment = snapshot.assignment;
  const caller = resolveCurrentAssignmentActor();
  return { assignment, snapshot, caller, matches: assignment.actor_key === caller.actorKey && isDeepStrictEqual(normalizeAssignmentActor(assignment.actor), normalizeAssignmentActor(caller.actor)) };
}

function normalizeAssignmentActor(value: unknown): JsonRecord | null {
  return value && typeof value === "object" ? { ...(value as JsonRecord), human: (value as JsonRecord).human ?? null } : null;
}

function readActiveAssignment(sessionDir: string, slug: string): JsonRecord {
  const assignment = readAssignment(sessionDir, slug);
  assertActiveAssignmentShape(assignment, slug, sessionDir);
  return assignment;
}

function assertActiveAssignmentShape(assignment: JsonRecord, slug: string, sessionDir: string): void {
  if (assignment.status !== "claimed" || assignment.artifact_dir !== slug || typeof assignment.actor_key !== "string" || !assignment.actor_key || !assignment.actor || typeof assignment.actor !== "object" || Array.isArray(assignment.actor)) {
    throw new Error(
      "workflow mutation requires the session's active implementation assignment\n\n" +
        assignmentClaimRemediation(sessionDir, slug, assignment),
    );
  }
}

function assertDistinctReviewActor(sessionDir: string, slug: string): { caller: ReturnType<typeof resolveCurrentActorWithSource>; reviewerAssurance: ReviewerAssurance } {
  const assignment = readActiveAssignment(sessionDir, slug);
  const caller = resolveCurrentActorWithSource();
  // #1092: the inputs a gate computes reviewer assurance from. The implementer is identified by the
  // runtime session recorded on its assignment, never by `actor_key`, which can be a coordination
  // label the holder chose. A claim without a recorded runtime session leaves the implementer null,
  // so separation is undetermined and a passing review is refused.
  const runtimeRef = typeof assignment.runtime_session_ref === "string" && assignment.runtime_session_ref ? assignment.runtime_session_ref : null;
  const reviewerAssurance: ReviewerAssurance = {
    reviewer: { session_ref: caller.actorKey, session_ref_source: sessionRefSourceForActorSource(caller.source), resolved_by: caller.source },
    implementer: runtimeRef
      ? {
        session_ref: runtimeRef,
        session_ref_source: "runtime_derived",
        ...(typeof assignment.runtime_session_source === "string" ? { resolved_by: assignment.runtime_session_source } : {}),
        coordination_ref: String(assignment.actor_key),
        ...(Array.isArray(assignment.runtime_session_refs) && assignment.runtime_session_refs.length
          ? { held_by_session_refs: (assignment.runtime_session_refs as unknown[]).filter((ref): ref is string => typeof ref === "string") }
          : {}),
      }
      : null,
  };
  // The holder's own coordination identity and the holder's runtime session are both same-session.
  if (isSameSessionRef(String(assignment.actor_key), caller.actorKey) || reviewerVerifierRelation(reviewerAssurance) === "same-session") {
    throw new Error(
      "workflow critique requires a reviewer identity distinct from the active implementation assignment actor. " +
        "The reviewer resolves to the implementer's own session (relation same-session): an orchestrator that " +
        "implemented, or an in-session subagent that shares its runtime session id, cannot review the work. " +
        INDEPENDENT_REVIEW_REMEDIATION,
    );
  }
  return { caller, reviewerAssurance };
}

/**
 * #1092: the remedy for a missing independent review. Relabelling the implementing process (for
 * example by setting FLOW_AGENTS_ACTOR) is not one, so it is deliberately not offered.
 */
const INDEPENDENT_REVIEW_REMEDIATION =
  "Record the review from a separate reviewer runtime session (a delegated agent or a new session with its own " +
  "runtime session id, and FLOW_AGENTS_ACTOR unset). If no independent reviewer runtime is available, the review " +
  "is NOT_VERIFIED: leave the gate blocked and report the gap rather than renaming the implementing process.";

/** The assignment values the #1648 recovery command needs, so the refusal prints an exact command. */
function holderRecoveryWhere(sessionDir: string, slug: string): { artifactRoot: string; slug: string; branch?: string } {
  let branch: string | undefined;
  try {
    const record = JSON.parse(fs.readFileSync(path.join(path.dirname(sessionDir), "assignment", `${slug}.json`), "utf8")) as JsonRecord;
    if (typeof record.branch === "string" && record.branch) branch = record.branch;
  } catch { /* the command then shows <branch> for the one value that could not be read */ }
  return { artifactRoot: path.dirname(path.resolve(sessionDir)), slug, ...(branch ? { branch } : {}) };
}

function insufficientReviewerAssuranceMessage(recorded: ReviewerAssurance, required: ReviewerAssuranceLevel, step: string, where?: { artifactRoot: string; slug: string; branch?: string }): string {
  if (!recorded.implementer) {
    return `workflow critique cannot record a passing review at ${step}: the implementer's runtime session is not recorded on ` +
      "its assignment (claimed before reviewer assurance was recorded, or from no runtime-derived source), so reviewer " +
      "separation is undetermined. This is the normal state of an assignment an orchestrator acquired from its own process " +
      "(#1648). " + holderBindingRecovery(where) + " Until then the independent review is NOT_VERIFIED.";
  }
  return `workflow critique cannot record a passing review at ${step}: the kit requires ${required} reviewer identity, ` +
    `and this critique has ${describeReviewerAssurance(recorded)}. A self_declared identity such as a ` +
    `FLOW_AGENTS_ACTOR override does not establish an independent reviewer. ${INDEPENDENT_REVIEW_REMEDIATION}`;
}

function assignmentClaimRemediation(sessionDir: string, slug: string, assignment: JsonRecord | null): string {
  const artifactRoot = path.dirname(sessionDir);
  const branchValue = assignment?.branch;
  const branch = typeof branchValue === "string" && branchValue.trim() ? branchValue : "<branch>";
  const dirValue = assignment?.artifact_dir;
  const artifactDir = typeof dirValue === "string" && dirValue.trim() ? dirValue : slug;
  const command = [
    "flow-agents", "assignment-provider", "claim",
    "--provider", "local-file",
    "--artifact-root", artifactRoot,
    "--subject-id", slug,
    "--branch", branch,
    "--artifact-dir", artifactDir,
  ].join(" ");
  return `To claim this session, run:\n${command}\nPass --actor-json <path-to-actor.json> (or set FLOW_AGENTS_ACTOR) if no environment actor resolves.`;
}

function immutableReport<T>(value: T): T {
  if (!value || typeof value !== "object") return value;
  for (const nested of Object.values(value as Record<string, unknown>)) immutableReport(nested);
  return Object.freeze(value);
}

function manifestEvidenceIdentity(manifest: JsonRecord): JsonRecord[] {
  const evidence = Array.isArray(manifest.evidence) ? manifest.evidence : [];
  return evidence
    .flatMap((entry) => entry && typeof entry === "object"
      && typeof (entry as JsonRecord).id === "string"
      && typeof (entry as JsonRecord).sha256 === "string"
      ? [stableManifestEvidenceIdentity(entry as JsonRecord)]
      : []);
}

function stableManifestEvidenceIdentity(entry: JsonRecord): JsonRecord {
  const identity = structuredClone(entry);
  // Flow refreshes these two embedded projections on every attachment. They
  // describe report folding, not the manifest receipt's identity. Every other
  // field remains bound, including id, gate, digest, status, paths, timestamps,
  // expectations, supersession, and route metadata.
  delete identity.bundle_report;
  delete identity.inquiry_records;
  return identity;
}

function optionalFileDigest(file: string): string | null {
  try { return fileSha256(file); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

function stripPublicFlags(argv: string[], removed: Set<string>): string[] {
  const result: string[] = [];
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (!token.startsWith("--")) { result.push(token); continue; }
    const equals = token.indexOf("=");
    const key = token.slice(2, equals === -1 ? undefined : equals);
    if (!removed.has(key)) { result.push(token); continue; }
    if (equals === -1 && argv[index + 1] !== undefined && !argv[index + 1].startsWith("--")) index += 1;
  }
  return result;
}

function keepFlags(argv: string[], kept: Set<string>): string[] {
  const result: string[] = [];
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (!token.startsWith("--")) continue;
    const equals = token.indexOf("=");
    const key = token.slice(2, equals === -1 ? undefined : equals);
    const hasValue = equals === -1 && argv[index + 1] !== undefined && !argv[index + 1].startsWith("--");
    if (kept.has(key)) {
      result.push(token);
      if (hasValue) result.push(argv[index + 1]);
    }
    if (hasValue) index += 1;
  }
  return result;
}

function assertOnlyFlags(flags: ReturnType<typeof parseArgs>["flags"], allowed: Set<string>, command: string): void {
  const unsupported = Object.keys(flags).find((key) => !allowed.has(key));
  if (unsupported) throw new Error(`${command} does not support --${unsupported}`);
}

function integerFlag(
  flags: ReturnType<typeof parseArgs>["flags"],
  name: string,
  fallback: number,
  min: number,
  max: number,
): number {
  const raw = flagString(flags, name);
  if (raw === undefined) return fallback;
  if (!/^(0|[1-9][0-9]*)$/.test(raw)) throw new Error(`workflow drive --${name} must be an integer from ${min} through ${max}`);
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < min || value > max) throw new Error(`workflow drive --${name} must be an integer from ${min} through ${max}`);
  return value;
}

function enumFlag<const T extends readonly string[]>(
  flags: ReturnType<typeof parseArgs>["flags"],
  name: string,
  allowed: T,
  fallback: T[number],
): T[number] {
  const raw = flagString(flags, name);
  if (raw === undefined) return fallback;
  if (!allowed.includes(raw)) throw new Error(`workflow drive --${name} must be one of: ${allowed.join(", ")}`);
  return raw;
}

function isWithin(candidate: string, root: string): boolean {
  const relative = path.relative(root, candidate);
  return relative === "" || (!relative.startsWith(`..${path.sep}`) && relative !== ".." && !path.isAbsolute(relative));
}

function fileSha256(file: string): string {
  return createHash("sha256").update(fs.readFileSync(file)).digest("hex");
}

function readCurrentTrustBundleSchema(artifactRoot: string): unknown {
  const session = resolveStateSession(artifactRoot);
  if (!session) return null;
  return readOptionalJson(path.join(session, "trust.bundle"))?.schema_version ?? null;
}

function validateCanonicalSessionDir(candidate: string): string {
  const sessionDir = path.resolve(candidate);
  const artifactRoot = path.dirname(sessionDir);
  const kontouraiRoot = path.dirname(artifactRoot);
  const projectRoot = path.dirname(kontouraiRoot);
  if (path.basename(artifactRoot) !== "flow-agents" || path.basename(kontouraiRoot) !== ".kontourai" || path.dirname(sessionDir) !== artifactRoot) {
    throw new Error("workflow session must be .kontourai/flow-agents/<slug>");
  }
  for (const [label, entry, kind] of [
    ["project root", projectRoot, "directory"],
    [".kontourai root", kontouraiRoot, "directory"],
    ["artifact root", artifactRoot, "directory"],
    ["session directory", sessionDir, "directory"],
    ["workflow state", path.join(sessionDir, "state.json"), "file"],
  ] as const) {
    // lstatSync throws ENOENT for a missing entry, which discarded the label this loop
    // already knows and surfaced a raw Node error instead. Absence is the common case —
    // a mistyped slug, or a verb called before `workflow start` — so it gets the clearest
    // message of the three, naming which component is missing and where it was looked for.
    const stat = fs.lstatSync(entry, { throwIfNoEntry: false });
    if (!stat) throw new Error(`${label} not found at ${entry}`);
    if (stat.isSymbolicLink() || (kind === "directory" ? !stat.isDirectory() : !stat.isFile())) throw new Error(`${label} must be a non-symlink ${kind}`);
  }
  const bundle = path.join(sessionDir, "trust.bundle");
  if (fs.existsSync(bundle)) {
    const stat = fs.lstatSync(bundle);
    if (stat.isSymbolicLink() || !stat.isFile()) throw new Error("workflow trust bundle must be a non-symlink file");
  }
  return sessionDir;
}

function verifyInstalledAssets(projectRoot: string, packageRoot: string, runtime: string): { ok: boolean; problems: string[]; hook_config: string | null } {
  const problems: string[] = [];
  let bundleRoot: string;
  try { bundleRoot = resolveBundle(runtime, packageRoot)?.dir ?? path.join(packageRoot, "dist", runtime); }
  catch (error) { return { ok: false, problems: [`package bundle is invalid (${(error as Error).message}); reinstall the package`], hook_config: null }; }
  for (const relativeRoot of ["build/src", "scripts/hooks"]) {
    const expectedRoot = path.join(bundleRoot, relativeRoot);
    if (!fs.existsSync(expectedRoot)) {
      problems.push(`package bundle is missing: ${relativeRoot}`);
      continue;
    }
    const pending = [expectedRoot];
    while (pending.length > 0) {
      const current = pending.pop()!;
      for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
        const expected = path.join(current, entry.name);
        if (entry.isDirectory()) {
          pending.push(expected);
          continue;
        }
        if (!entry.isFile()) continue;
        const relative = path.relative(bundleRoot, expected);
        const installed = path.join(projectRoot, relative);
        try {
          const stat = fs.lstatSync(installed);
          const matches = runtime === "kiro"
            ? fs.readFileSync(installed, "utf8") === fs.readFileSync(expected, "utf8").replaceAll("__KIRO_PACKAGE_ROOT__", projectRoot)
            : fileSha256(installed) === fileSha256(expected);
          if (stat.isSymbolicLink() || !stat.isFile() || !matches) problems.push(`asset mismatch: ${relative}`);
        } catch { problems.push(`asset missing: ${relative}`); }
      }
    }
  }
  const verifyExactRuntimeFile = (relative: string, expectedContent?: string): void => {
    const expected = path.join(bundleRoot, relative);
    const installed = path.join(projectRoot, relative);
    try {
      const stat = fs.lstatSync(installed);
      const matches = expectedContent === undefined ? fileSha256(installed) === fileSha256(expected) : fs.readFileSync(installed, "utf8") === expectedContent;
      if (stat.isSymbolicLink() || !stat.isFile() || !matches) problems.push(`runtime wiring mismatch: ${relative}`);
    } catch { problems.push(`runtime wiring missing: ${relative}`); }
  };
  const verifyManagedHooks = (relative: string): void => {
    const installedFile = path.join(projectRoot, relative);
    try {
      const stat = fs.lstatSync(installedFile);
      const installed = readJsonFile(installedFile, "installed runtime hook configuration");
      const expected = readJsonFile(path.join(bundleRoot, relative), "packaged runtime hook configuration");
      const installedHooks = installed.hooks as JsonRecord | undefined;
      const expectedHooks = expected.hooks as JsonRecord | undefined;
      const complete = !stat.isSymbolicLink() && stat.isFile() && installedHooks && expectedHooks && Object.entries(expectedHooks).every(([event, groups]) => {
        const actualGroups = installedHooks[event];
        return Array.isArray(groups) && Array.isArray(actualGroups) && groups.every((group) => actualGroups.some((actual) => isDeepStrictEqual(actual, group)));
      });
      if (!complete) problems.push("runtime hook configuration does not contain the packaged managed hooks");
    } catch { problems.push("runtime hook configuration is missing"); }
  };

  let hookConfig: string | null = null;
  if (runtime === "codex") {
    hookConfig = path.join(projectRoot, ".codex", "hooks.json");
    verifyManagedHooks(".codex/hooks.json");
  } else if (runtime === "claude-code") {
    hookConfig = path.join(projectRoot, ".claude", "settings.json");
    verifyManagedHooks(".claude/settings.json");
  } else if (runtime === "opencode") {
    hookConfig = path.join(projectRoot, ".opencode", "plugins", "flow-agents.js");
    verifyExactRuntimeFile(".opencode/plugins/flow-agents.js");
  } else if (runtime === "pi") {
    hookConfig = path.join(projectRoot, ".pi", "extensions", "flow-agents.ts");
    verifyExactRuntimeFile(".pi/extensions/flow-agents.ts");
  } else if (runtime === "kiro") {
    hookConfig = path.join(projectRoot, "agents", "dev.json");
    const expectedAgentsRoot = path.join(bundleRoot, "agents");
    try {
      for (const entry of fs.readdirSync(expectedAgentsRoot, { withFileTypes: true })) {
        if (!entry.isFile() || path.extname(entry.name) !== ".json") continue;
        const relative = path.join("agents", entry.name);
        const rendered = fs.readFileSync(path.join(expectedAgentsRoot, entry.name), "utf8").replaceAll("__KIRO_PACKAGE_ROOT__", projectRoot);
        verifyExactRuntimeFile(relative, rendered);
      }
    } catch { problems.push("runtime wiring missing: agents"); }
  }
  return { ok: problems.length === 0, problems, hook_config: hookConfig };
}

function flowVersionCompatible(version: string, range: string): boolean {
  const actual = version.match(/^(\d+)\.(\d+)\.(\d+)/);
  const minimum = range.match(/(\d+)\.(\d+)\.(\d+)/);
  if (!actual || !minimum) return false;
  const a = actual.slice(1).map(Number);
  const m = minimum.slice(1).map(Number);
  if (a[0] !== m[0]) return false;
  return a[1] > m[1] || (a[1] === m[1] && a[2] >= m[2]);
}

function resolveDependencyPackageJson(packageName: string): string {
  const bundled = path.join(PACKAGE_ROOT, "build/src/vendor", packageName.replace("@kontourai/", ""), "package.json");
  if (fs.existsSync(bundled)) return bundled;
  let candidate = path.dirname(REQUIRE.resolve(packageName));
  for (let depth = 0; depth < 8; depth += 1) {
    const metadata = path.join(candidate, "package.json");
    if (fs.existsSync(metadata)) return metadata;
    const parent = path.dirname(candidate);
    if (parent === candidate) break;
    candidate = parent;
  }
  throw new Error(`could not resolve ${packageName} package metadata`);
}
