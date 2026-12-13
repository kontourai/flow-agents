import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import test from "node:test";
import { observeChange, supportsChangeObservation } from "@kontourai/flow-agents";
import { readGithubObservation } from "../../build/src/cli/github-observation-reader.js";

const target = { provider: "github", host: "github.com", repository: { owner: "acme", name: "widgets" }, ref: "42" };
const detail = {
  number: 42, html_url: "https://github.com/ACME/Widgets/pull/42",
  base: { repo: { full_name: "ACME/Widgets" } },
  head: { repo: { full_name: "contributor/Widgets" } },
  state: "open", merged: false, merged_at: null, merge_commit_sha: "a".repeat(40),
};
const merged = { ...detail, state: "closed", merged: true, merged_at: "2026-10-08T12:34:56Z" };

test("discover change observation without authenticating or binding a publish action", async () => {
  assert.equal(supportsChangeObservation(target), true);
  for (const other of [{ provider: "gitlab" }, { host: "github.com.example" }, { host: "github.com:443" }]) {
    const input = { ...target, ...other };
    assert.equal(supportsChangeObservation(input), false);
    let called = false;
    assert.deepEqual(await observeChange(input, async () => { called = true; return merged; }),
      { state: "unavailable", reason: "unsupported" });
    assert.equal(called, false);
  }
});

test("only a GET of the pinned PR determines open, closed-without-merge and merged, including forks", async () => {
  const { signal } = new AbortController();
  const input = { ...target, host: "GitHub.com", repository: { owner: "Acme", name: "WIDGETS" } };
  for (const [raw, state] of [[detail, "open"], [{ ...detail, state: "closed" }, "closed-without-merge"], [merged, "merged"]]) {
    const calls = [];
    const result = await observeChange(input, async request => {
      calls.push(request);
      return raw;
    }, signal);
    assert.deepEqual(calls, [{ method: "GET", path: "repos/acme/widgets/pulls/42", signal }]);
    assert.deepEqual(result, { identity: target, state });
  }
});

test("malformed or ambiguous identities never reach a reader", async () => {
  let calls = 0;
  for (const other of [
    { repository: undefined }, { repository: { owner: "..", name: "widgets" } },
    { repository: { owner: "acme", name: "other/widgets" } }, { repository: { owner: "acme", name: "x?path=z" } },
    ...["042", "0", 42, "#42", "42/merge", "9007199254740992", "42\n"].map(ref => ({ ref })),
  ]) {
    assert.deepEqual(await observeChange({ ...target, ...other }, async () => { calls++; return merged; }),
      { state: "unavailable", reason: "invalid_identity" });
  }
  assert.equal(calls, 0);
});

test("a redirect, a different base, partial data or contradictory merge facts cannot close a Task", async () => {
  for (const patch of [
    { number: 43 }, { base: { repo: { full_name: "another/widgets" } } },
    { html_url: "https://github.com/acme/widgets/issues/42" },
    { html_url: "https://github.com.attacker.invalid/acme/widgets/pull/42" },
    { html_url: "https://github.com/acme/widgets/pull/42?changed=true" },
  ]) {
    assert.deepEqual(await observeChange(target, async () => ({ ...merged, ...patch })),
      { state: "unavailable", reason: "identity_mismatch" });
  }
  for (const patch of [
    { base: null }, { state: "open" }, { merged: undefined }, { merged: false }, { merged_at: null }, { merged_at: "invalid" }, { merged_at: "2026-02-30T12:34:56Z" },
  ]) {
    assert.deepEqual(await observeChange(target, async () => ({ ...merged, ...patch })),
      { state: "unavailable", reason: "invalid_response" });
  }
});

test("read errors are sanitized and cancellation wins over an in-flight merge", async () => {
  assert.deepEqual(await observeChange(target, async () => { throw new Error("private diagnostic"); }),
    { state: "unavailable", reason: "read_failed" });
  assert.deepEqual(await observeChange(target, async () => ({ status: "404" })), { state: "unavailable", reason: "not_found" });
  const controller = new AbortController();
  let calls = 0;
  const read = async () => {
    calls++;
    controller.abort();
    return merged;
  };
  for (let i = 0; i < 2; i++) {
    assert.deepEqual(await observeChange(target, read, controller.signal), { state: "unavailable", reason: "aborted" });
  }
  assert.equal(calls, 1);
});

test("default transport pins host, uses bounded calls in an isolated directory, and keeps credentials out of argv", async () => {
  const calls = [];
  const result = await observeChange(target, request => readGithubObservation(request, async (argv, options) => {
    calls.push({ argv, options, exists: existsSync(options.cwd) });
    return calls.length === 1 ? "fixture-credential\n" : JSON.stringify(merged);
  }));
  assert.deepEqual(result, { state: "merged", identity: target });
  assert.deepEqual(calls.map(call => call.argv), [
    ["auth", "token", "--hostname", "github.com"],
    ["api", "--hostname", "github.com", "--method", "GET", "repos/acme/widgets/pulls/42"],
  ]);
  const [login, get] = calls.map(call => call.options);
  assert.equal(login.env.GH_TOKEN, undefined);
  assert.equal(get.env.GH_TOKEN, "fixture-credential");
  assert.equal(get.env.GH_CONFIG_DIR, get.cwd);
  assert.equal(login.cwd, get.cwd);
  assert.equal(login.signal, get.signal);
  assert.equal(calls.every(({ options, exists }) => exists && options.env.GH_PROMPT_DISABLED === "1" &&
    options.env.GH_HOST === undefined && options.env.HTTPS_PROXY === undefined &&
    options.signal instanceof AbortSignal && options.maxBuffer <= 2 * 1024 * 1024), true);
  assert.equal(existsSync(get.cwd), false);
});

test("GraphQL observation passes strings literally and refuses partial results, mutation documents and arbitrary paths", async () => {
  const query = "query WorkItemStatus($id: ID!) { node(id:$id) { id } }";
  const request = { method: "POST", query, variables: { id: "@secret-file" } };
  const calls = [];
  const read = async (argv, options) => {
    calls.push({ argv, options });
    return argv[0] === "auth" ? "fixture-credential" : JSON.stringify({ data: { node: {} }, errors: [{ message: "partial" }] });
  };
  await assert.rejects(readGithubObservation(request, read), { message: "GitHub observation unavailable" });
  assert.deepEqual(calls[1].argv, [
    "api", "--hostname", "github.com", "--method", "POST", "graphql", "-f", "query=" + query, "-f", "id=@secret-file",
  ]);
  assert.equal(existsSync(calls[1].options.cwd), false);
  for (const invalid of [
    { ...request, query: "mutation Edit { updateIssue }" }, { ...request, query: query + "\nmutation Edit { updateIssue }" },
    { method: "GET", path: "repos/acme/../pulls/42" }, { method: "GET", path: "https://another.invalid" },
    { method: "PATCH", path: "repos/acme/widgets/issues/42" },
    { method: "GET", path: "repos/acme/widgets/issues/42", signal: AbortSignal.abort() },
  ]) {
    await assert.rejects(readGithubObservation(invalid, read), { message: "GitHub observation unavailable" });
  }
  assert.equal(calls.length, 2);
});
