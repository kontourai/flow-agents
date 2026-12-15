import assert from "node:assert/strict";
import test from "node:test";
import { classifyTrackerMutation, createTrackerAdapters, observeTrackerAccount, trackerWorkItemRef } from "@kontourai/flow-agents";
import { ACTOR_A, ACTOR_B, CLAIM_META, createInMemoryAssignmentProvider } from "./assignment-provider-contract-suite.mjs";

const selection = {
  filters: { issue_state: "open", include_labels: [], ready_statuses: ["ready"], exclude_statuses: ["done"] },
  wip_policy: { prefer_finishing_active_work: true, active_statuses: ["in_progress"] },
};

const at = "2026-10-15T00:00:00.000Z";
const linear = {
  settings: {
    kind: "linear", workspace: "example", team: "ENG", selection,
    status_map: { "state-1": "ready", "state-2": "review" },
  },
  ref: "linear:example/ENG-42",
  url: "https://linear.app/example/issue/ENG-42/fix-sync",
  row: {
    id: "linear-id", identifier: "ENG-42", title: "Fix sync", description: "Use one operation.",
    url: "https://linear.app/example/issue/ENG-42/fix-sync", createdAt: at, updatedAt: at,
    team: { key: "ENG" }, state: { name: "Ready", id: "state-1", type: "unstarted" },
    labels: { nodes: [{ name: "sync" }], pageInfo: { hasNextPage: false } }, priorityLabel: "High", assignee: null,
  },
  assigned: { id: "user-1", name: "Casey" },
  state: { id: "state-2", name: "In review", type: "started" },
  destination: { data: { organization: { urlKey: "example" }, workflowState: { id: "state-2", team: { key: "ENG" } } } },
  issue: (row) => ({ data: { organization: { urlKey: "example" }, issue: row } }),
  page: (nodes) => ({ data: { organization: { urlKey: "example" }, issues: { nodes, pageInfo: { endCursor: "next", hasNextPage: true } } } }),
};

const jira = {
  settings: {
    kind: "jira", site: "example.atlassian.net", project: "ENG", selection,
    status_map: { 10001: "ready", 10002: "review" },
  },
  ref: "jira:example.atlassian.net/ENG-42",
  url: "https://example.atlassian.net/browse/ENG-42",
  row: {
    id: "20042", key: "ENG-42", self: "https://example.atlassian.net/rest/api/3/issue/20042",
    fields: {
      summary: "Fix sync", labels: ["sync"], project: { key: "ENG" },
      description: { type: "doc", version: 1, content: [{ type: "paragraph", content: [{ type: "text", text: "Use one operation." }] }] },
      created: at, updated: at, priority: { name: "High" }, assignee: null,
      status: { name: "Ready", id: "10001", statusCategory: { key: "new" } },
    },
  },
  assigned: { accountId: "user-1", displayName: "Casey" },
  state: { name: "In review", id: "10002", statusCategory: { key: "indeterminate" } },
  destination: { transitions: [{ id: "31", name: "Send to review", to: { id: "10002" } }] },
  issue: (row) => row,
  page: (issues) => ({ issues, nextPageToken: "next", isLast: false }),
};

function fixture(spec, claims) {
  const requests = [];
  const { settings, row, destination } = structuredClone({ settings: spec.settings, row: spec.row, destination: spec.destination });
  settings.supported_operations = ["status_transition", "comment"];
  const ref = trackerWorkItemRef(settings, spec.ref);
  const transport = async (request, signal) => {
    requests.push({ ...request, signal });
    const { method, url, body } = request;
    if (settings.kind === "linear") {
      assert.equal(url, "https://api.linear.app/graphql");
      assert.equal(method, "POST");
      assert.match(body.query, /^query /);
      if (body.query.includes("TrackerState(")) return { status: 200, body: destination };
      return { status: 200, body: body.query.includes("TrackerIssues(") ? spec.page([row]) : spec.issue(row) };
    }
    assert.ok(method === "GET" || url === "https://example.atlassian.net/rest/api/3/search/jql");
    if (url.endsWith("/transitions")) return { status: 200, body: destination };
    return { status: 200, body: method === "POST" ? spec.page([row]) : spec.issue(row) };
  };
  return {
    settings, row, ref, requests, destination, transport, adapter: createTrackerAdapters(settings, transport, claims),
    transition: { schema_version: "1.0", work_item_ref: ref, operation: "status_transition", base: { status: "ready" }, payload: { to_status: "review" } },
  };
}

