---
title: Work Item And Change Adapters
---

# Work Item And Change Adapters

Flow Agents uses provider-neutral workflow vocabulary and maps it to concrete tools through adapters. GitHub is the first adapter and the most common example, but core workflow gates should talk about work items, boards, changes, checks, and evidence instead of assuming GitHub-specific records.

The source contract is `context/contracts/work-item-contract.md`.

## Provider Roles

Use these roles in artifacts and docs:

- `WorkItemProvider`: issue-like requested work, defects, chores, or decisions.
- `BoardProvider`: project, board, queue, sprint, milestone, or planning state.
- `ChangeProvider`: published implementation records such as pull requests, merge requests, changesets, release proposals, or deploy requests.

A provider can implement more than one role. GitHub Issues maps to `WorkItemProvider`, GitHub Projects maps to `BoardProvider`, and GitHub Pull Requests maps to `ChangeProvider`.

## Observe a single issue

A ready queue can omit the issue a person is working on. Use the package root
to read that issue with the resolved GitHub settings. Leave the selection
filters in place. The following function accepts a host reader if the host
already manages GitHub access.

```js
import { observeGithubWorkItem } from "@kontourai/flow-agents";

export async function inspectIssue(settings, read, signal) {
  const result = await observeGithubWorkItem({
    settings,
    work_item_ref: { id: "github:example/project#123" },
    signal,
  }, read);
  if (result.status !== "observed") return result;
  const { item, observed, target, supported_operations } = result;
  return { item, observed, target, supported_operations };
}
```

Use the work item's `id` and `source_provider` for the link. Only `observed`
describes the current mutation base. A GitHub issue with no status label can
display as `todo` while having no status to replace. An ambiguous label or
a value outside the lifecycle vocabulary cannot authorize a transition.

For a status change, call again with the desired `to_status`. For a Projects
v2 target the reader matches the project owner and number, the active item
and its single-select Status field. It resolves a unique destination option.
The target includes the option's intended status, which the renderer checks
against the request. A partial project read, missing membership or missing
project permission cannot silently switch a write to labels.

Only consider an operation in `supported_operations`. Keep the base the person
reviewed in the request. Pass the fresh `observed` and `target` as
`{ observed, providerTarget: target }` to `createGithubMutationRenderer().mutate`.
Recheck identity and target before executing advisory output. A conflict
requires review. `missing`, `unsupported` and `unavailable` all stop the write.
A 404 can reflect private access and does not prove deletion.

A GitHub status label swap renders one `gh issue edit` invocation with both
`--remove-label` and `--add-label`. Reapplying the same status omits removal.
The host still needs to check the final labels after an uncertain response.

The default GitHub readers use an authenticated, trusted system installation
of `gh` for github.com. The API process runs in an empty directory with a
bounded deadline and response size. Hosts with their own credential handling
or a user-owned CLI can pass a `GithubObservationReader` that returns parsed
GitHub responses and respects the abort signal. It must keep credentials
inside the host, enforce the selected account and restrict requests to the
intended origin. Project fields need project read access in addition to
issue access.

## Browse Linear and Jira Cloud

Use one adapter per account and team or project. Supply the host's
authenticated transport and the native state IDs for that scope. A Linear
team and a Jira project act as boards. The existing GitHub CLI settings file
keeps its GitHub-specific shape.

```js
import { createTrackerAdapters, trackerWorkItemRef } from "@kontourai/flow-agents";

export async function reviewBacklog(transport, signal) {
  const selection = {
    filters: {
      issue_state: "open", include_labels: [],
      ready_statuses: ["ready"], exclude_statuses: ["done"],
    },
    wip_policy: {
      prefer_finishing_active_work: true, active_statuses: ["in_progress"],
    },
  };
  const settings = {
    kind: "jira", site: "example.atlassian.net", project: "ENG",
    selection, status_map: { "10001": "ready", "10002": "review" },
  };
  const tracker = createTrackerAdapters(settings, transport);
  const page = await tracker.search({ query: "sync", first: 20, signal });
  const ref = trackerWorkItemRef(settings, "ENG-42");
  if (!ref) throw new Error("Issue outside this project");
  return { page, detail: await tracker.observe({ work_item_ref: ref, signal }) };
}
```

