# Work Item Contract

> Read [`context/contracts/standing-directives.md`](standing-directives.md) — ratified owner directives that override default engineering conservatism.

This contract defines the provider-neutral vocabulary for selecting, planning, and handing off backlog work. It is the source shape for provider-backed workflows such as `pull-work`; provider-specific adapters map into this model without making GitHub, Jira, Linear, or any other provider the generic language.

Native hosts should consume this vocabulary from `@kontourai/flow-agents` instead of hand-mirroring it: the package exports `workItemStatuses` (the ordered `WorkItemStatus` lifecycle array below) and the `WorkItem`, `SourceProvider`, and `BoardMembership` TypeScript interfaces from its library entry (`src/lib/work-item-vocabulary.ts`). The shipped JSON Schemas, including `backlog-provider-settings.schema.json` whose status enums this vocabulary summarizes, are also resolvable via the package's `./schemas/*` export subpath instead of `require.resolve` path math.

## Provider Roles

- `WorkItemProvider`: supplies issue-like records that represent requested work, defects, chores, or decisions.
- `BoardProvider`: supplies project, board, milestone, sprint, or queue membership and the fields used to order or route work.
- `ChangeProvider`: supplies branch, review, merge request, pull request, changeset, release, or deploy records that represent a published implementation.

A single external system can implement both roles. For example, GitHub Issues is a `WorkItemProvider`, while GitHub Projects is a `BoardProvider`.

## Work Item Shape

Every provider-backed work item should preserve the stable fields below when the provider can supply them. `@kontourai/flow-agents` exports this shape as the `WorkItem` TypeScript interface (with `SourceProvider` and `BoardMembership` for the corresponding nested fields).

| Field | Required | Description |
| --- | --- | --- |
| `id` | yes | Stable provider identifier, such as an issue number, opaque item id, or provider-qualified id. |
| `title` | yes | Human-readable summary. |
| `body` | optional | Main description, problem statement, or request body. |
| `status` | optional | Provider-neutral lifecycle state or mapped board status, such as `todo`, `ready`, `in_progress`, `blocked`, `review`, `verification`, or `done`. |
| `labels` / `tags` | optional | Provider labels, tags, components, or categories used for filtering and triage. |
| `priority` | optional | Provider priority value mapped without changing meaning, such as `P0`, `P1`, or `high`. |
| `size` | optional | Estimated implementation size, complexity, or effort. |
| `risk` | optional | Delivery, technical, product, security, migration, or coordination risk. |
| `blockers` | optional | Blocking work items, decisions, external dependencies, or explicit blocked reasons. |
| `related_links` | optional | URLs or provider references for related issues, discussions, docs, designs, incidents, and decisions. |
| `source_provider` | yes | Provider identity and source location, including provider kind, owner or workspace, repository or project, and canonical URL when available. |
| `project_membership` / `board_membership` | optional | Board, project, milestone, sprint, queue, column, or status-field membership supplied by a `BoardProvider`. |
| `pr_links` | optional | Pull requests, merge requests, or changesets associated with the work item. |
| `artifact_refs` | optional | Workflow artifacts, sidecars, evidence, plans, reviews, handoffs, or durable docs that trace the work. |

Provider-specific fields may be carried as adapter metadata, but generic workflow skills should make selection and handoff decisions from the neutral shape above.

## Planning Base And Drift

Executable work items should record the source revision that shaped their scope. This lets pickup Probe compare the current repository against the assumptions used when the work entered the backlog.

Recommended fields:

| Field | Required | Description |
| --- | --- | --- |
| `planned_base_ref` | recommended | Branch or ref used when shaping the work item, usually `main`. |
| `planned_base_sha` | recommended | Exact commit SHA of `planned_base_ref` at shaping time. |
| `planned_at` | recommended | Timestamp when the work item was shaped or last materially re-shaped. |
| `planning_artifact_ref` | recommended | Idea-to-backlog, design, ADR, or plan artifact that produced the work item. |
| `planning_scope_refs` | optional | Key docs, contracts, schemas, files, or packages considered during shaping. |
| `dependency_refs` | optional | Issues, changes, releases, or commits assumed complete, pending, or blocking during shaping. |

