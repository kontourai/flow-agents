#!/usr/bin/env bash
set -uo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
RESULTS_DIR="${FLOW_AGENTS_CI_RESULTS_DIR:-$ROOT_DIR/evals/results/ci-baseline}"
LOG_DIR="$RESULTS_DIR/logs"
STATUS_FILE="$RESULTS_DIR/status.tsv"
SUMMARY_FILE="$RESULTS_DIR/summary.md"

mkdir -p "$LOG_DIR"

CHECKS=(
  "Content boundary|npm run check:content-boundary --"
  "Layer boundary|npm run check:layer-boundary --"
  "Hachure boundary|npm run check:hachure-boundary --"
  "Shipped runtime dependencies|npm run build --silent && node scripts/check-shipped-dependencies.mjs && node --test src/cli/shipped-dependencies.test.mjs"
  "Decision registry|npm run check:decisions --"
  "Source tree validation|npm run validate:source --"
  "Context map drift|npm run context-map -- --check"
  "Capability matrix drift|npm run capability-matrix -- --check"
  "Host conformance drift|npm run host-conformance:check --"
  "Static eval suite|node scripts/ci/readiness-source.mjs && npx --no @kontourai/veritas readiness --changed-from origin/main --changed-to HEAD"
  "Codex PR review action|node --test evals/ci/codex-pr-review-action.test.mjs"
  "Installed kit execution unit tests|node --test --import ./src/cli/unit-test-state.mjs src/cli/kit-execution.test.mjs src/cli/installed-kit-run-binding.test.mjs"
  "Host adapter unit tests|node --test --import ./src/cli/unit-test-state.mjs integrations/codex-host/test/host-adapters.test.mjs integrations/codex-host/test/provider-budget.test.mjs"
  "Public API unit tests|node --test --import ./src/cli/unit-test-state.mjs src/cli/public-api.test.mjs src/cli/light-host-subpaths.test.mjs src/cli/work-item-observation.test.mjs src/cli/change-observation.test.mjs src/cli/tracker-adapters.test.mjs"
  "Delegation rounds public contract|node --test --import ./src/cli/unit-test-state.mjs src/cli/delegation-group-rounds.test.mjs src/cli/delegation-flow-runtime.test.mjs"
  "Workspace Kit verification|node --test --import ./src/cli/unit-test-state.mjs src/cli/workspace-kit.test.mjs src/cli/workspace-artifact.test.mjs src/cli/kit-help.test.mjs src/cli/kit-install-drift.test.mjs src/cli/kit-registry-portability.test.mjs"
  "Codex governance hook unit tests|node --test --import ./src/cli/unit-test-state.mjs src/cli/codex-governance-hook.test.mjs"
  "Ablation arm parity unit tests|node --test --import ./src/cli/unit-test-state.mjs src/cli/ablation-arm-parity.test.mjs"
  "Sealed execution authority unit tests|node --test --import ./src/cli/unit-test-state.mjs src/cli/sealed-execution-authority.test.mjs"
  "Liveness fleet unit tests|node --test --import ./src/cli/unit-test-state.mjs src/cli/liveness-fleet.test.mjs"
  "Telemetry local pin unit tests|node --test --import ./src/cli/unit-test-state.mjs src/cli/telemetry-local-pin.test.mjs"
  "Telemetry run binding unit tests|node --test --import ./src/cli/unit-test-state.mjs src/cli/telemetry-run-binding.test.mjs"
  "Transition log unit tests|node --test --import ./src/cli/unit-test-state.mjs src/cli/transition-log.test.mjs"
  "Gate scorecard unit tests|node --test --import ./src/cli/unit-test-state.mjs src/cli/gate-scorecard.test.mjs"
  "Run pulse unit tests|node --test --import ./src/cli/unit-test-state.mjs src/cli/run-pulse.test.mjs"
  "Knowledge integration suites|node --test kits/knowledge/ingest/ingest.test.js kits/knowledge/providers/surface-adapter/surface-adapter.test.js kits/knowledge/adapters/default-store/cache-version.test.js kits/knowledge/adapters/shared/conditional-get.test.js kits/knowledge/providers/work-item/conditional.test.js kits/knowledge/adapters/shared/ingest-graph.test.js"
  "Workflow artifact integration|bash evals/integration/test_workflow_artifacts.sh"
  "Transcript usage dedupe integration|bash evals/integration/test_transcript_usage_dedupe.sh"
  "Workflow artifact cleanup audit integration|bash evals/integration/test_workflow_artifact_cleanup_audit.sh"
  "Evidence command serialization integration|bash evals/integration/test_evidence_command_serialization.sh"
  "Fixture retirement audit integration|bash evals/integration/test_fixture_retirement_audit.sh"
  "Kit gate policies integration|bash evals/integration/test_kit_gate_policies.sh"
  "Reviewed grounding reference integration|bash evals/integration/test_reviewed_grounding_workflow.sh"
  "Promptfoo offline compatibility|node --test evals/integration/promptfoo-offline.test.mjs"
  "Publish-change helper integration|bash evals/integration/test_publish_change_helper.sh"
  "Publish-change operation integration|bash evals/integration/test_publish_change_operation.sh"
  "Workflow sidecar writer integration|bash evals/integration/test_workflow_sidecar_writer.sh"
  "Builder #1164 head-desync regression integration|bash evals/integration/test_wedge_1164_head_desync.sh"
  "Sidecar field preservation integration|bash evals/integration/test_sidecar_field_preservation.sh"
  "Record-check integration|bash evals/integration/test_record_check.sh"
  "Narrative source contract integration|bash evals/integration/test_narrative_source_contract.sh"
  "Narrative runtime projection integration|bash evals/integration/test_narrative_runtime_projection.sh"
  "Narrative grounded envelope integration|bash evals/integration/test_narrative_grounded_envelope.sh"
  "Narrative redaction fail-closed integration|bash evals/integration/test_narrative_redaction_failclosed.sh"
  "Narrative trust isolation integration|bash evals/integration/test_narrative_trust_isolation.sh"
  "Narrative grounding validator integration|bash evals/integration/test_narrative_grounding_validator.sh"
  "Narrative prose renderer integration|bash evals/integration/test_narrative_prose_renderer.sh"
  "Narrative grounded evals integration|bash evals/integration/test_narrative_evals.sh"
  "Narrative intent annotation integration|bash evals/integration/test_narrative_intent_annotation.sh"
  "Actor identity resolver integration|bash evals/integration/test_actor_identity.sh"
  "CI-runtime actor identity integration|bash evals/integration/test_ci_actor_identity.sh"
  "Assignment provider local-file integration|bash evals/integration/test_assignment_provider_local_file.sh"
  "Assignment provider github integration|bash evals/integration/test_assignment_provider_github.sh"
  "Stop hook release-with-handoff integration|bash evals/integration/test_stop_hook_release.sh"
  "Pull work assignment join integration|bash evals/integration/test_pull_work_assignment_join.sh"
  "Ensure-session ownership guard integration|bash evals/integration/test_ensure_session_ownership_guard.sh"
  "Verify-hold gate integration|bash evals/integration/test_verify_hold.sh"
  "Takeover protocol integration|bash evals/integration/test_takeover_protocol.sh"
  "Current.json per-actor integration|bash evals/integration/test_current_json_per_actor.sh"
  "Liveness console relay integration|bash evals/integration/test_liveness_console_relay.sh"
  "Console tenant isolation integration|bash evals/integration/test_console_tenant_isolation.sh"
  "Goal Fit hook integration|bash evals/integration/test_goal_fit_hook.sh"
  "Goal Fit committed config integration|bash evals/integration/test_goal_fit_config.sh"
  "Effective Flow Agents config unit|node --test --import ./src/cli/unit-test-state.mjs src/cli/effective-flow-agents-config.test.mjs"
  "Goal Fit escape hatch integration|bash evals/integration/test_goal_fit_escape_hatch.sh"
  "Plain stop messaging integration|bash evals/integration/test_plain_stop_messaging.sh"
  "Stop gate actor-scoped completion integration|bash evals/integration/test_stop_gate_actor_scoped_completion.sh"
  "Stop gate summary record integration|bash evals/integration/test_stop_gate_summary_record.sh"
  "Goal Fit narrative exclusion integration|env -u FLOW_AGENTS_GOAL_FIT_MODE bash evals/integration/test_goal_fit_narrative_exclusion.sh"
  "Hook category behavior integration|bash evals/integration/test_hook_category_behaviors.sh"
  "Workflow steering hook integration|bash evals/integration/test_workflow_steering_hook.sh && node --test evals/fixtures/context-contributors/contributors.test.cjs"
  "Hook influence contract integration|bash evals/integration/test_hook_influence_cases.sh"
  "Flow Kit repository integration|bash evals/integration/test_flow_kit_repository.sh"
  "Kit provisioning integration|bash evals/integration/test_kit_provisioning.sh"
  "Runtime adapter activation integration|bash evals/integration/test_runtime_adapter_activation.sh"
  "Runtime hook parity integration|node --test evals/integration/runtime-hook-parity.test.mjs"
  "Bundle install integration|bash evals/integration/test_bundle_install.sh"
  "Published Codex install integration|bash evals/integration/test_published_codex_install.sh"
  "Public workflow CLI integration|node --test evals/integration/public-workflow-cli.test.mjs"
  "Bundle lifecycle integration|bash evals/integration/test_bundle_lifecycle.sh"
  "Init uninstall integration|bash evals/integration/test_init_uninstall.sh"
  "Kit activation integration|bash evals/integration/test_kit_activation.sh"
  "Activate npx context integration|bash evals/integration/test_activate_npx_context.sh"
  "Kit conformance levels integration|bash evals/integration/test_kit_conformance_levels.sh"
  "Local Flow Kit install integration|bash evals/integration/test_local_flow_kit_install.sh"
  "Flow Kit install-git integration|bash evals/integration/test_flow_kit_install_git.sh"
  "Console learning projection integration|bash evals/integration/test_console_learning_projection.sh"
  "Console process projection integration|bash evals/integration/test_console_process_projection.sh"
  "Console declared projection integration|bash evals/integration/test_console_declared_projection.sh"
  "Context map integration|bash evals/integration/test_context_map.sh"
  "Effective backlog settings integration|bash evals/integration/test_effective_backlog_settings.sh"
  "Flow agents statusline integration|bash evals/integration/test_flow_agents_statusline.sh"
  "Telemetry contract integration|bash evals/integration/test_telemetry.sh"
  "Liveness heartbeat integration|bash evals/integration/test_liveness_heartbeat.sh"
  "Pull work liveness preflight integration|bash evals/integration/test_pull_work_liveness_preflight.sh"
  "Liveness verdict integration|bash evals/integration/test_liveness_verdict.sh"
  "Liveness conflict injection integration|bash evals/integration/test_liveness_conflict_injection.sh"
  "Telemetry doctor integration|bash evals/integration/test_telemetry_doctor.sh"
  "Usage and cost integration|bash evals/integration/test_usage_cost.sh"
  "Telemetry usage pipeline integration|bash evals/integration/test_telemetry_usage_pipeline.sh"
  "Telemetry tool usage integration|bash evals/integration/test_telemetry_tool_usage.sh"
  "Telemetry tool outcome integration|bash evals/integration/test_telemetry_tool_outcome.sh"
  "Telemetry delegation integration|bash evals/integration/test_telemetry_delegation.sh"
  "Telemetry action-class integration|bash evals/integration/test_telemetry_action_class.sh"
  "Telemetry sanitize usage integration|bash evals/integration/test_telemetry_sanitize_usage.sh"
  "Telemetry task slug integration|bash evals/integration/test_telemetry_task_slug.sh"
  "Installed runtime correlation integration|bash evals/integration/test_installed_runtime_correlation.sh"
  "Economics record integration|bash evals/integration/test_economics_record.sh"
  "Economics run binding integration|bash evals/integration/test_economics_run_binding.sh"
  "Console board sync integration|evals/integration/test_console_board_sync.sh"
  "Console outbox integration|bash evals/integration/test_console_outbox.sh"
  "Console receipt relay integration|bash evals/integration/test_console_receipt_relay.sh"
  "Capability declarations integration|bash evals/integration/test_capability_declarations.sh"
  "Install identity stamp integration|bash evals/integration/test_install_identity_stamp.sh"
  "Learning review proposals integration|node --test evals/integration/learning-review-proposals-cost.test.mjs"
  "Utterance check integration|bash evals/integration/test_utterance_check.sh"
  "Pull work provider integration|bash evals/integration/test_pull_work_provider.sh"
  "Builder step producers integration|bash evals/integration/test_builder_step_producers.sh"
  "Builder canonical Flow run integration|bash evals/integration/test_builder_entry_enforcement.sh"
  "Builder execute plan-gap integration|bash evals/integration/test_builder_execute_plan_gap.sh"
  "Builder flow completion integration|bash evals/integration/test_builder_flow_completion.sh"
  "Golden builder.build end-to-end integration|bash evals/integration/test_golden_run_e2e.sh"
  "Effectiveness loop demo integration|bash evals/integration/test_effectiveness_loop_demo.sh"
  "Codex hook resolution integration|bash evals/integration/test_codex_hook_resolution.sh"
  "Critique supersession roundtrip integration|bash evals/integration/test_critique_supersession_roundtrip.sh"
  "Builder #830 squash-critique regression integration|bash evals/integration/test_wedge_830_squash_critique.sh"
  "Lifecycle authority container integration|bash evals/integration/test_lifecycle_authority_container.sh"
  "Dual emit flow step integration|bash evals/integration/test_dual_emit_flow_step.sh"
  "Evidence capture hook integration|bash evals/integration/test_evidence_capture_hook.sh"
  "Hook certification matrix integration|bash evals/integration/test_hook_certification_matrix.sh"
  "Gate certification matrix integration|bash evals/integration/test_gate_certification_matrix.sh"
  "Artifact residue ignored integration|bash evals/integration/test_artifact_residue_ignored.sh"
  "CLI diagnostic quality integration|bash evals/integration/test_cli_diagnostic_quality.sh"
  "Measurement trend sink integration|bash evals/integration/test_measurement_trend.sh"
  "FlowDefinition session history preservation integration|bash evals/integration/test_flowdef_session_history_preservation.sh"
  "Gate review inquiry records integration|bash evals/integration/test_gate_review_inquiry_records.sh"
  "Claude global durability integration|node evals/integration/test_global_install_npx_durability.mjs"
  "Install merge integration|bash evals/integration/test_install_merge.sh"
  "Kit identity trust integration|bash evals/integration/test_kit_identity_trust.sh"
  "Liveness worktree root integration|node --test evals/integration/liveness-worktree-root.test.mjs"
  "Migrate local artifacts integration|bash evals/integration/test_migrate_local_artifacts.sh"
  "Model routing escalation integration|bash evals/integration/test_model_routing_escalation.sh"
  "Promote gate integration|bash evals/integration/test_promote_gate.sh"
  "Pull work board integration|bash evals/integration/test_pull_work_board.sh"
  "Routing efficiency integration|bash evals/integration/test_routing_efficiency.sh"
  "Terminal before merge integration|bash evals/integration/test_terminal_before_merge.sh"
  "Session resume roundtrip integration|bash evals/integration/test_session_resume_roundtrip.sh"
  "Skill drift check integration|bash evals/integration/test_skill_drift_check.sh"
  "Validate artifacts portability integration|bash evals/integration/test_validate_artifacts_portability.sh"
  "Workspace settings integration|bash evals/integration/test_workspace_settings.sh"
  "Anti-gaming and trust suite|bash evals/ci/antigaming-suite.sh"
  "Usage feedback import integration|bash evals/integration/test_usage_feedback_import.sh"
  "Usage feedback outcomes integration|bash evals/integration/test_usage_feedback_outcomes.sh"
  "Usage feedback report integration|bash evals/integration/test_usage_feedback_report.sh"
  "Usage feedback dashboard integration|bash evals/integration/test_usage_feedback_dashboard.sh"
  "Usage feedback global integration|bash evals/integration/test_usage_feedback_global.sh"
)

