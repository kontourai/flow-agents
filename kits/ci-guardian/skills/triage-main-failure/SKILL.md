---
name: "triage-main-failure"
description: "Triage a red trunk/main CI failure for the CI Guardian flow: normalize the ci-incident/v1 packet, bisect lastGreenSha..headSha, run plumb confirm discipline, and classify deterministic regression vs flake vs inconclusive before editing code."
---

# Triage Main Failure

## Role and Boundary

This skill owns the `detect` and `confirm` steps of `ci-guardian.ci-guardian`.
Do **not** edit production source files or open pull requests during triage.
Every decision must be backed by inspectable command output attached to the Flow Run as a Surface trust bundle.

## Step 1: `detect` — Normalize the `ci-incident/v1` Packet

1. Identify the exact incident subject `ci-incident/v1:<owner>/<repo>@<headSha>` (or episode id bound to `headSha`).
2. Collect and normalize:
   - `headSha`: failing `main` commit SHA.
   - `lastGreenSha`: most recent commit SHA on `main` whose required workflow(s) passed.
   - `failedJobs`: failing workflow run URLs, job names, exit codes, and primary failure signatures.
   - `suspectCommits`: commits in `git log --oneline <lastGreenSha>..<headSha>` with touched files.
3. Attach a verified `ci.incident` claim (`subjectType: "ci-incident"`) to `detect-gate` and run `flow evaluate <run-id>`.

## Step 2: Bisect `lastGreenSha..headSha`

1. Inspect the commit range between `lastGreenSha` and `headSha`:
   ```bash
   git log --stat <lastGreenSha>..<headSha>
   ```
2. Map failing test/build paths and error signatures to the commits that touched them.
3. When multiple commits landed between `lastGreenSha` and `headSha` and attribution is not obvious from the diff, run an isolated `git bisect` in a detached worktree using the failing check as the predicate to pinpoint the first bad commit.
4. Never rewrite or mutate `main` while bisecting.

## Step 3: `confirm` — `plumb confirm` Discipline

Filter flakes **before** editing code by reproducing the failing check against `headSha` (and comparing against `lastGreenSha` when feasible).

Run `plumb confirm` (or the repository's exact failing check under bounded repeated runs) and classify into one of three verdicts:

| Verdict | Meaning | Flow Action |
| --- | --- | --- |
| `reproduced` | Failure reproduces deterministically on `headSha` (and passes on `lastGreenSha` when tested). | Attach a verified `plumb.confirm` claim (`subjectType: "ci-incident"`) to `confirm-gate` and advance to `remediate`. |
| `not-reproduced` | Failure does not reproduce across confirmation runs; transient flake or external outage. | Attach failed evidence to `confirm-gate` with `route_reason: "not_reproduced"` so Flow transitions to `flake_recorded`. Then attach a verified `ci.flake.recorded` claim (citing rerun/flake-tracker evidence) to `flake-recorded-gate` to close the incident with zero code edits. |
| `inconclusive` | Missing runner capability, credential/quota failure, or non-deterministic mixed outcome. | Attach failed evidence to `confirm-gate` with `route_reason: "inconclusive"`. After `max_attempts: 2`, Flow blocks for a human operator to either grant an explicit `Exception` (`flow exception`) or cancel the run. Never fabricate a `reproduced` verdict. |

## Rules

- Do not edit source code before `confirm-gate` passes (or a human grants an explicit `Exception`).
- Keep `headSha` and `lastGreenSha` pinned to full commit SHAs, never branch names like `main`.
- Preserve raw failure excerpts, suspect commit SHAs, and reproduction commands in the trust bundle so any resuming worker or CI job can continue from `state.current_step` without chat history.