`pull-work` and pickup Probe should compare `planned_base_sha` with the current target ref before planning implementation. At minimum, record:

- current target ref and SHA
- files, docs, contracts, or schemas changed since `planned_base_sha` when they overlap `planning_scope_refs` or likely execution scope
- dependency issue/change state that has moved since shaping
- the revision-freshness severity below, its specific reasons, AND the material-drift outcome it routes to

Drift is tracked along **two distinct, deliberately separate dimensions** (#818 — an earlier draft of
this contract conflated them; do not repeat that mistake):

1. **Revision-freshness severity** — a mechanical grade of *how stale* the planning base is,
   computed by `pull-work`'s reference `WorkItemProvider` adapter.
2. **Material-drift outcome** — a judgment of *why* drift matters and *where the item should route
   next*, produced by pickup Probe from the freshness severity above plus other context (dependency
   state, planning scope, execution-scope overlap) the freshness computation does not itself carry.

Neither is a narrower or superseding version of the other; a caller needing "how stale" reads
severity, a caller needing "what should happen next and why" reads the drift outcome pickup Probe
records.

### Revision-freshness severity (normative — `pull-work`'s emitted diagnostic)

This is the exact vocabulary `pull-work`'s reference `WorkItemProvider` adapter computes in
`classifyRevisionFreshness()` and reports as `revision_freshness.classification`;
`@kontourai/flow-agents` exports it as `ReferenceAdapterFreshnessDiagnostic`, derived from that
function's own `referenceAdapterFreshnessDiagnostics` runtime array so the type cannot silently
drift from what the function returns. The four outcomes are evaluated in this precedence order —
each is a distinct early-return branch, not independently-checked flags:

1. `not_verified` — `planned_base_sha` is missing, OR the current target SHA was not supplied.
2. `fresh` — (checked only once 1. does not apply) `planned_base_sha` equals the current target SHA
   AND no `planning_scope_refs` intersect the reported changed files. This check does **not** also
   inspect `changed_files` for material contract/schema/manifest changes or the planning-base age —
   a matching SHA with no scope intersection is `fresh` even if the caller separately reported
   material files changed or an old `planned_at`.
3. `not_verified` (again, distinct trigger from 1.) — (checked only once 1.–2. do not apply) the
   target moved (or a scope intersection exists despite a matching SHA), but neither `commits_since`
   nor any `changed_files` were supplied — there is no evidence to grade severity from.
4. `stale` — (checked only once 1.–3. do not apply) at least one material-risk signal is present:
   reported changed files touch `context/contracts/` or a dependency manifest
   (`package.json`/`package-lock.json`/`pnpm-lock.yaml`/`yarn.lock`), intersect
   `planning_scope_refs`, ten or more commits landed since `planned_base_sha`, or the planning
   baseline (`planned_at`) is 30+ days old. Route back to `idea-to-backlog` before planning.
5. `drifted` — the target moved (evidence was available, per 3.) but none of `stale`'s material-risk
   signals were met.

### Material-drift outcome (normative — pickup Probe's routing judgment)

This is the vocabulary pickup Probe (`kits/builder/skills/pickup-probe/SKILL.md`,
`kits/builder/skills/pull-work/SKILL.md`) produces to decide where a drifted item routes and why;
`@kontourai/flow-agents` exports it as `WorkItemDriftOutcome`. Probe derives this judgment from the
revision-freshness severity above plus context the freshness computation itself does not fold in —
dependency/blocker resolution state (`dependency_impacts`, from `dependencyImpacts()`), and the
planning scope, expected-files, and conflict-risk context carried through the Builder handoff. No
`WorkItemProvider` CLI mechanically emits this vocabulary today; that is intentional, not a gap — it
is Probe's judgment output, not adapter output, and it depends on inputs (dependency state, active
concurrent-work scope) beyond what a single freshness computation has available.