LANE_SOURCE_AND_STATIC=(
  "Telemetry local pin unit tests"
  "Telemetry run binding unit tests"
  "Content boundary"
  "Layer boundary"
  "Hachure boundary"
  "Shipped runtime dependencies"
  "Decision registry"
  "Source tree validation"
  "Context map drift"
  "Capability matrix drift"
  "Host conformance drift"
  "Static eval suite"
  "Codex PR review action"
  "Installed kit execution unit tests"
  "Host adapter unit tests"
  "Public API unit tests"
  "Delegation rounds public contract"
  "Workspace Kit verification"
  "Ablation arm parity unit tests"
  "Sealed execution authority unit tests"
  "Liveness fleet unit tests"
  "Transition log unit tests"
  "Gate scorecard unit tests"
  "Run pulse unit tests"
  "Knowledge integration suites"
)

LANE_WORKFLOW_CONTRACTS=(
  "Workflow artifact integration"
  "Workflow artifact cleanup audit integration"
  "Evidence command serialization integration"
  "Fixture retirement audit integration"
  "Kit gate policies integration"
  "Reviewed grounding reference integration"
  "Promptfoo offline compatibility"
  "Narrative source contract integration"
  "Narrative runtime projection integration"
  "Narrative grounded envelope integration"
  "Narrative redaction fail-closed integration"
  "Narrative trust isolation integration"
  "Narrative grounding validator integration"
  "Narrative prose renderer integration"
  "Narrative grounded evals integration"
  "Narrative intent annotation integration"
  "Publish-change helper integration"
  "Publish-change operation integration"
  "Workflow sidecar writer integration"
  "Sidecar field preservation integration"
  "Record-check integration"
  "Actor identity resolver integration"
  "CI-runtime actor identity integration"
  "Assignment provider local-file integration"
  "Assignment provider github integration"
  "Stop hook release-with-handoff integration"
  "Pull work assignment join integration"
  "Ensure-session ownership guard integration"
  "Verify-hold gate integration"
  "Takeover protocol integration"
  "Current.json per-actor integration"
  "Liveness console relay integration"
  "Console tenant isolation integration"
  "Telemetry tool outcome integration"
  "Telemetry delegation integration"
  "Telemetry action-class integration"
)

