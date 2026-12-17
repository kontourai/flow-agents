---
title: Open Factory Planning
---

# Open Factory Planning

`@kontourai/flow-agents/open-factory-plan` turns an [Open Factory Spec 0.2.0](https://github.com/warpdotdev/open-factory-spec/blob/b1eb020dfc8de1c475c6bfdc8d2a9b6274370785/SPEC.md) project into a bounded plan for one local run of its blueprint. The host declares what it can enforce. If it cannot enforce everything the run requires, the planner returns diagnostics that name each requirement it could not meet. It also provides a deterministic run reducer that keeps waits, route-backs, failed attempts and cancellation in an append-only history.

A plan is not permission to run. Every plan carries `approval: "not-granted"`. The planner executes nothing, fetches nothing, resolves no shared components and grants no credentials. It builds on [Open Factory Inspection](open-factory-inspection.md), lives in Flow Agents rather than in Flow core, and at run time loads only Node built-ins and `yaml`. It uses Flow's published `FlowExpectation` and `FlowDefinition` types for evidence and exports, but does not load Flow at run time.

## Plan a snapshot

```ts
import { planOpenFactoryFiles, OPEN_FACTORY_HOST_CAPABILITIES_FORMAT } from "@kontourai/flow-agents/open-factory-plan";

const result = await planOpenFactoryFiles(files /* { "factory.yaml": bytes, "workers/foreman/worker.md": bytes, ... } */, {
  host: {
    format: OPEN_FACTORY_HOST_CAPABILITIES_FORMAT,
    host: { name: "station", version: "1.0.0" },
    execution: { inline: true, childRun: false },
    humanPause: true,
    agents: [{ harness: null, models: ["auto"], reasoningLevels: [], auth: [] }],
    runners: [],
    repositories: [{ codeForge: "github", owner: "kontourai", name: "station" }],
    secrets: [],
    scopedSkills: false,
    network: { denyAll: true, allowHosts: false, denyHosts: false },
    hooks: [],
  },
  bindings: { gates: { inspect: { maintainer_decision: { answers: ["approve", "revise", "cancel"] } } } },
  hostRevision: commitSha,
});
if (result.status === "blocked") for (const d of result.diagnostics) console.log(d.category, d.code, d.subject, d.message, d.hint);
```

Pass the bytes the host already holds, for example from Git objects at one commit. The planner inspects them with `inspectOpenFactoryFiles` and plans only a `complete` inspection. It reads no directory itself, so the plan describes exactly the bytes supplied. It throws only for malformed options; any project content, including hostile content, produces a result.

The example above is Station's [example review Factory](https://github.com/kontourai/station/blob/7568ff8a4ab7a2faa05a7dc6a82e608e1b4e6dc3/factory.yaml). It plans as three inline stages, `scope`, `inspect` and `report`, with an unconditional `maintainer_decision` pause on `inspect`. The `answers` binding is the host's own decision; the planner does not read `x-station`.

## Binding and identity

`factoryDigest` is `sha256:` followed by the sha256 of the `sha256sum`-style lines `<sha256 of bytes>  <path>\n` for every supplied file, sorted by the UTF-8 bytes of the path. For a checkout whose paths contain no whitespace, this equals:

```sh
find . -type f ! -path './.git/*' | sed 's|^\./||' | LC_ALL=C sort | xargs shasum -a 256 | shasum -a 256
```

Every supplied file counts, including files the inspector does not read, so any byte change produces a new plan. `plan.binding` also records the pinned spec revision, the inspection format, the host name and version, `capabilitiesDigest` and `bindingsDigest`. It records `hostRevision` as the host asserts it, without verifying it. `configurationDigest` covers the factory, capabilities and bindings digests. `openFactoryPlanDigest(plan)` is the canonical-JSON digest of the whole plan. A run state is bound to that digest and rejects events against a different plan.

## Host capabilities

Each entry in `host` is an allowlist matched exactly. Anything the host does not declare is refused. There are no wildcards and no defaults that widen access.

| Field | What the planner requires |
| --- | --- |
| `execution.inline`, `execution.childRun` | One for each stage that runs in the scope worker's session or is dispatched as a child run (SPEC §5.3). |
| `humanPause` | Required by every gate. |
| `agents` | `model: <id>` needs the id listed under `harness: null`. `harness` needs its exact type, model, reasoning level and auth source. A model of `""` (the environment default) must be listed explicitly. |
| `runners` | The worker's effective runner, which the host must provide as its file declares. Computer-use runners are refused. No runner means the host's default environment. |
| `repositories` | Non-deferred Factory repositories, every effective `requiredRepos` entry, and every hook repository. |
| `secrets` | Effective worker secrets, `harness.auth` secrets and runner registry credentials, by name. The plan lists the names; it never sees values. |
| `scopedSkills` | Required when a worker sees any skill, because the host must give it exactly its effective set. |
| `network` | `{}` needs `denyAll`. Host lists need `allowHosts` or `denyHosts`. No policy needs nothing. |
| `hooks` | Every effective hook's `format`, its source kind (`repository` or `absolute-path`), deferred loading, and its `onAsk` behavior. `strict: false` never makes an unsupported format acceptable (SPEC §4). |

The plan keeps, for each worker, every effective setting together with the level that set it. That preserves the difference between an omitted field, which inherits and is labeled with the level it came from (for example `workerDefaults`), and a cleared field: `secrets: []` gives `{ names: [], source: "worker" }`, and `reasoningLevel: null` gives `null` with source `worker`. Hooks keep their order, the effective worker hooks followed by the Factory hooks, and the level that declared each one.

## Explicit bindings

The spec leaves some meaning to prose. The planner never infers it. The host supplies it in `bindings`, and a binding that does not apply to a planned stage, gate or edge is refused, so a typo fails loudly instead of doing nothing.

- **`gates.<stage>.<gate>.answers`** gives a gate a closed answer vocabulary. Without one, any answer from an identified responder satisfies the pause.
- **`decisions.<stage>`** binds a stage's ordered prose branches to one of its unconditional gates. Every answer selects exactly one edge, named by its authored `order` and `target`, and every edge must be selected by at least one answer. The `when` text stays in the plan verbatim and is never evaluated. A branching stage with no decision binding is refused.
- **`evidence.<stage>`** lists published Flow `trust.bundle` expectations the host's verifier must pass before the stage's gates open. Only required expectations are accepted. The planner never derives an evidence check from `outputs`, prompts or gate text.

## Supported subset

- One inline root scope of local leaf stages, staffed by local workers, with inline or child-run execution as declared.
- A single unconditional entry (`start.to: <stage>`).
- Unconditional transitions, and prose branches bound through `decisions`. Loops, including route-backs, are allowed, within `maxStageAttempts` (default 3, ceiling 100) attempts per stage. `bounds.maxTransitions` caps the run at stages × attempts.
- Unconditional gates as human pauses, in authored order.
- Stage prompts inline or from files, carried as text or as a sha256 digest and byte count.

Refused as `unsupported` or `unbound`: nested and imported scopes, shared workers and blueprints (`extends`), conditional gates (`when`), conditional entries, MCP servers, worker `params`, mixed-type harness inheritance, computer-use runners, automations, webhooks, scorers, benchmarks, integrations, cloud federation, top-level `secrets` and `mcpServers` (the spec does not state how they apply to runs), and a network policy whose host lists are both empty. Stages that cannot be reached from the entry are listed in `unreachableStages` and are not planned. The inspector reports `x-` keys on the Factory, workers and runners, and the plan lists them in `uninterpretedExtensions` without interpreting them. The inspector does not report extensions on stages or gates.

## Run a plan

```ts
import { advanceOpenFactoryRun, startOpenFactoryRun } from "@kontourai/flow-agents/open-factory-plan";

let state = startOpenFactoryRun(result.plan);
state = await advanceOpenFactoryRun(result.plan, state, {
  runStage: async ({ stage, worker, attempt }) => ({ status: "pending" }),        // or completed / failed
  verifyEvidence: async ({ expectation }) => ({ status: "pending" }),             // or verified pass / fail with verifier and ref
  requestHumanResponse: async ({ pause }) => ({ status: "pending" }),             // or responded / canceled
});
// Persist `state`; call advanceOpenFactoryRun again to resume.
```

Each stage attempt runs its work, then its evidence checks in order, then its pauses in order, then its route. `applyOpenFactoryRunEvent(plan, state, event)` is the pure reducer underneath. It reads no clock, randomness, file or network, so replaying the same events gives the same state. It refuses, with a stable code and the state unchanged:

- a human response while evidence is due (`run.phase-mismatch`). **A human response can never pass an evidence check.**
- evidence for a check other than the one due, or evidence without a verifier and reference.
- an answer outside a gate's bound vocabulary, or a response without an identified responder.
- an event for a stale stage attempt, a state from another plan, or any event after the run is terminal.

`waiting` records a pending step and is cleared by any progress. A failed attempt or failing evidence ends the run as `failed`. A run that exceeds its attempt budget ends as `blocked`. Cancellation, from the host or from a pause, ends the run as `canceled`. The history keeps every attempt, verdict, response, route (with the gate answer that chose it) and the cancellation. `advanceOpenFactoryRun` throws `OpenFactoryRunRefusal` when a host returns something the plan does not allow.

The host remains responsible for running each stage with the planned worker, prompt digest, skills, runner, repositories, secrets, network policy and hooks, for authenticating responders, and for verifying evidence. Use Flow's published trust-bundle evaluation for that.

## Flow export

Pass `flowDefinitionId` to request a Flow definition. The planner produces one only when the plan maps onto Flow without dropping anything Flow can represent: a single unconditional sequence covering every planned stage, stage names that are valid Flow step ids, no human pauses and no decisions, and at least one evidence binding. The steps follow the run order. Each stage with evidence becomes a `<stage>-evidence` gate whose `expects` are the bound expectations. The definition version is `configurationDigest`. Otherwise `flowExport.reasons` says why no definition was produced. Workers, prompts and execution settings stay in the plan, because Flow definitions do not describe who runs a step.

## Limitations

- One run of the root blueprint is planned. Triggers, automations and stage-targeted entry are not.
- An explicit `allowedHosts: []` blocks planning even when `deniedHosts` is present. Omit the allowlist to request a denylist alone, or use `{}` to deny all non-platform egress.
- The planner checks declarations, not hosts: it relies on the host's capability declaration being true.
- Evidence verification, responder identity and secret delivery happen in the host.

## Upstream feedback

These proposals extend the [inspection feedback](open-factory-inspection.md#upstream-feedback) for the [Open Factory Spec](https://github.com/warpdotdev/open-factory-spec) repository.

1. **Deterministic branch semantics.** Conditional edges and gate `when` are prose for the scope worker. Proposal: an optional structured form that routes on a named gate answer from a declared vocabulary, so a runtime can route without interpreting prose.
2. **Gate answer vocabularies.** Gate `outputs` describe a response in prose. Proposal: an optional `answers` list, so hosts don't each invent an extension, as Station's `x-station.answers` does.
3. **Evidence versus responses.** The spec defines human gates but no verified checks. Proposal: state that a human gate response never satisfies an automated check, and give a hook for referencing an external evidence contract.
4. **Configuration identity.** Proposal: define a reproducible digest of a Factory tree (for example sorted `sha256sum` lines) so tools can bind plans, approvals and results to the same bytes.
5. **Empty network host lists.** Proposal: state what `{ allowedHosts: [] }` means, and whether it differs from `{}`.
6. **Unmatched branches.** Proposal: state what happens when no edge in an ordered conditional list applies.