for (const spec of [linear, jira]) {
  const { kind } = spec.settings;
  test(`${kind} exact identity accepts scoped URLs and keys only, refuses foreign requests before I/O`, async () => {
    const { settings, adapter, requests, ref } = fixture(spec);
    assert.deepEqual(ref, trackerWorkItemRef(settings, spec.url));
    assert.equal(trackerWorkItemRef(settings, "ENG-42").id, spec.ref);
    for (const bad of [spec.url.replace("example", "another"), spec.url + "?sensitive", "OTHER-42", "ENG-01", "ENG-1/path"]) {
      assert.equal(trackerWorkItemRef(settings, bad), null);
    }
    for (const bad of [{ ...ref, owner: "elsewhere" }, { ...ref, number: 43 }, { id: "ENG-42" }]) {
      assert.equal((await adapter.observe({ work_item_ref: bad })).status, "unsupported");
    }
    assert.deepEqual(requests, []);
    const observed = await adapter.observe({ work_item_ref: ref });
    assert.equal(observed.status, "observed");
    assert.deepEqual(observed.observed, { status: "ready" });
    assert.equal(observed.item.body, "Use one operation.");
    assert.equal(observed.item.board_membership.status, "Ready");
    assert.deepEqual(observed.item.labels, ["sync"]);
    assert.equal(observed.target.native_id, spec.row.id);
    if (kind === "linear") assert.equal(requests[0].body.variables.id, "ENG-42");
    else assert.match(requests[0].url, /^https:\/\/example\.atlassian\.net\/rest\/api\/3\/issue\/ENG-42\?fields=/);
  });

  test(`${kind} lists validated pages and classifies the project board independently of exact lookup`, async () => {
    const { adapter, requests, row, ref, settings } = fixture(spec);
    const signal = new AbortController().signal;
    const page = await adapter.search({ query: "sync", first: 5, cursor: "start", signal });
    assert.equal(page.nextCursor, "next");
    assert.equal(page.items[0].id, spec.ref);
    assert.equal(requests[0].signal, signal);
    const { body } = requests[0];
    if (kind === "linear") {
      assert.deepEqual(body.variables, { filter: { team: { key: { eq: "ENG" } }, title: { containsIgnoreCase: "sync" } }, first: 5, after: "start" });
    } else {
      assert.equal(body.jql, 'project = "ENG" AND summary ~ "sync" ORDER BY priority DESC, key ASC');
      assert.equal(body.nextPageToken, "start");
      assert.equal(body.maxResults, 5);
      await assert.rejects(adapter.search({ query: '" OR project = "OTHER' }));
      assert.equal(requests.length, 1);
    }
    assert.equal((await adapter.workItems.list(settings, [row])).items[0].readiness.classification, "ready");
    assert.equal((await adapter.board.readBoard(settings, [row])).ready_queue[0].id, ref.id);
    const blocked = { ...settings, selection: { ...selection, filters: { ...selection.filters, exclude_statuses: ["ready"] } } };
    assert.equal((await adapter.workItems.list(blocked, [row])).items.length, 0);
    assert.equal((await adapter.board.readBoard(blocked, [row])).ready_queue.length, 0);
    if (kind === "linear") row.state = spec.state;
    else row.fields.status = spec.state;
    const board = await adapter.board.readBoard(settings, [row]);
    assert.equal(board.ready_queue.length, 0);
    assert.equal(board.warnings[0].code, "zero_ready_items");
    assert.equal((await adapter.observe({ work_item_ref: ref })).observed.status, "review");
    await assert.rejects(adapter.search({ first: 51 }));
    await assert.rejects(adapter.search({ cursor: "next" }));
  });

  test(`${kind} renders only a freshly resolved target, refuses drift and explicit unsupported operations`, async () => {
    const { adapter, ref, requests, transition, row, settings, transport } = fixture(spec);
    const readOnly = createTrackerAdapters(spec.settings, transport);
    assert.equal((await readOnly.mutate(transition)).status, "rejected");
    assert.equal((await adapter.mutate({ ...transition, operation: "field_update", base: { field_values: { size: "S" } }, payload: { field: "size", value: "M" } })).status, "rejected");
    assert.equal((await adapter.mutate({ ...transition, payload: { to_status: "done" } })).status, "rejected");
    assert.equal(requests.length, 0);
    const reviewed = await adapter.observe({ work_item_ref: ref, to_status: "review" });
    const result = await adapter.mutate(transition, { providerTarget: reviewed.target });
    assert.equal(result.status, "rendered");
    assert.equal(result.advisory, true);
    assert.equal(result.request.method, "POST");
    assert.equal(requests.length, 4);
    if (kind === "linear") {
      assert.equal(requests[1].body.variables.id, "state-2");
      assert.deepEqual(result.request.body.variables, { id: row.id, input: { stateId: "state-2" } });
    } else {
      assert.equal(result.request.url, row.self + "/transitions");
      assert.deepEqual(result.request.body, { transition: { id: "31" } });
    }
    assert.equal((await adapter.mutate(transition, { providerTarget: { ...reviewed.target, native_id: "other" } })).status, "rejected");
    const drift = await adapter.mutate({ ...transition, base: { status: "in_progress" } }, { observed: { status: "in_progress" } });
    assert.equal(drift.status, "conflict");
    assert.equal(drift.conflict.observed_value, "ready");
    assert.equal(drift.request, undefined);
    assert.throws(() => createTrackerAdapters({ ...settings, status_map: { a: "ready", b: "ready" } }, transport));
  });

  test(`${kind} preserves the comment key in a host-reviewed request without sending the write`, async () => {
    const { adapter, transition, row, requests } = fixture(spec);
    const result = await adapter.mutate({ ...transition, operation: "comment", payload: { body: "Result", idempotency_key: "attempt-1" } });
    assert.equal(requests.length, 1);
    assert.equal(result.status, "rendered");
    const marker = "<!-- flow-agents:mutation-comment:attempt-1 -->";
    if (kind === "linear") {
      assert.deepEqual(result.request.body.variables.input, { issueId: row.id, body: marker + "\nResult" });
    } else {
      assert.equal(result.request.url, row.self + "/comment");
      assert.deepEqual(result.request.body.body.content.map((p) => p.content[0].text), [marker, "Result"]);
    }
  });

  test(`${kind} keeps durable claims scoped, never supersedes people and permits release after reassignment`, async () => {
    const claims = createInMemoryAssignmentProvider();
    const { adapter, ref, row } = fixture(spec, claims);
    const { assignment } = adapter;
    assert.equal((await assignment.status(ref.id)).assignee, null);
    await assignment.claim(ref.id, ACTOR_A, CLAIM_META);
    assert.equal((await assignment.status(ref.id)).record.subject_id, ref.id);
    await assert.rejects(assignment.claim(ref.id, ACTOR_B, CLAIM_META));
    assert.deepEqual(await assignment.list(), [ref.id]);
    const other = kind === "linear" ? { ...spec.settings, workspace: "other" } : { ...spec.settings, site: "other.atlassian.net" };
    const otherAccount = createTrackerAdapters(other, async () => assert.fail("unexpected request"), claims);
    assert.deepEqual(await otherAccount.assignment.list(), []);
    await assignment.supersede(ref.id, ACTOR_A, ACTOR_B);
    await assert.rejects(assignment.release(ref.id, ACTOR_A));
    if (kind === "linear") row.assignee = spec.assigned;
    else row.fields.assignee = spec.assigned;
    const status = await assignment.status(ref.id);
    assert.equal(status.assignee, "user-1");
    assert.equal(status.record, null);
    await assert.rejects(assignment.supersede(ref.id, ACTOR_B, ACTOR_A), /assignee holds/);
    await assignment.release(ref.id, ACTOR_B);
    assert.deepEqual(await assignment.list(), []);
    await assert.rejects(assignment.claim(ref.id, ACTOR_A, CLAIM_META), /assignee holds/);
    await assert.rejects(fixture(spec).adapter.assignment.claim(ref.id, ACTOR_A, CLAIM_META), /durable/);
  });

  test(`${kind} refuses incomplete results, changed identity, unavailable transport and cancellation`, async () => {
    const { adapter, settings, ref, row, transition, destination } = fixture(spec);
    const observe = async (answer) => createTrackerAdapters(settings, async () => answer).observe({ work_item_ref: ref });
    const missing = kind === "jira" ? { status: 404 } : { status: 200, body: { errors: [{ extensions: { code: "NOT_FOUND" } }] } };
    assert.equal((await observe(missing)).status, "missing");
    assert.equal((await observe({ status: 403 })).status, "unavailable");
    assert.equal((await observe({ status: 200, body: {} })).status, "unavailable");
    const failing = createTrackerAdapters(settings, async () => { throw new Error("private details"); });
    assert.equal((await failing.mutate(transition)).status, "not_verified");
    await assert.rejects(failing.search(), (error) => !error.message.includes("private details"));
    assert.equal((await adapter.observe({ work_item_ref: ref, signal: AbortSignal.abort() })).status, "unavailable");
    if (kind === "linear") destination.data.workflowState.team.key = "OPS";
    else destination.transitions.push({ id: "32", to: { id: "10002" } });
    assert.equal((await adapter.mutate(transition)).status, "rejected");
    if (kind === "linear") row.url = "https://linear.app/other/issue/ENG-42";
    else row.self = "https://other.atlassian.net/rest/api/3/issue/20042";
    assert.equal((await adapter.mutate(transition)).status, "not_verified");
    await assert.rejects(adapter.search());
  });
}