LANE_RUNTIME_AND_KIT=(
  "Codex governance hook unit tests"
  "Goal Fit hook integration"
  "Goal Fit committed config integration"
  "Effective Flow Agents config unit"
  "Goal Fit escape hatch integration"
  "Plain stop messaging integration"
  "Stop gate actor-scoped completion integration"
  "Stop gate summary record integration"
  "Goal Fit narrative exclusion integration"
  "Hook category behavior integration"
  "Workflow steering hook integration"
  "Hook influence contract integration"
  "Flow Kit repository integration"
  "Kit provisioning integration"
  "Runtime adapter activation integration"
  "Runtime hook parity integration"
  "Bundle install integration"
  "Published Codex install integration"
  "Public workflow CLI integration"
  "Bundle lifecycle integration"
  "Builder #1164 head-desync regression integration"
  "Init uninstall integration"
  "Kit activation integration"
  "Activate npx context integration"
  "Kit conformance levels integration"
  "Local Flow Kit install integration"
  "Flow Kit install-git integration"
  "Console learning projection integration"
  "Console process projection integration"
  "Console declared projection integration"
  "Context map integration"
  "Effective backlog settings integration"
  "Flow agents statusline integration"
  "Telemetry contract integration"
  "Liveness heartbeat integration"
  "Pull work liveness preflight integration"
  "Liveness verdict integration"
  "Liveness conflict injection integration"
  "Telemetry doctor integration"
  "Usage and cost integration"
  "Telemetry usage pipeline integration"
  "Telemetry tool usage integration"
  "Telemetry sanitize usage integration"
  "Telemetry task slug integration"
  "Installed runtime correlation integration"
  "Economics record integration"
  "Economics run binding integration"
  "Console board sync integration"
  "Console outbox integration"
  "Console receipt relay integration"
  "Capability declarations integration"
  "Install identity stamp integration"
  "Learning review proposals integration"
  "Utterance check integration"
  "Pull work provider integration"
  "Anti-gaming and trust suite"
)

