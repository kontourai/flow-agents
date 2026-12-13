import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { makeFixtureDir } from "./fixture-temp-dir.mjs";
import { observeGithubWorkItem, createGithubMutationRenderer, workItemStatuses } from "@kontourai/flow-agents";

const repo = { owner: "example", name: "project" };
const ref = { id: "github:example/project#123", owner: repo.owner, repo: repo.name, number: 123 };
const issue = {
  state: "open", html_url: "https://github.com/example/project/issues/123", number: 123, node_id: "ISSUE",
  title: "Keep this source", body: "Details", labels: [{ name: "status:in_progress" }],
};

function settings(surface = "labels") {
  return {
    work_item_provider: { role: "WorkItemProvider", kind: "github", repo, capabilities: ["issues", "labels", "comments"] },
    board_provider: {
      role: "BoardProvider", kind: "github", repo, capabilities: ["projects_boards", "status_fields"],
      board: { type: "github_project", number: 9 },
    },
    selection: { filters: { ready_statuses: ["ready"] }, wip_policy: { active_statuses: ["in_progress"] } },
    mutation_policy: {
      conflict_policy: "provider_wins_with_staleness_detection", supported_operations: ["status_transition", "comment", "field_update"],
      status_transition_target: surface,
    },
  };
}

function project() {
  return {
    id: "ITEM", isArchived: false,
    project: {
      number: 9, id: "PROJECT", owner: { login: "Example" },
      field: {
        id: "FIELD", name: "Status",
        options: [{ id: "1", name: "In Progress" }, { id: "2", name: "In Review" }],
      },
    },
    fieldValueByName: { field: { id: "FIELD" }, optionId: "1", name: "In Progress" },
  };
}

function boardResponse(nodes) {
  return {
    data: { node: {
      id: issue.node_id, url: issue.html_url, number: issue.number,
      projectItems: { pageInfo: { hasNextPage: false }, nodes },
    } },
  };
}

function listIssues(config, payload) {
  const root = makeFixtureDir("work-item-observation-");
  const settingsFile = join(root, "settings.json");
  const issuesFile = join(root, "issues.json");
  writeFileSync(settingsFile, JSON.stringify(config));
  writeFileSync(issuesFile, JSON.stringify(payload));
  const cli = fileURLToPath(new URL("../../build/src/cli/pull-work-provider.js", import.meta.url));
  return JSON.parse(execFileSync(process.execPath, [cli, "--settings-json", settingsFile, "--issues-json", issuesFile], { encoding: "utf8" }));
}

function render(result, base = "in_progress", to_status = "review") {
  assert.equal(result.status, "observed");
  return createGithubMutationRenderer().mutate({
    schema_version: "1.0", operation: "status_transition", work_item_ref: result.work_item_ref, base: { status: base }, payload: { to_status },
  }, { observed: result.observed, providerTarget: result.target });
}

test("pull-work reads back every status label rendered by a mutation and honors the chosen surface", async () => {
  const config = settings();
  const result = await observeGithubWorkItem({ settings: config, work_item_ref: ref }, async () => issue);
  const items = workItemStatuses.map((status) => {
    const command = render(result, "in_progress", status);
    assert.equal(command.status, "rendered");
    return { ...issue, state: "OPEN", projectItems: [{ status: { name: "Triage" } }], labels: [{ name: command.gh_commands.at(-1).at(-1) }] };
  });
  const listed = listIssues(config, items);
  assert.deepEqual(listed.items.map((item) => item.status), workItemStatuses);
  assert.equal(listed.items[2].readiness.classification, "in_progress");
  assert.equal(listed.warnings[0].code, "board_provider_bypassed");
  assert.equal(listIssues(settings("board_status_field"), [items[0]]).items[0].status, "triage");
  const chosen = { project: { number: 9, owner: { login: "Example" } }, status: { name: "In Progress" } };
  const unrelated = { project: { ...chosen.project, number: 8 }, status: { name: "Done" } };
  const projects = listIssues(settings("board_status_field"), [
    { ...issue, projectItems: [unrelated, chosen] },
    { ...issue, projectItems: [unrelated] },
    { ...issue, projectItems: [{ status: chosen.status }, { status: unrelated.status }] },
  ]);
  assert.deepEqual(projects.items.map((item) => item.status), ["in_progress", "ambiguous", "ambiguous"]);
  delete config.mutation_policy;
  assert.equal(listIssues(config, [issue]).items[0].status, "in_progress");
});

test("a non-ready issue is freshly observed by exact id, re-observation catches drift before render", async () => {
  const input = { settings: settings(), work_item_ref: { id: ref.id }, to_status: "review" };
  const reads = [];
  const read = async (request) => {
    reads.push([request.method, request.path]);
    return reads.length === 1 ? issue : { ...issue, labels: [{ name: "status:blocked" }] };
  };
  const result = await observeGithubWorkItem(input, read);
  assert.equal(result.status, "observed");
  assert.deepEqual(result.work_item_ref, ref);
  assert.equal(result.item.source_provider.url, issue.html_url);
  assert.deepEqual(result.observed, { status: "in_progress" });
  assert.deepEqual(result.target, { repo, number: ref.number });
  assert.deepEqual(result.supported_operations, ["comment", "status_transition"]);
  assert.equal(render(result).status, "rendered");
  const changed = await observeGithubWorkItem(input, read);
  assert.equal(render(changed).status, "conflict");
  assert.deepEqual(reads, Array(2).fill(["GET", "repos/example/project/issues/123"]));
});

