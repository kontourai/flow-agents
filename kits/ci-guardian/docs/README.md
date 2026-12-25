# CI Guardian Kit

`ci-guardian` is a standalone, reusable Flow Kit for reactive trunk/CI self-healing. It orchestrates incident recovery through Flow's native gates, bounded route-backs, human exceptions, and portable run continuation — with **zero dependency on Station or any single always-on local server**.

Use the same Flow Definition and trust-bundle evidence contract headlessly inside GitHub Actions, on a remote CI runner, or interactively inside a local agent host (Station, Codex, Claude Code, or a custom worker).

## Flow Overview (`ci-guardian.ci-guardian`)

Every run is bound to a `ci-incident` subject (conventionally `ci-incident/v1:<owner>/<repo>@<headSha>`).

```text
detect (ci.incident)
  └─▶ confirm (plumb.confirm)
        ├─[not_reproduced]─▶ flake_recorded (ci.flake.recorded) ─▶ completed (0 code edits)
        ├─[inconclusive x2]─▶ blocked (human Exception or cancel)
        └─[reproduced]─────▶ remediate (ci.remediation)
                               ├─[fix_failed <= 2]────▶ remediate
                               ├─[attempt > 2 / revert_required]─▶ revert (ci.remediation.revert) ─┐
                               └─[pass]────────────────────────────────────────────────────────────┼─▶ verify_pr (ci.pr.checks + ci.pr.merged)
                                                                                                         ├─[pr_checks_failed <= 2]─▶ remediate
                                                                                                         ├─[revert_required]───────▶ revert
                                                                                                         ├─[attempt > 2]───────────▶ blocked (human escalation)
                                                                                                         └─[pass]─▶ verify_main_green (ci.main.green) ─▶ completed
```

### Gates and Evidence Contract

| Step | Gate | Required Claim(s) (`subjectType: "ci-incident"`) | Route-Back / Escalation Policy |
| --- | --- | --- | --- |
| `detect` | `detect-gate` | `ci.incident` (`headSha`, `lastGreenSha`, failed jobs, suspect commits) | `max_attempts: 2`, `on_exceeded: "block"` |
| `confirm` | `confirm-gate` | `plumb.confirm` (`reproduced` vs `not-reproduced` vs `inconclusive`) | `not_reproduced -> flake_recorded`; `inconclusive -> confirm` (`max_attempts: 2`, `on_exceeded: "block"` for human `Exception`) |
| `flake_recorded` | `flake-recorded-gate` | `ci.flake.recorded` (flake/rerun closure, no code edits) | Terminal (`next: null`) |
| `remediate` | `remediate-gate` | `ci.remediation` (fix-forward or revert PR opened) | `fix_failed -> remediate` (`max_attempts: 2`, `on_exceeded: "revert"`); `revert_required -> revert` |
| `revert` | `revert-gate` | `ci.remediation.revert` (clean `git revert` PR, no force-push) | `revert_conflict -> revert` (`max_attempts: 2`, `on_exceeded: "block"`) |
| `verify_pr` | `verify-pr-gate` | `ci.pr.checks` + `ci.pr.merged` (checks green + merge SHA receipt) | `fix_failed` / `pr_checks_failed -> remediate` (`max_attempts: 2`, `on_exceeded: "block"`); `revert_required -> revert` |
| `verify_main_green` | `verify-main-green-gate` | `ci.main.green` (post-merge `main` push CI green for merge SHA) | `main_still_red -> revert` (`max_attempts: 1`, `on_exceeded: "block"`); Terminal (`next: null`) |

## Skills

- `triage-main-failure` (`skills/triage-main-failure/SKILL.md`): builds the `ci-incident/v1` packet, bisects `lastGreenSha..headSha`, and enforces `plumb confirm` flake filtering before any code edit.
- `remediate-trunk` (`skills/remediate-trunk/SKILL.md`): chooses small deterministic fix-forward vs immediate clean `git revert` PR, enforces no force-push and bounded retries, and watches through post-merge `main` green.

## Trigger Guards

Because CI failure escalations spawn unattended agent runs, `kit.json` declares complete perimeter guards under `agent_spawn_triggers` (`context/contracts/trigger-guards.md`):