LANE_INTEGRATION_COVERAGE=(
  "Transcript usage dedupe integration"
  "Builder step producers integration"
  "Builder canonical Flow run integration"
  "Builder execute plan-gap integration"
  "Builder flow completion integration"
  "Golden builder.build end-to-end integration"
  "Effectiveness loop demo integration"
  "Codex hook resolution integration"
  "Critique supersession roundtrip integration"
  "Builder #830 squash-critique regression integration"
  "Lifecycle authority container integration"
  "Dual emit flow step integration"
  "Evidence capture hook integration"
  "Hook certification matrix integration"
  "Gate certification matrix integration"
  "Artifact residue ignored integration"
  "CLI diagnostic quality integration"
  "Measurement trend sink integration"
  "FlowDefinition session history preservation integration"
  "Gate review inquiry records integration"
  "Claude global durability integration"
  "Install merge integration"
  "Kit identity trust integration"
  "Liveness worktree root integration"
  "Migrate local artifacts integration"
  "Model routing escalation integration"
  "Promote gate integration"
  "Pull work board integration"
  "Routing efficiency integration"
  "Terminal before merge integration"
  "Session resume roundtrip integration"
  "Skill drift check integration"
  "Validate artifacts portability integration"
  "Workspace settings integration"
)

LANE_USAGE_FEEDBACK=(
  "Usage feedback import integration"
  "Usage feedback outcomes integration"
  "Usage feedback report integration"
  "Usage feedback dashboard integration"
  "Usage feedback global integration"
)