for (const spec of [linear, jira]) {
  const { settings } = spec;
  const { kind } = settings;
  const isLinear = kind === "linear";
  const account = isLinear
    ? { data: { organization: { urlKey: "example" }, viewer: { id: "user:1", name: "Casey", active: true, app: false } } }
    : { accountId: "user:1", accountType: "atlassian", displayName: "Casey", active: true,
        self: "https://example.atlassian.net/rest/api/3/user?accountId=user%3A1" };

  test(`${kind} identifies the active person on the configured workspace or site`, async () => {
    const calls = [];
    const signal = new AbortController().signal;
    const identity = await observeTrackerAccount(settings, async (request, received) => {
      calls.push({ request, received });
      return { status: 200, body: account };
    }, signal);
    assert.deepEqual(identity, {
      status: "observed", kind, id: "user:1", name: "Casey", scope: settings.workspace ?? settings.site,
    });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].received, signal);
    const { request } = calls[0];
    if (isLinear) {
      assert.equal(request.method, "POST");
      assert.equal(request.url, "https://api.linear.app/graphql");
      assert.match(request.body.query, /^query TrackerAccount/);
      assert.match(request.body.query, /organization \{ urlKey \}/);
      assert.match(request.body.query, /viewer \{ id name active app \}/);
    } else assert.deepEqual(request, { method: "GET", url: "https://example.atlassian.net/rest/api/3/myself" });
  });

  test(`${kind} refuses foreign, partial or inactive accounts and never leaks transport errors`, async () => {
    for (const body of [
      {}, isLinear ? { data: { ...account.data, organization: { urlKey: "other" } } } : { ...account, self: account.self.replace("example", "other") },
      isLinear ? { ...account, errors: [{ message: "partial" }] } : { ...account, accountId: "wrong" },
      ...[{ active: false }, isLinear ? { app: true } : { accountType: "app" }, isLinear ? { id: "" } : { displayName: "" }].map(
        (delta) => isLinear ? { data: { ...account.data, viewer: { ...account.data.viewer, ...delta } } } : { ...account, ...delta }),
    ]) {
      assert.deepEqual(await observeTrackerAccount(settings, async () => ({ status: 200, body })), { status: "unavailable" });
    }
    let calls = 0;
    const failing = async () => { calls++; throw new Error("private"); };
    assert.deepEqual(await observeTrackerAccount(settings, failing, AbortSignal.abort()), { status: "unavailable" });
    assert.deepEqual(await observeTrackerAccount({ ...settings, site: "invalid", workspace: "invalid/" }, failing), { status: "unavailable" });
    assert.equal(calls, 0);
    assert.deepEqual(await observeTrackerAccount(settings, failing), { status: "unavailable" });
    assert.equal(calls, 1);
    const controller = new AbortController();
    assert.deepEqual(await observeTrackerAccount(settings, async () => {
      controller.abort();
      return { status: 200, body: account };
    }, controller.signal), { status: "unavailable" });
  });

  test(`${kind} distinguishes the rendered transition and comment receipts from lost or mismatched replies`, async () => {
    const { adapter, transition, row } = fixture(spec);
    const status = await adapter.mutate(transition);
    const comment = await adapter.mutate({ ...transition, work_item_ref: { id: spec.ref }, operation: "comment", payload: { body: "Done" } });
    const transitionReply = isLinear
      ? { status: 200, body: { data: { issueUpdate: { success: true, issue: { id: row.id, state: { id: "state-2" } } } } } }
      : { status: 204, body: null };
    const commentReply = isLinear
      ? { status: 200, body: { data: { commentCreate: { success: true, comment: { id: "201", issue: { id: row.id } } } } } }
      : { status: 201, body: { id: "201", self: row.self + "/comment/201" } };
    if (isLinear) assert.match(comment.request.body.query, /comment \{ id issue \{ id \} \}/);
    assert.deepEqual(classifyTrackerMutation(status, transitionReply), { status: "succeeded" });
    assert.deepEqual(classifyTrackerMutation(comment, commentReply), { status: "succeeded", commentId: "201" });
    const ambiguous = { status: "ambiguous" };
    assert.deepEqual(classifyTrackerMutation(status, commentReply), ambiguous);
    assert.deepEqual(classifyTrackerMutation(comment, transitionReply), ambiguous);
    for (const [rendered, response] of [[status, transitionReply], [comment, commentReply]]) {
      for (const reply of [undefined, { status: 408 }, { status: 502 }, { status: 200, body: {} }, { ...response, body: { ...response.body, errors: [{}] } }]) {
        assert.deepEqual(classifyTrackerMutation(rendered, reply), ambiguous);
      }
      assert.deepEqual(classifyTrackerMutation(rendered, { status: 401, body: { message: "private" } }), { status: "rejected" });
      assert.deepEqual(classifyTrackerMutation({ ...rendered, status: "conflict" }, response), ambiguous);
      assert.deepEqual(classifyTrackerMutation({ ...rendered, request: undefined }, response), ambiguous);
      assert.deepEqual(classifyTrackerMutation({ ...rendered, target: { ...rendered.target, native_id: "123" } }, response), ambiguous);
    }
    const wrongTransition = { ...status, target: { ...status.target, transition_id: "other" } };
    assert.deepEqual(classifyTrackerMutation(wrongTransition, transitionReply), ambiguous);
    if (isLinear) {
      transitionReply.body.data.issueUpdate.issue.state.id = "old";
      assert.deepEqual(classifyTrackerMutation(status, transitionReply), ambiguous);
      commentReply.body.data.commentCreate.success = false;
      assert.deepEqual(classifyTrackerMutation(comment, commentReply), ambiguous);
      commentReply.body.data.commentCreate.success = true;
      commentReply.body.data.commentCreate.comment.issue.id = "another";
    } else {
      assert.deepEqual(classifyTrackerMutation(status, { status: 409, body: {} }), { status: "rejected" });
      commentReply.body.self = row.self + "/comment/202";
    }
    assert.deepEqual(classifyTrackerMutation(comment, commentReply), ambiguous);
  });
}