For Linear, set `kind: "linear"`, supply `workspace` and `team` in place of
`site` and `project`, and key the status map by Linear workflow state IDs.
The canonical IDs include their scope, such as `linear:example/ENG-42` and
`jira:example.atlassian.net/ENG-42`. A plain key resolves only within the
configured scope. Supply a transport that receives `{ method, url, body? }`
and an optional signal and returns `{ status, body }` with parsed JSON.
Enforce the exact service origin, refuse redirects, bound time and bytes,
and keep credentials out of settings, requests returned to callers and logs.

Search reads a page independent of readiness. Pass `nextCursor` as `cursor`
for another page. Use words for Jira summary searches. The adapter builds
the JQL. To classify native rows or select ready items use
`tracker.workItems.list(settings, rows)` and `tracker.board.readBoard(settings, rows)`.
Review warnings for unmapped statuses. The assignment adapter checks native
assignees first. Pass a durable Flow assignment provider as the third factory
argument for agent claims. Claiming or releasing never reassigns a person.

The default is read only. Explicit `supported_operations` can enable
`comment` and `status_transition` rendering. Status mappings must be unique
in both directions. For a move, observe with `to_status` and require an
eligible destination in the same Linear team or a unique available Jira
transition without a form. Pass the reviewed target as `providerTarget` to
`tracker.mutate`. It rechecks the issue and can return an advisory request.
The host owns approval, execution, duplicate protection and recording the
actual result. A rendered request never establishes that a write happened.

### Check the acting account and record a write

Call `observeTrackerAccount(settings, transport, signal)` from the package
root with the same credential and scope you intend to use for the issue.
It reads Linear's viewer and workspace or Jira's current user. An
`observed` result identifies the active person by `kind`, `scope` (workspace
or site), `id` and `name`. Match the ID and scope to the person's connected
account and show the name for review. Stop on `unavailable` or a mismatch.
Check the exact issue and supported operation separately. A successful
account read says nothing about permission to edit that issue.

After the host sends an approved request, pass the result of
`tracker.mutate` and the matching HTTP reply to
`classifyTrackerMutation(rendered, response)`. Pass `undefined` for a lost
reply. Use `{ status: 204, body: null }` for Jira's empty transition reply.

- `succeeded` identifies a confirmed operation. A comment also includes
  `commentId`. Linear must report success for the expected issue and,
  for a move, the requested state. Jira must return a comment URL on the
  expected issue or an empty 204 for the requested transition.
- `rejected` identifies an explicit refusal. Resolve the cause and review
  the target again before considering a retry.
- `ambiguous` includes partial GraphQL results, lost replies and mismatched
  identities. Reconcile against the provider before attempting another write.

The classifier has no transport. Keep the request and response paired in
the host's attempt log, with credentials and private response bodies omitted.

## Observe a pull request

`supportsChangeObservation({ provider: "github", host: "github.com" })` checks
adapter availability locally. Call `observeChange` with those fields,
`repository: { owner, name }` and a decimal PR number as the string `ref`.
An optional second argument supplies a GitHub REST GET reader. The third
argument is an abort signal. The result is `open`, `merged`,
`closed-without-merge` or `unavailable`. A closed state alone cannot prove a
merge. This read needs no Flow gate and never publishes or merges a change.
The host decides which PRs count towards completion.

## Publish Change

`publish-change` runs after local evidence is clean enough to share and before release readiness. It should produce a `PublishChangeResult` with:

- `work_item_refs`: the selected work items the change intends to satisfy.
- `board_refs`: any board/project/queue records that contextualize the work.
- `change_ref`: the published provider change record.
- `closing_reference_check`: whether the provider recognized expected close/resolve references.
- `provider_checks`: CI, status, review, mergeability, deployment, policy, or equivalent checks.
- `evidence_refs`: local sidecars, verification reports, standard evidence artifacts, and provider-native proof.

If a provider is unavailable, record `not_verified` unless the workflow explicitly selected a low-risk no-provider path.

### Authenticated operation boundary