slugify() {
  printf '%s' "$1" | tr '[:upper:]' '[:lower:]' | sed -E 's/[^a-z0-9]+/-/g; s/^-//; s/-$//'
}

# WS8 (ADR 0020): the reconcile manifest is THIS registry, not a new file. Every entry
# EMITTED below is a member of a REQUIRED LANE_* array (source-and-static, workflow-contracts,
# runtime-and-kit, integration-coverage), each of which gates a merge — so a manifest command
# is, by construction, a required-lane command. The advisory LANE_USAGE_FEEDBACK lane
# (continue-on-error, non-blocking) is EXCLUDED from the emit so a test_output claim can
# never reconcile against a non-gating command. scripts/ci/trust-reconcile.js consumes this
# emit to resolve the manifest.
_json_str() {
  local s="$1"
  s="${s//\\/\\\\}"
  s="${s//\"/\\\"}"
  printf '"%s"' "$s"
}

_lanes_for_label() {
  # WS8 (ADR 0020, iteration 2): LANE_USAGE_FEEDBACK is deliberately NOT considered here.
  # The reconcile manifest must contain only commands that gate a merge in a required lane.
  # The usage-feedback lane is advisory (its steps run continue-on-error and its failures do
  # not block), so a usage-feedback check is NOT a required-lane command and must not be a
  # manifest entry a test_output claim can reconcile against. Entries whose ONLY lane is
  # usage-feedback therefore resolve to empty lanes and are skipped by emit_manifest_json.
  local label="$1" out="" x
  for x in "${LANE_SOURCE_AND_STATIC[@]}"; do [[ "$x" == "$label" ]] && { out="${out}\"source-and-static\","; break; }; done
  for x in "${LANE_WORKFLOW_CONTRACTS[@]}"; do [[ "$x" == "$label" ]] && { out="${out}\"workflow-contracts\","; break; }; done
  for x in "${LANE_RUNTIME_AND_KIT[@]}"; do [[ "$x" == "$label" ]] && { out="${out}\"runtime-and-kit\","; break; }; done
  for x in "${LANE_INTEGRATION_COVERAGE[@]}"; do [[ "$x" == "$label" ]] && { out="${out}\"integration-coverage\","; break; }; done
  printf '%s' "${out%,}"
}