| Outcome | Meaning |
| --- | --- |
| `no_material_drift` | The work item is still aligned with current main and dependencies. |
| `scope_drift` | Current code/docs changed the intended scope or acceptance criteria; ask for alignment or route back to shaping. |
| `dependency_drift` | Assumed blockers, prerequisites, or related changes moved; refresh dependency assumptions before planning. |
| `contract_drift` | Relevant docs, contracts, schemas, or provider policies changed; re-check the work item against the current contract. |
| `conflict_risk` | Changed files or active work overlap likely execution scope; require worktree, rebase, sequencing, or coordination before planning. |

If a legacy work item lacks `planned_base_sha`, pickup Probe should record the gap and use current main plus provider history as the best available baseline instead of inventing certainty.

## Mutations
Selection and planning are read-only. Hosts that render boards (for example a Tasks board) also
need provider-neutral **write-back**: transitioning a work item's status, updating a field, or
posting a comment, without growing bespoke per-host sync logic. This section is the engine
contract extension for that write-back (issue #776), owner-ratified alongside the read-only shape
above. `@kontourai/flow-agents` exports the mutation types from its library entry
(`src/lib/work-item-mutations.ts`), the same way it exports the read-only `WorkItem` vocabulary
(`src/lib/work-item-vocabulary.ts`) — hosts should import these instead of hand-mirroring them.

### Operations

Three provider-neutral mutation operations cover the write-back surface a board host needs. Each
is defined without assuming any one provider's representation:

| Operation | Meaning | Payload |
| --- | --- | --- |
| `status_transition` | Move a work item to a different provider-neutral lifecycle status. | `{ to_status, to_status_raw? }` — `to_status` (and `base.status`, below) must be one of `workItemStatuses` (`src/lib/work-item-vocabulary.ts`, #775) and nothing looser; `to_status_raw` carries the provider's native status text when the caller already resolved one (e.g. a board column name), so the adapter does not have to re-derive it, but never substitutes for `to_status`. |
| `field_update` | Set a single named field's value (a custom board field, or a mapped field such as `priority`/`size`/`risk`). | `{ field, value }` — `value` is a string, number, boolean, or `null` (`null` clears the field; see "GitHub Mutations" for how each adapter represents clearing and why the GitHub adapter rejects booleans). |
| `comment` | Post a comment on the work item. | `{ body, idempotency_key? }` — see "Comment Idempotency" below. |

A mutation request is a single provider-neutral shape regardless of operation:

```json
{
  "schema_version": "1.0",
  "operation": "status_transition",
  "work_item_ref": { "id": "github:owner/repo#123", "owner": "owner", "repo": "repo", "number": 123 },
  "base": { "status": "in_progress" },
  "payload": { "to_status": "review" }
}
```

| Field | Required | Description |
| --- | --- | --- |
| `schema_version` | yes | `"1.0"`. |
| `operation` | yes | `status_transition`, `field_update`, or `comment`. |
| `work_item_ref` | yes | The target work item's stable id (`WorkItem.id`) plus provider coordinates when known (`owner`, `repo`, `number`), matching the "Work Item Shape" `id` convention. The GitHub adapter additionally *requires* `owner`/`repo`/`number` and rejects rendering without them — see "Render Target Identity Guard". |
| `base` | operation-dependent (see Conflict Policy) | The provider state the mutation was computed from — the write-side counterpart to `planned_base_ref`/`planned_base_sha`. |
| `payload` | yes | The operation-specific payload from the table above. |

A mutation result reports what actually happened, never a silent best-effort guess:

| `status` | Meaning |
| --- | --- |
| `rendered` | The adapter produced the exact provider-native operation (e.g. `gh` argv) for the host to execute; the adapter itself did not execute it (see "Render, Don't Execute" below). |
| `applied` | The adapter executed the mutation directly (only adapters with write access to their own storage, such as a local-file provider, return this). |
| `conflict` | The declared `base` diverged from the provider's current observed state; nothing was rendered or applied (see Conflict Policy). |
| `rejected` | The request was invalid for this provider/operation (e.g. an unresolvable field, a missing required `base`). |
| `not_verified` | The adapter could not determine whether the mutation is safe to apply (e.g. no current observation was available to compare against `base`). |

### Conflict Policy: Provider Wins, With Staleness Detection

Two-way sync creates a clobber risk: an agent's mutation was computed against a snapshot of the
work item that may no longer be current by the time it is applied (a human edited the board, or
another agent already transitioned the status). This contract's policy is **provider wins, with
staleness detection** — the same shape as "Planning Base And Drift" above, applied to mutations
instead of planning scope:

- Every mutation request carries the `base` state it was computed from — the minimum needed to
  detect drift for that operation, not a full work-item snapshot.
  - `status_transition` requires `base.status`: the status the caller last observed.
  - `field_update` requires `base.field_values[payload.field]`: the value the caller last observed
    for that specific field. A request missing its required `base` entry is `rejected` — mutating
    without a declared base would defeat staleness detection, so this contract treats it as
    invalid input rather than a permissive default.
  - `comment` mutations are append-only and do not clobber concurrent state, so `base` is optional
    for `comment`; a missing or stale `base` never blocks a comment.
- Before rendering or applying, the adapter compares the request's `base` against the current
  observed provider state for the same field. If they match, the mutation proceeds
  (`rendered`/`applied`). If they diverge, the **current provider state wins**: the adapter returns
  `conflict` with the observed value and does not clobber it. The caller must re-fetch current
  state (the same remediation pickup Probe already asks for on scope drift) and recompute the
  mutation before retrying.
- This mirrors the read-side drift table's spirit (`no_material_drift` vs. `scope_drift` /
  `conflict_risk`) but is deliberately a smaller, two-outcome vocabulary (`no conflict` /
  `conflict`) scoped to a single field's before/after value, not the broader repository-scope drift
  classification pickup Probe performs.

#### GitHub Render-Time Caveat

The staleness check above is only as strong as the gap between "when it ran" and "when the
mutation actually takes effect." For the **local-file adapter** those are the same instant: the
check and the write happen inside one `withSubjectLock`-serialized critical section (see "Render,
Don't Execute"), so `applied` is an authoritative guarantee — nothing else could have changed the
record in between. For the **GitHub adapter** they are NOT the same instant: `renderGithubMutation`
only *renders* `gh` argv; a host executes it later, out of process, after an unbounded gap (human
review, queued retry, network latency). Provider state can drift again in that gap. This contract
is explicit rather than silently overselling a guarantee it cannot make: **the GitHub adapter's
conflict check is advisory at render time only.** A `rendered` or `conflict` GitHub result carries
`advisory: true` as a machine-readable marker of this (see "GitHub Mutations"). A host that needs a
stronger guarantee must re-observe current state immediately before executing the rendered
`gh_commands` and discard/re-render if it has drifted since; this contract does not itself add an
execution-time precondition mechanism (e.g. a `gh` conditional-request equivalent), matching the
deliberate, minimal scope this section already draws around #776.

### Render, Don't Execute

Mutation adapters keep the same render/execute split already established for GitHub write paths in
this repository (`context/contracts/assignment-provider-contract.md`'s "Implementation Note", and
`publish-change-helper.ts`): a GitHub mutation adapter is a **pure function** that renders the exact
`gh` argv for a mutation and never shells out itself. The calling host executes the rendered argv
(or declines to, on `conflict`/`rejected`) and is responsible for any retry/backoff. A provider
adapter with its own direct storage access (for example a local-file backlog used by tracker-less
repos and evals) may instead apply the mutation itself (`status: "applied"`) — the operation and
conflict-policy vocabulary above is identical either way; only whether execution happens inside or
outside the adapter differs. This is the deliberate, minimal scope for #776: an authenticated
self-executing GitHub mutation path (mirroring `publish-change`'s Wave 2B `ChangeProvider`) is a
distinct, larger trust decision this contract does not make.

### Render Target Identity Guard

Because rendering and executing are split across a trust boundary (see "Render, Don't Execute"), a
mismatched render target is a confused-deputy risk, not just a bug: a caller could render a
mutation carrying one work item's payload against a `target` that names a different repository,
issue, or Projects v2 item — deliberately or by a stale-cache accident — and, without a check, the
adapter would happily produce valid-looking `gh` argv against the WRONG work item. Every GitHub
mutation adapter therefore validates, before rendering any command, that the render target's
repository and number exactly match `request.work_item_ref`'s `owner`/`repo`/`number` (required for
this reason — see the `work_item_ref` field table above). A mismatch, or a `work_item_ref` missing
those coordinates entirely, returns `rejected` with a reason naming both the target and the
declared ref; zero `gh_commands` are rendered. This check runs before the conflict check above and
applies to all three operations, including `comment` (a redirected comment would land on the wrong
issue too).

### Comment Idempotency

Comment mutations are **at-least-once**, not exactly-once, across every adapter in this contract: a
retry after a timeout or a transport failure between rendering/applying and the caller learning the
outcome can result in the same comment being posted twice, because there is no read-before-write
staleness check to fall back on (`comment`'s `base` is optional and non-blocking — see the Conflict
Policy above). A caller that needs to avoid duplicate comments supplies
`payload.idempotency_key`; every adapter that receives one embeds it as a stable, greppable marker
— `<!-- flow-agents:mutation-comment:<idempotency_key> -->` on its own line before the caller's
body, mirroring `assignment-provider.ts`'s `claim_comment_marker` convention — in the
rendered/applied comment body. The **local-file adapter** goes one step further and uses the marker
itself: before appending, it scans the item's existing comments for one already carrying the same
key and, if found, returns `applied` without appending a duplicate (a real, adapter-side dedupe,
possible because the adapter has direct read access to prior comments). The **GitHub render
adapter** cannot dedupe itself — it is a pure function with no access to the issue's existing
comments — so the marker is instead the mechanism a HOST uses: search prior comments for the marker
before executing a rendered comment mutation, and skip execution if it is already present.

### Mutation Capability Flags

A provider declares which mutation operations it supports separately from the read-only capability
flags above (`issues`, `comments`, etc. describe reading, not writing):

| Capability | Meaning |
| --- | --- |
| `status_transition` | Provider can move a work item to a different lifecycle status. |
| `field_update` | Provider can set a named field's value. |
| `comment` | Provider can post a comment. |

`backlog-provider-settings.schema.json`'s optional `mutation_policy` declares `supported_operations`
(this enum) plus `conflict_policy` (currently only `provider_wins_with_staleness_detection`, matching
the policy above) and, for GitHub, which native surface a mutation targets:
`status_transition_target` is `board_status_field` (a GitHub Projects v2 status field) or `labels`;
`field_update_target` is `board_custom_field` (a GitHub Projects v2 custom field) or `labels`. Absent
`mutation_policy`, no mutation capability is assumed; this keeps the addition additive to existing
settings documents.

## Exact observations in a host

The package root exports `WorkItemObservation<Target>`. An observed result
identifies the normalized item, its exact reference, the current mutation
base, the native target and the supported operations. Other results are
`missing`, `unsupported` and `unavailable`. A host must stop on those results
and on a changed target. Display status can include a fallback that the
native mutation base omits. Never use ready-queue membership as the base.

`observeGithubWorkItem` resolves the configured surface. `createTrackerAdapters`
provides scoped Linear team and Jira Cloud project readers, board projections,
assignment checks and advisory renderers. Each host supplies authenticated
transport for those services. `observeTrackerAccount` identifies an active
person within the configured Linear workspace or Jira site. The host checks
that identity against its grant and executes each approved request itself.
`classifyTrackerMutation` distinguishes confirmed success, explicit rejection
and an ambiguous result that needs reconciliation before retry.
`observeChange` independently checks a pull
request's identity and merge facts. Its result conveys no publish, merge or
workflow authority.

## Publish Change Shape

`publish-change` is the provider-neutral step between clean local evidence and release readiness. It publishes the verified diff to a `ChangeProvider`, records the provider result, and collects provider checks without making any one provider's terms core workflow vocabulary.

### Authenticated ChangeProvider completion

For a Builder `pull-request-opened` gate, a generic publish result is descriptive evidence, not
completion authority. The only completion path is the configured public operation
`flow-agents publish-change execute --session-dir <session-dir>`. It accepts bounded title, body,
base ref, head ref, and optional draft intent, and derives repository, immutable head SHA, current
assignment actor, canonical run/definition/step, and current gate-visit identity from Flow state.

ChangeProvider configuration is explicit and secret-free: project
`<repo-path>/context/settings/change-provider-settings.json` overrides global
`$HOME/.config/flow-agents/change-provider-settings.json` in this order: global defaults, matching
global project entry, project defaults, matching project entry. A configured provider must declare
the `ChangeProvider` role and compatible create/observe capabilities. Absent configuration remains
`external_capability_required`; malformed or incompatible configuration remains unavailable with
its reason. Neither state may expose an executable completion claim or be rewritten as a completed
provider change.

An authenticated provider observation is bounded to the operation binding, provider kind,
configuration id and adapter, repository, provider record id/number/HTTPS URL, normalized
published state (`open` or `merged`),
base/head refs and immutable SHA, the bound `assignment_actor`, the authenticated provider's
`provider_actor`, and observation time. Flow must reacquire its subject
lock before persistence and revalidate assignment ownership, active gate visit, request binding,
and effective configuration. It writes only `publish-change.result.json`, attaches only
`pull-request-opened`, requires that canonical evaluation to advance exactly one step, and projects
the resulting state.

Caller-authored result JSON, generic evidence, and private/package-internal writers have no
completion authority. Authentication data and provider diagnostics must not be persisted in
configuration, artifacts, trust bundles, logs, or snapshots. A retry after provider or transport
failure must recover an exact matching published change before attempting another create. An exact
merged record is valid when reconciling provider work that completed before the local run caught up;
ambiguity, wrong repository/base/head/SHA/intent, stale or closed-but-unmerged records, or multiple matches fail without
creating or selecting a duplicate.

### References

Use typed references instead of provider-specific nouns in core artifacts:

| Ref | Description |
| --- | --- |
| `work_item_ref` | Provider-backed work request, defect, task, or decision selected for the workflow. |
| `board_ref` | Project, board, queue, milestone, sprint, or planning surface that contextualizes the work item. |
| `change_ref` | Published implementation record such as a pull request, merge request, changeset, review request, release proposal, or deploy request. |
| `evidence_ref` | Workflow evidence, CI/check run, test report, review artifact, governance report, or provider-native proof linked to the change. |

### PublishChangeResult

A publish-change result should preserve:

| Field | Required | Description |
| --- | --- | --- |
| `provider` | yes | Stable provider id and adapter version when known. |
| `status` | yes | `published`, `updated`, `skipped`, `failed`, or `not_verified`. |
| `work_item_refs` | optional | Work items the change intends to address. |
| `board_refs` | optional | Board or project records affected by the change. |
| `change_ref` | optional | Provider change identity, canonical URL, branch, target, and state. Required unless status is `skipped`, `failed`, or `not_verified`. |
| `closing_reference_check` | optional | Whether the provider recognized references that will close or resolve work items. |
| `provider_checks` | optional | Provider-native checks such as CI, required review, policy, mergeability, status, or deployment gates. |
| `evidence_refs` | optional | Local sidecars, standard evidence artifacts, provider checks, and external evidence records used for release readiness. |
| `summary` | yes | Human-readable outcome and next action. |

### ClosingReferenceCheck

Closing-reference recognition is provider behavior. Core workflow artifacts should record the neutral result:

| Field | Required | Description |
| --- | --- | --- |
| `expected_work_item_refs` | yes | Work items the change is expected to close, resolve, or complete. |
| `recognized_work_item_refs` | yes | Work items the provider reports as recognized by the change record. |
| `missing_work_item_refs` | yes | Expected refs not recognized by the provider. |
| `status` | yes | `pass`, `fail`, `not_verified`, or `skip`. |
| `evidence_refs` | optional | Provider API response, rendered body, check output, or dry-run fixture supporting the result. |

If closing behavior matters and expected refs are missing, publish-change must return `fail` or `not_verified`; do not hide it as a successful publish.

### Provider Checks

Provider checks are external facts used by evidence-gate and release-readiness. Examples include CI checks, required status checks, branch protection, mergeability, required review, deployment checks, and external policy checks. Record them as provider-neutral check records with status `pass`, `fail`, `not_verified`, or `skip`, plus evidence refs.

Missing provider checks are risk-sensitive:

- Docs-only changes may pass with an explicit `skip` when the skipped provider check is not required by the repository and the artifact records why local review is enough.
- Runtime, schema, package, hook, security, migration, release, or infrastructure changes require provider check evidence or an explicit `not_verified` / release `hold`.
- A provider being unavailable is not a pass. Record `not_verified` unless the workflow explicitly chooses a low-risk no-provider path.

## Capability Flags

Adapters must describe provider capabilities explicitly so workflows can avoid assuming unavailable fields.

| Capability | Meaning |
| --- | --- |
| `issues` | Provider can list or read issue-like work items. |
| `projects_boards` | Provider can list or read project, board, queue, sprint, or milestone membership. |
| `status_fields` | Provider exposes lifecycle, column, state, or status field values. |
| `custom_fields` | Provider exposes typed project or work item fields beyond the base shape. |
| `dependencies` | Provider exposes blocked-by, blocks, parent-child, or linked-dependency relationships. |
| `labels` | Provider exposes labels, tags, components, or categories. |
| `milestones` | Provider exposes milestones, releases, iterations, or equivalent delivery targets. |
| `assignees` | Provider exposes owner or assignee information. |
| `pr_links` | Provider exposes pull request, merge request, changeset, or branch links. |
| `comments` | Provider exposes discussion comments or activity entries. |
| `change_records` | Provider exposes branch, pull request, merge request, changeset, release, deploy, or review records. |
| `closing_references` | Provider reports whether change text or metadata will close, resolve, or complete linked work items. |
| `checks` | Provider exposes CI, status, review, mergeability, policy, deployment, or equivalent checks. |

Capabilities are descriptive, not discovery settings. Provider settings and configured-provider discovery are separate implementation concerns.

## Status Guidance

Adapters may keep the provider's original status in metadata, but workflow-facing status should be mapped to a small neutral category when possible. `@kontourai/flow-agents` exports this list as the ordered `workItemStatuses` array (and the `WorkItemStatus` type):

- `todo`: known work that is not ready or started.
- `ready`: scoped work that can be selected.
- `in_progress`: work currently owned or being implemented.
- `blocked`: work waiting on another item, decision, access, or external event.
- `review`: work waiting for human or automated critique.
- `verification`: work waiting for validation, evidence, or CI.
- `done`: accepted, closed, merged, released, or otherwise complete according to the provider.

When a provider has more detail than these categories, carry it in `project_membership`, `board_membership`, or adapter metadata rather than expanding the generic status vocabulary.

## GitHub Mapping

GitHub is the first concrete mapping for this contract, not the generic vocabulary.

### GitHub Issues as `WorkItemProvider`

| Work item field | GitHub Issues source |
| --- | --- |
| `id` | Repository-qualified issue number or node id. |
| `title` | Issue title. |
| `body` | Issue body. |
| `status` | Read the configured Projects Status field or `status:<value>` label. Without an explicit surface, prefer a mapped project status, then the label, then issue state. |
| `labels` / `tags` | Issue labels. |
| `priority`, `size`, `risk` | Labels or GitHub Projects custom fields when present. |
| `blockers` | Linked issues, task lists, project fields, or issue body references marked as blocked/blocking. |
| `related_links` | Issue links, closing references, discussions, docs, and cross-references. |
| `source_provider` | `github`, repository owner/name, issue number, node id, and issue URL. |
| `pr_links` | Linked pull requests, closing PRs, branches, or manually referenced PR URLs. |
| `artifact_refs` | `.kontourai/flow-agents/<slug>/` artifacts, plan/review/evidence links, and promoted docs referenced from the issue or workflow. |

### GitHub Projects as `BoardProvider`

| Board field | GitHub Projects source |
| --- | --- |
| `project_membership` / `board_membership` | Organization or repository project, project item id, view or board name when known, status field, milestone, iteration, and custom fields. |
| `status` | Mapped project status field when it is more workflow-relevant than issue open/closed state. |
| `priority`, `size`, `risk` | Project custom fields or labels when those fields are configured. |
| `blockers` | Project dependency fields, linked issues, or custom blocked fields when configured. |
| `related_links` | Project item URL, project URL, milestone URL, and linked provider references. |

GitHub capability flags should reflect what the current token and project configuration can actually read. Do not treat unavailable project fields as empty truth; record them as not available or `NOT_VERIFIED` in workflow evidence when they affect selection.

### GitHub Pull Requests as `ChangeProvider`

| Publish/change field | GitHub source |
| --- | --- |
| `change_ref` | Pull request number, node id, head branch, base branch, URL, merge state, and review state. |
| `work_item_refs` | Issues linked in the pull request body, branch, commits, manually supplied metadata, or GraphQL closing issue references. |
| `closing_reference_check` | Provider-recognized closing issues from GitHub, compared with expected issue refs. |
| `provider_checks` | Check runs, status checks, required reviews, branch protection, mergeability, and deployment checks visible to the token. |
| `evidence_refs` | Workflow sidecars, verification summaries, CI URLs, check run URLs, review artifacts, and release-readiness records linked from the pull request. |

GitHub is the first adapter/example for publish-change. Core workflow text should still say `change_ref`, `provider_checks`, and `closing_reference_check` unless it is inside a GitHub mapping or example.

### GitHub Mutations

The GitHub mutation adapter renders `gh` argv and never executes it (see "Render, Don't Execute"
above). Every rendered record carries `{ operation, status, work_item_ref, base_ref, gh_commands?,
conflict?, advisory? }`, where `base_ref` is the `owner/repo#number` coordinate the argv targets and
`gh_commands` (present only when `status` is `rendered`) is a JSON array of argv arrays — one
element per `gh` argument, matching the `assignment-provider-contract.md` `gh_commands` execution
contract: the host must run each entry as argv, never reconstruct or concatenate it into a shell
string. `advisory: true` is present on `rendered`/`conflict` results for `status_transition`/
`field_update` — see "GitHub Render-Time Caveat" above; it is never present on `comment` (no
conflict check applies) or on `not_verified`/`rejected` (nothing was checked or matched).

| Operation | Default GitHub representation | With `mutation_policy` project-field target |
| --- | --- | --- |
| `status_transition` | Swap a `status:<value>` label in one `gh issue edit` command (remove a differing `base.status` and add `payload.to_status`) — the same label-prefix convention `priority`/`size`/`risk` already use above. | `gh project item-edit --field-id <status field> --single-select-option-id <option>` against the configured GitHub Projects v2 item. |
| `field_update` | Swap a `<field>:<value>` label the same way; `value: null` removes the label without adding a replacement (a clear, not a swap-to-empty-string). Boolean `value` is rejected (`status: "rejected"`) — neither labels nor a Projects v2 field has an unambiguous boolean representation here; callers that need one should model the field as a string (`"true"`/`"false"`) or a single-select option instead. | `gh project item-edit --field-id <field>` with `--text` or `--number` chosen from the payload value's type; `value: null` renders `--clear` (the field's actual clearing form) instead of a text/number flag. Boolean `value` is rejected the same as the labels case. |
| `comment` | `gh issue comment <number> --repo <owner>/<repo> --body <text>`, where `<text>` is the idempotency-marker-prefixed body from "Comment Idempotency" when `payload.idempotency_key` is present. | Same — comments are not project-field-scoped. |

A `conflict` result never renders `gh_commands` — the host receives the observed divergence instead
and must re-fetch before retrying, per the Conflict Policy above. A `rejected` result (invalid
shape, a render-target mismatch, or an unsupported value like a boolean `field_update`) also never
renders `gh_commands`.

## Artifact References

Workflow artifacts should be linked by stable path or URL and should preserve traceability to source work items:

- pull-work artifacts that capture board snapshots and selection rationale
- plan artifacts and `acceptance.json`
- execution handoffs and modified-file evidence
- review, verification, evidence, release, and learning sidecars
- promoted durable docs or release notes

`artifact_refs` should not replace provider state. They connect agent workflow evidence back to the provider-backed work item.