The Builder `pull-request-opened` gate is completed through the provider-neutral public operation,
not by writing a generic `PublishChangeResult`. When effective ChangeProvider settings are
configured, status exposes `flow-agents publish-change execute --session-dir <session-dir>` with
bounded title, body, base ref, head ref, and optional draft inputs. Settings are deep-merged in
ascending precedence: global defaults, matching global project entry, project defaults, then the
matching project entry in `context/settings/change-provider-settings.json`; the global file is
`$HOME/.config/flow-agents/change-provider-settings.json`. Unconfigured or incompatible settings stay
`external_capability_required` and expose no executable completion path.

The command derives repository, immutable head SHA, assignment actor, canonical run, and current
gate visit. The adapter returns a bounded, authenticated observation containing provider identity
and adapter, repository, provider record id/number/HTTPS URL, normalized published state
(`open` or `merged`), base/head refs and SHA,
actor, and observation time. Flow rechecks the assignment, gate visit, request binding, and provider
configuration under its subject lock; it then persists only `publish-change.result.json`, records
only `pull-request-opened`, requires Flow to advance exactly one canonical step, and projects the result.

Caller-authored JSON, generic continuation evidence, and package-private writers are not adapter
results and cannot advance the gate. Authentication material and raw provider diagnostics must not
be placed in settings, result artifacts, evidence, logs, or snapshots. Provider failures remain
failures: callers correct the condition and retry the public operation; they do not bypass it with
a local result file.

## Planning Base Drift

When a work item is shaped for the backlog, record the target ref and commit SHA that informed the plan, usually current `main`. Provider adapters should preserve that as `planned_base_ref`, `planned_base_sha`, `planned_at`, and `planning_artifact_ref` when possible.

At pickup time, compare the current target SHA with the planned base SHA before planning implementation. If relevant files, docs, contracts, schemas, or dependency states changed, pickup Probe should classify the drift as `no_material_drift`, `scope_drift`, `dependency_drift`, `contract_drift`, or `conflict_risk` and ask for alignment when the drift changes scope or risk. This material-drift judgment is a distinct dimension from `pull-work`'s mechanical `fresh`/`drifted`/`stale`/`not_verified` freshness severity (work-item-contract.md "Planning Base And Drift") — Probe produces the former from the latter plus dependency/scope/conflict context, it does not replace it.

GitHub can store this in the issue body, a managed comment, a source artifact, or adapter metadata. Core workflow logic should still treat it as provider-neutral work item metadata.

## GitHub Adapter Example

For GitHub, `publish-change` usually means:

- commit the verified diff
- push the branch
- open or update a pull request
- render the pull request body from a file or structured template
- include issue closing references, workflow evidence, verification summary, and artifact links
- ask GitHub which issue references it recognizes
- collect pull request checks, required reviews, mergeability, and status checks

The shipped GitHub adapter uses direct `gh` argv behind the `ChangeProvider` interface. It
authenticates, finds an exact published pull request by configured repository/base/head/SHA and
title/body/draft intent, or creates one only when none exists; it then re-observes the canonical
record. Open records support the normal path, while merged records support truthful reconciliation
after provider work completed ahead of the local run. An ambiguous create failure triggers one
recovery query before failure is returned. Multiple matches, a closed-but-unmerged/stale/wrong record, malformed output, unavailable `gh`, or failed
authentication must not select a record or create a duplicate.

GitHub-specific words belong in adapter sections and examples. The shared workflow result should still be expressed as `change_ref`, `closing_reference_check`, `provider_checks`, and `evidence_refs`.

## Risk-Based Missing Checks

Provider checks are not equally important for every change.

Docs-only changes can pass with an explicit `skip` when:

- the repository does not require a provider check for the change
- local diff review or docs validation is enough for the stated risk
- the evidence names the skipped check and the reason

Runtime, schema, package, hook, security, migration, release, infrastructure, or deployment changes require stronger evidence. Missing provider checks for those changes must become `not_verified` in evidence-gate or `hold` in release-readiness until CI or equivalent proof is available.

Do not treat missing CI, missing required review, missing branch protection data, or provider API failure as a clean pass for risky changes.

## Artifact Lifecycle

Local workflow artifacts under `.kontourai/flow-agents/<slug>/` or a distribution-specific artifact root are runtime/session state by default. Provider records may link to those artifacts, but long-lived decisions should be promoted into durable docs, release notes, changelogs, ADRs, or provider comments/descriptions that are intended to persist.