emit_manifest_json() {
  # Machine-readable manifest: every lane-covered check as {id, command, lanes[]}.
  # Only checks present in at least one LANE_* array are emitted (anti-gaming: a manifest
  # command must run in a required lane by construction).
  local entry label command id lanes first=1
  printf '['
  for entry in "${CHECKS[@]}"; do
    label="${entry%%|*}"
    command="${entry#*|}"
    id="$(slugify "$label")"
    lanes="$(_lanes_for_label "$label")"
    [[ -z "$lanes" ]] && continue
    if [[ $first -eq 1 ]]; then first=0; else printf ','; fi
    printf '{"id":%s,"command":%s,"lanes":[%s]}' "$(_json_str "$id")" "$(_json_str "$command")" "$lanes"
  done
  printf ']\n'
}

active_lane() {
  printf '%s' "${FLOW_AGENTS_CI_LANE:-all}"
}

lane_labels() {
  case "$(active_lane)" in
    all)
      local entry
      for entry in "${CHECKS[@]}"; do
        printf '%s\n' "${entry%%|*}"
      done
      ;;
    source-and-static)
      printf '%s\n' "${LANE_SOURCE_AND_STATIC[@]}"
      ;;
    workflow-contracts)
      printf '%s\n' "${LANE_WORKFLOW_CONTRACTS[@]}"
      ;;
    runtime-and-kit)
      printf '%s\n' "${LANE_RUNTIME_AND_KIT[@]}"
      ;;
    integration-coverage)
      printf '%s\n' "${LANE_INTEGRATION_COVERAGE[@]}"
      ;;
    usage-feedback)
      printf '%s\n' "${LANE_USAGE_FEEDBACK[@]}"
      ;;
    *)
      echo "Unknown CI baseline lane: $(active_lane)" >&2
      return 1
      ;;
  esac
}