- `dedup_key`: `repo+branch+head-sha+failure-signature`
- `cooldown_seconds`: `900`
- `daily_cap`: `20`
- `max_concurrent`: `1`

Hosts and CI workflows that wire this kit to a `workflow_run` failure event should enforce these four guards so a flapping job cannot amplify into unbounded runs.

## Usage 1: Headless in GitHub Actions

No local daemon or Station server is required. A GitHub Actions job can validate the kit, start a Flow Run on `workflow_run` failure, attach Surface trust bundles, and evaluate gates directly through the `@kontourai/flow` CLI:

```yaml
name: CI Guardian (Headless)

on:
  workflow_run:
    workflows: ["CI"]
    branches: ["main"]
    types: ["completed"]

concurrency:
  group: ci-guardian-main-${{ github.repository }}
  cancel-in-progress: false

jobs:
  ci-guardian:
    if: ${{ github.event.workflow_run.conclusion == 'failure' }}
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
        with:
          fetch-depth: 0

      - name: Start and evaluate detect gate
        env:
          HEAD_SHA: ${{ github.event.workflow_run.head_sha }}
          RUN_ID: ci-incident-${{ github.event.workflow_run.run_id }}
        run: |
          npx --no @kontourai/flow validate-definition kits/ci-guardian/flows/ci-guardian.flow.json --json
          npx --no @kontourai/flow init
          npx --no @kontourai/flow start kits/ci-guardian/flows/ci-guardian.flow.json \
            --run-id "$RUN_ID" \
            --subject "ci-incident/v1:${GITHUB_REPOSITORY}@${HEAD_SHA}"
          # Produce detect.trust.json with a verified ci.incident claim, then:
          npx --no @kontourai/flow attach-evidence "$RUN_ID" \
            --gate detect-gate --file detect.trust.json --kind trust.bundle
          npx --no @kontourai/flow evaluate "$RUN_ID" --exit-code

      - name: Upload portable Flow Run state for downstream worker or resume
        if: always()
        uses: actions/upload-artifact@v4
        with:
          name: ci-guardian-run-${{ github.event.workflow_run.run_id }}
          path: .kontourai/flow/runs/
```

Each subsequent stage (`confirm`, `remediate` / `revert`, `verify_pr`, `verify_main_green`) runs in the same job or in a resumed job by attaching the next Surface trust bundle and running `flow evaluate "$RUN_ID" --exit-code`.

## Usage 2: Pluggable Local-Worker Claim Handoff

Because all durable run state lives in `.kontourai/flow/runs/<run-id>/` (definition snapshot, `state.json`, `evidence/manifest.json`, and attached trust bundles), CI and local workers communicate through the portable run bundle rather than a single local server:

1. **Trigger side (GitHub Actions / CI webhook):** starts the Flow Run, completes `detect` (and optionally `confirm`), and publishes `.kontourai/flow/runs/<run-id>/` to an artifact store, git branch, or shared queue item with a claim lease.
2. **Worker side (any interactive or headless host — Station, Codex, Claude Code, or a developer laptop):**
   - Claims the incident (enforcing `max_concurrent: 1` and `dedup_key`).
   - Restores `.kontourai/flow/runs/<run-id>/` into a clean worktree.
   - Inspects the exact persisted cursor without chat memory:
     ```bash
     npx --no @kontourai/flow status "$RUN_ID" --format summary
     ```
   - Executes the skill for `state.current_step` (`triage-main-failure` for `detect`/`confirm`, `remediate-trunk` for `remediate`/`revert`/`verify_pr`/`verify_main_green`).
   - Attaches Surface trust bundles and runs `flow evaluate "$RUN_ID" --exit-code`.
   - If blocked on an inconclusive `confirm` or conflicted `revert`, hands off to a human who can inspect the bundle and either record an explicit `flow exception` or cancel the run.
3. **Completion:** once `verify-main-green-gate` passes (or `flake-recorded-gate` closes a non-reproduced flake), the run reaches `status: "completed"` and the final `.kontourai/flow/runs/<run-id>/` bundle serves as the auditable incident record.
