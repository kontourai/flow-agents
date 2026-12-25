---
name: "remediate-trunk"
description: "Remediate a confirmed trunk/main CI regression for the CI Guardian flow: choose small deterministic fix-forward vs immediate clean git revert PR, enforce bounded route-backs (max_attempts: 2 escalating to revert), never force-push, and verify PR merge and post-merge main green."
---

# Remediate Trunk

## Role and Boundary

This skill owns the `remediate`, `revert`, `verify_pr`, and `verify_main_green` steps of `ci-guardian.ci-guardian`.
It operates only after `confirm-gate` has passed with a `reproduced` verdict (or an explicit human `Exception`).

## Step 1: Choose `fix-forward` vs Immediate `revert`

Select the lowest-risk path that restores a green `main` quickly:

- **Choose `fix-forward`** only when ALL of the following hold:
  - The root cause in the offending commit is localized and completely understood.
  - The fix is small, deterministic, and carries a focused regression test.
  - The failing check passes locally after the fix.
- **Choose immediate `revert`** when ANY of the following hold:
  - The offending commit is large, cross-cutting, or its design intent is ambiguous.
  - A fix would touch sensitive security/auth/schema boundaries without owner review.
  - `main` is actively blocking releases or other developers and a clean `git revert <offending-sha>` restores green immediately.
  - You want Flow to jump directly to `revert`: attach failed evidence on `remediate-gate` with `route_reason: "revert_required"`.

## Safety Invariants

- **Never force-push** (`git push --force`, `--force-with-lease` on `main`, or any history rewrite on `main`).
- **Never bypass verification** (`--no-verify`, skipping required checks, or weakening assertions to turn CI green).
- **Work in an isolated branch/worktree** (`ci-guardian/<incident-id>`), never directly on `main`.
- **Honor bounded retries (`max_attempts: 2`, `on_exceeded: "revert"` on `remediate`):**
  - If a fix-forward attempt fails local verification (`remediate-gate`, `route_reason: "fix_failed"`), attach the failed evidence so Flow counts the attempt. On the 3rd failure (`attempt > 2`), Flow deterministically escalates the cursor to `revert`. Stop attempting ad-hoc fixes and execute the `revert` step.
  - If PR checks fail (`verify-pr-gate`), route back to `remediate` via `route_reason: "pr_checks_failed"` (up to `max_attempts: 2`, blocking on exhaustion) or jump directly to `revert` via `route_reason: "revert_required"`.

## Step 2: `remediate` or `revert` — Open the PR

### Fix-Forward (`remediate`)

1. Create a fresh branch from `origin/main` in an isolated worktree.
2. Apply the minimal fix and regression test; run the confirmed failing check plus impacted suites locally.
3. Commit with a clear conventional message referencing the incident SHA/run, push the branch, and open a PR targeting `main`.
4. Attach a verified `ci.remediation` claim (`subjectType: "ci-incident"`) to `remediate-gate` and run `flow evaluate <run-id>`.

### Clean Revert (`revert`)

1. Create a fresh branch from `origin/main` in an isolated worktree.
2. Run `git revert --no-edit <offending-sha>` (or `-m 1` for a merge commit, preserving commit attribution).
3. If `git revert` encounters non-trivial merge conflicts, do **not** guess conflict resolutions — attach failed evidence with `route_reason: "revert_conflict"` so `revert-gate` blocks for human intervention after `max_attempts: 2`.
4. Run the confirmed failing check locally on the revert commit to verify it passes.
5. Push the branch, open the revert PR explaining the broken `headSha` and failed checks, attach a verified `ci.remediation.revert` claim to `revert-gate`, and run `flow evaluate <run-id>`.

## Step 3: `verify_pr` — PR Checks Green + Merge Receipt

1. Watch the remediation or revert PR checks until all required checks finish on the exact PR head SHA.
   - If checks fail on a fix-forward PR, attach failed evidence to `verify-pr-gate` (`route_reason: "pr_checks_failed"` to retry `remediate` up to 2 attempts, or `route_reason: "revert_required"` to move immediately to `revert`) and run `flow evaluate <run-id>`.
2. Once required checks are green, attach a verified `ci.pr.checks` claim to `verify-pr-gate`.
3. Merge through normal repository policy (e.g., auto-merge / merge queue; never force-push or bypass branch protection) and record the resulting `main` merge SHA as a verified `ci.pr.merged` claim on `verify-pr-gate`.
4. Run `flow evaluate <run-id>` to advance to `verify_main_green`.

## Step 4: `verify_main_green` — Post-Merge Trunk Verification

1. Do **not** declare victory at PR merge. Observe the post-merge `push` workflow run on `main` for the exact resulting merge SHA.
2. When post-merge `main` CI passes, attach a verified `ci.main.green` claim (`subjectType: "ci-incident"`) to `verify-main-green-gate` and run `flow evaluate <run-id>`. Flow transitions the run to `completed`.
3. If post-merge `main` CI is still red, attach failed evidence with `route_reason: "main_still_red"`. Flow routes to `revert` once (`max_attempts: 1`), and blocks for human escalation if `main` remains red.