active_checks() {
  local label labels row
  labels="$(lane_labels)" || return 1
  while IFS= read -r label; do
    [[ -n "$label" ]] || continue
    row="$(find_check "$label")" || return 1
    printf '%s\n' "$row"
  done <<<"$labels"
}

validate_active_lane() {
  lane_labels >/dev/null
}

init_results() {
  mkdir -p "$LOG_DIR"
  : >"$STATUS_FILE"
}

find_check() {
  local requested="$1"
  local entry label command id
  for entry in "${CHECKS[@]}"; do
    label="${entry%%|*}"
    command="${entry#*|}"
    id="$(slugify "$label")"
    if [[ "$requested" == "$id" || "$requested" == "$label" ]]; then
      printf '%s\t%s\t%s\n' "$id" "$label" "$command"
      return 0
    fi
  done
  return 1
}

find_active_check() {
  # Look up the check by id-or-label without streaming active_checks through a
  # process substitution.  Streaming and returning early from the consumer loop
  # causes a SIGPIPE on the producer printf when pipefail is set, printing a
  # spurious "write error: Broken pipe" on Linux even though every check passed.
  # Instead: resolve via the pure-bash find_check, then confirm the label is
  # present in the active lane.
  local requested="$1"
  local row id label line
  row="$(find_check "$requested")" || return 1
  IFS=$'\t' read -r id label _ <<<"$row"
  while IFS= read -r line; do
    [[ "$line" == "$label" ]] && { printf '%s\n' "$row"; return 0; }
  done <<<"$(lane_labels)"
  return 1
}

run_check() {
  local label="$1"
  local command="$2"
  local id
  id="$(slugify "$label")"
  local log="$LOG_DIR/$id.log"

  echo "==> $label"
  echo "+ $command" >"$log"
  # #1094 item C: default every eval to a console-free telemetry conf. Stubbing
  # HOME is NOT isolation in this repo — config.sh resolves the per-workspace
  # .kontourai/telemetry-console.conf first, and ours carries a real production
  # endpoint and token, so a forgetful test can post real records from a test
  # run. Defaulted rather than forced: a test that needs a console sets its own
  # TELEMETRY_CONFIG_FILE and still wins.
  local telemetry_conf="${TELEMETRY_CONFIG_FILE:-$ROOT_DIR/evals/fixtures/no-console.telemetry.conf}"
  if (cd "$ROOT_DIR" && TELEMETRY_CONFIG_FILE="$telemetry_conf" bash -lc "$command") >>"$log" 2>&1; then
    echo -e "$id\t$label\tpass\t$command\t$log" >>"$STATUS_FILE"
    echo "PASS $label"
  else
    echo -e "$id\t$label\tfail\t$command\t$log" >>"$STATUS_FILE"
    echo "FAIL $label (see $log)"
    return 1
  fi
  echo ""
}

record_skip() {
  local label="$1"
  local reason="$2"
  local id
  id="$(slugify "$label")"
  if [[ -f "$STATUS_FILE" ]] && grep -q "^$id"$'\t' "$STATUS_FILE"; then
    return
  fi
  echo -e "$id\t$label\tskip\t$reason\t" >>"$STATUS_FILE"
}