test("project selection binds the issue, project, item, field and unique destination option without consulting ready filters", async () => {
  const other = project();
  other.project.owner.login = "elsewhere";
  const reads = [];
  const result = await observeGithubWorkItem({
    settings: settings("board_status_field"), work_item_ref: ref, to_status: "review",
  }, async (request) => {
    reads.push(request);
    return request.method === "GET" ? { ...issue, labels: [{ name: "status:ready" }] } : boardResponse([other, project()]);
  });
  assert.deepEqual(reads.map((request) => request.method), ["GET", "POST"]);
  assert.deepEqual(reads[1].variables, { id: "ISSUE" });
  assert.match(reads[1].query, /node\(id: \$id\)/);
  assert.doesNotMatch(reads[1].query, /\bmutation\b/);
  assert.equal(result.status, "observed");
  assert.equal(result.item.board_membership.project_item_id, "ITEM");
  assert.equal(result.item.board_membership.status, "In Progress");
  assert.equal(result.item.status, "in_progress");
  assert.deepEqual(result.observed, { status: "in_progress" });
  assert.equal(result.target.project_field.to_status, "review");
  const mismatched = render(result, "in_progress", "done");
  assert.equal(mismatched.status, "rejected");
  assert.equal(mismatched.gh_commands, undefined);
  assert.deepEqual(render(result).gh_commands, [
    ["project", "item-edit", "--id", "ITEM", "--project-id", "PROJECT", "--field-id", "FIELD", "--single-select-option-id", "2"],
  ]);
});

test("invalid, mismatched and out-of-scope identities, disabled operations and pre-aborts start no read", async () => {
  let calls = 0;
  const read = async () => { calls++; return issue; };
  for (const work_item_ref of [
    { ...ref, number: 7 }, { id: "github:other/repo#123" }, { id: "github:example/..#123" },
    { id: "github:example/project#0123" }, { id: "github:example/project#9007199254740992" }, { id: "linear:ENG-123" },
  ]) assert.equal((await observeGithubWorkItem({ settings: settings(), work_item_ref }, read)).status, "unsupported");
  const config = settings();
  delete config.mutation_policy;
  const input = { settings: config, work_item_ref: ref };
  assert.equal((await observeGithubWorkItem({ ...input, to_status: "review" }, read)).status, "unsupported");
  assert.equal((await observeGithubWorkItem({ ...input, signal: AbortSignal.abort() }, read)).status, "unavailable");
  assert.equal(calls, 0);
  assert.deepEqual((await observeGithubWorkItem(input, read)).supported_operations, []);
});

test("missing, non-issue, transfer, auth failure and malformed reads retain distinct outcomes", async () => {
  const input = { settings: settings(), work_item_ref: ref };
  for (const [raw, status] of [
    [{ status: "404" }, "missing"], [{ ...issue, pull_request: {} }, "unsupported"],
    [{ ...issue, html_url: "https://github.com/different/repo/issues/123" }, "unavailable"],
    [{ ...issue, number: 1 }, "unavailable"], [{ ...issue, labels: [null] }, "unavailable"], [undefined, "unavailable"],
  ]) assert.equal((await observeGithubWorkItem(input, async () => raw)).status, status);
  const failed = await observeGithubWorkItem(input, async () => { throw new Error("private diagnostic"); });
  assert.equal(failed.status, "unavailable");
  assert.doesNotMatch(failed.reason, /private/);
});

test("absent, ambiguous and noncanonical labels never authorize a synthetic swap", async () => {
  const input = { settings: settings(), work_item_ref: ref };
  for (const names of [[], ["status:ready", "status:review"], ["status:doing"], ["status:"]]) {
    const read = async () => ({ ...issue, labels: names.map((name) => ({ name })) });
    assert.deepEqual((await observeGithubWorkItem(input, read)).supported_operations, ["comment"]);
    assert.equal((await observeGithubWorkItem({ ...input, to_status: "review" }, read)).status, "unsupported");
  }
});

test("partial, ambiguous, missing and mismatched Projects v2 results never fall back to issue labels", async () => {
  const input = { settings: settings("board_status_field"), work_item_ref: ref, to_status: "review" };
  const duplicate = project();
  duplicate.project.field.options.push({ id: "3", name: "Review" });
  const wrongField = project();
  wrongField.fieldValueByName.field.id = "OTHER";
  const truncated = boardResponse([project()]);
  truncated.data.node.projectItems.pageInfo.hasNextPage = true;
  const renamed = boardResponse([project()]);
  renamed.data.node.url += "-changed";
  for (const [page, expected] of [
    [boardResponse([]), "unsupported"], [boardResponse([project(), project()]), "unsupported"],
    [boardResponse([duplicate]), "unsupported"], [boardResponse([wrongField]), "unavailable"],
    [boardResponse([{ ...project(), isArchived: true }]), "unsupported"], [truncated, "unavailable"], [renamed, "unavailable"],
    [{ ...boardResponse([project()]), errors: [{}] }, "unavailable"],
  ]) {
    const result = await observeGithubWorkItem(input, async ({ method }) => method === "GET" ? issue : page);
    assert.equal(result.status, expected);
    assert.equal(result.target, undefined);
  }
});