ensure_expected_results() {
  local row label id count

  touch "$STATUS_FILE"
  while IFS=$'\t' read -r _check_id label _check_command; do
    id="$(slugify "$label")"
    count="$(awk -F'\t' -v expected="$id" '$1 == expected { count += 1 } END { print count + 0 }' "$STATUS_FILE")"
    if [[ "$count" -eq 0 ]]; then
      echo -e "$id\t$label\tfail\tmissing CI result row\t" >>"$STATUS_FILE"
    elif [[ "$count" -gt 1 ]]; then
      echo -e "$id-duplicate\t$label duplicate result\tfail\tduplicate CI result rows for $id\t" >>"$STATUS_FILE"
    fi
  done < <(active_checks)
}

finalize_results() {
  local pass=0
  local fail=0
  local skip=0
  local id label status command log marker rel_log

  validate_active_lane || exit 2
  ensure_expected_results
  record_skip "Live GitHub mutation checks" "Skipped by default; publish-change/live provider mutation checks require an explicit maintainer-run lane."
  record_skip "LLM acceptance evals" "Skipped by default; invoke acceptance or LLM eval lanes separately with explicit opt-in flags."
  record_skip "External governance provider evidence" "Skipped unless an external governance provider is configured; evidence-gate must record NOT_VERIFIED when required evidence is unavailable."

  while IFS=$'\t' read -r id label status command log; do
    case "$status" in
      pass) pass=$((pass + 1)) ;;
      fail) fail=$((fail + 1)) ;;
      skip) skip=$((skip + 1)) ;;
      *) fail=$((fail + 1)) ;;
    esac
  done <"$STATUS_FILE"

  {
  echo "# Flow Agents CI Evidence Summary"
  echo ""
  echo "| Status | Check | Command or rationale | Log |"
  echo "| --- | --- | --- | --- |"
  while IFS=$'\t' read -r id label status command log; do
    case "$status" in
      pass) marker="PASS" ;;
      fail) marker="FAIL" ;;
      skip) marker="SKIP" ;;
      *) marker="$status" ;;
    esac
    if [[ -n "$log" ]]; then
      rel_log="${log#$ROOT_DIR/}"
      echo "| $marker | $label | \`$command\` | \`$rel_log\` |"
    else
      echo "| $marker | $label | $command | |"
    fi
  done <"$STATUS_FILE"
  echo ""
  echo "Totals: $pass passed, $fail failed, $skip skipped."
  echo ""
  echo "Skipped live/provider/LLM checks are not a clean substitute for provider evidence. Evidence-gate and release-readiness must carry them as explicit skip or NOT_VERIFIED entries according to change risk."
  } >"$SUMMARY_FILE"

  echo "Summary written to $SUMMARY_FILE"

  if [[ -n "${GITHUB_STEP_SUMMARY:-}" ]]; then
    cat "$SUMMARY_FILE" >>"$GITHUB_STEP_SUMMARY"
  fi

  if [[ "$fail" -gt 0 ]]; then
    exit 1
  fi
}

case "${1:-}" in
  --init)
    validate_active_lane || exit 2
    init_results
    ;;
  --check)
    if [[ -z "${2:-}" ]]; then
      echo "Usage: $0 --check <check-id-or-label>" >&2
      exit 2
    fi
    validate_active_lane || exit 2
    if ! check_row="$(find_active_check "$2")"; then
      echo "Unknown CI baseline check for lane $(active_lane): $2" >&2
      exit 2
    fi
    IFS=$'\t' read -r _check_id check_label check_command <<<"$check_row"
    run_check "$check_label" "$check_command"
    ;;
  --finalize)
    finalize_results
    ;;
  --manifest-json)
    emit_manifest_json
    ;;
  "")
    validate_active_lane || exit 2
    init_results
    while IFS=$'\t' read -r _check_id check_label check_command; do
      run_check "$check_label" "$check_command" || true
    done < <(active_checks)
    finalize_results
    ;;
  --lane)
    if [[ -z "${2:-}" ]]; then
      echo "Usage: $0 --lane <source-and-static|workflow-contracts|runtime-and-kit|usage-feedback>" >&2
      exit 2
    fi
    FLOW_AGENTS_CI_LANE="$2"
    validate_active_lane || exit 2
    init_results
    while IFS=$'\t' read -r _check_id check_label check_command; do
      run_check "$check_label" "$check_command" || true
    done < <(active_checks)
    finalize_results
    ;;
  *)
    echo "Usage: $0 [--init|--check <check-id-or-label>|--finalize|--lane <lane>|--manifest-json]" >&2
    exit 2
    ;;
esac
