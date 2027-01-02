/**
 * A run is bound for life to the actor that began it. Until the host became a fixed word, that
 * actor carried the computer's name. These tests begin a run the way that version did and go on
 * with this one: the session must be able to finish, and nobody else may take its claim that way.
 */
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { isSameSessionRef, reviewerVerifierRelation } from "../../build/src/lib/reviewer-assurance.js";
import { makeFixtureDir } from "./fixture-temp-dir.mjs";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const CLI = path.join(REPO, "build/src/cli.js");
const IDENTITY = path.join(REPO, "scripts/hooks/lib/actor-identity.js");
const NAME = os.hostname();

/** Loads the resolver as the earlier version had it: the computer's name as the host, no older claims. */
const EARLIER_VERSION = `
const Module = require("node:module");
const load = Module._extensions[".js"];
Module._extensions[".js"] = function (module, file) {
  if (!file.endsWith("scripts/hooks/lib/actor-identity.js")) return load(module, file);
  const now = require("node:fs").readFileSync(file, "utf8");
  const before = now.replace("const ACTOR_HOST = 'this-host';", "const ACTOR_HOST = require('os').hostname();");
  if (before === now) throw new Error("the fixture no longer finds the host it replaces");
  module._compile(before, file);
};
`;

function project() {
  const root = fs.realpathSync(makeFixtureDir("session-update-"));
  const repo = path.join(root, "repo");
  const earlier = path.join(root, "earlier-version.cjs");
  fs.mkdirSync(path.join(root, "home"), { recursive: true });
  fs.mkdirSync(repo);
  fs.writeFileSync(earlier, EARLIER_VERSION);
  const git = (...args) => execFileSync("git", ["-C", repo, ...args], { stdio: "ignore" });
  git("init", "-q", "-b", "main");
  git("config", "user.email", "update@example.invalid");
  git("config", "user.name", "Update");
  fs.writeFileSync(path.join(repo, ".gitignore"), ".kontourai/\ndelivery/\n");
  git("add", "-A");
  git("commit", "-qm", "base");
  const store = path.join(repo, ".kontourai/flow-agents");
  const run = (session, args, { asEarlier = false, cwd = repo, command = [CLI] } = {}) =>
    spawnSync(process.execPath, [...(asEarlier ? ["--require", earlier] : []), ...command, ...args], {
      cwd, encoding: "utf8",
      env: {
        PATH: process.env.PATH, HOME: path.join(root, "home"), TMPDIR: os.tmpdir(),
        ...(session ? { CLAUDE_CODE_SESSION_ID: session } : {}),
        ...(asEarlier ? { NODE_OPTIONS: `--require ${earlier}` } : {}),
      },
    });
  const start = (session, item, options) => {
    const slug = `wedge-${item}`;
    fs.mkdirSync(path.join(store, slug), { recursive: true });
    fs.writeFileSync(path.join(store, slug, `${slug}--pull-work.md`), `Selected Work Item: wedge:${item}\n`);
    return run(session, ["workflow", "start", "--flow", "builder.build", "--work-item", `wedge:${item}`, "--assignment-provider", "local-file"], options);
  };
  const claim = (item) => JSON.parse(fs.readFileSync(path.join(store, "assignment", `wedge-${item}.json`), "utf8"));
  const verb = (session, name, item = "one") =>
    run(session, ["workflow", name, "--session-dir", path.join(store, `wedge-${item}`), "--reason", "test"]);
  return { root, repo, store, earlier, run, start, claim, verb, done: () => fs.rmSync(root, { recursive: true, force: true }) };
}
const ok = (result) => assert.equal(result.status, 0, result.stderr || result.stdout);
const refused = (result, why) => {
  assert.notEqual(result.status, 0, result.stdout);
  assert.match(result.stderr, why);
};

test("a session at work during the update pauses, resumes, releases and picks its run up again", () => {
  const p = project();
  try {
    ok(p.start("mine", "one", { asEarlier: true }));
    assert.equal(p.claim("one").actor.host, NAME);
    ok(p.verb("mine", "pause"));
    ok(p.verb("mine", "resume"));
    ok(p.verb("mine", "release"));
    assert.equal(p.claim("one").status, "released");
    // Released by the same session before: said again, it is still its own.
    ok(p.verb("mine", "release"));
    ok(p.start("mine", "one"));
    assert.equal(p.claim("one").actor_key, `claude-code:mine:${NAME}`);
    ok(p.verb("mine", "pause"));

    // Hooks may run outside the project and still find the same session.
    const outside = p.run("mine", ["-p", `require(${JSON.stringify(IDENTITY)}).resolveActor(process.env).actor`], { cwd: p.root, command: [] });
    assert.equal(outside.stdout.trim(), `claude-code:mine:${NAME}`);
  } finally { p.done(); }
});

test("it ends there: after the release, the session's next work names no computer", () => {
  const p = project();
  try {
    ok(p.start("mine", "one", { asEarlier: true }));
    ok(p.verb("mine", "release"));
    ok(p.start("mine", "two"));
    assert.equal(p.claim("two").actor_key, "claude-code:mine:this-host");
    ok(p.verb("mine", "pause", "two"));
    const written = [path.join(p.store, "assignment/wedge-two.json"), path.join(p.store, "wedge-two"), path.join(p.repo, ".kontourai/flow/runs/wedge-two")]
      .flatMap((at) => fs.statSync(at).isDirectory() ? fs.readdirSync(at, { recursive: true }).map((name) => path.join(at, name)) : [at])
      .filter((at) => fs.statSync(at).isFile());
    assert.ok(written.length > 3);
    for (const file of written) assert.ok(!fs.readFileSync(file, "utf8").includes(`claude-code:mine:${NAME}`), file);
  } finally { p.done(); }
});

test("only the session's own claim is recognised", () => {
  const p = project();
  try {
    ok(p.start("mine", "one", { asEarlier: true }));
    const before = p.claim("one");
    const notYours = /must be actively held by the current workflow actor/;
    refused(p.verb("another", "pause"), notYours);
    // No session id at all: the fallback identity.
    refused(p.verb("", "pause"), notYours);
    refused(p.verb("another", "release"), /must be held or previously released by the current workflow actor/);
    refused(p.start("another", "one"), /assignment-provider release --provider local-file/);
    assert.deepEqual(p.claim("one"), before);

    // The same session id under another computer's name is not this session either.
    const elsewhere = { ...before, actor: { ...before.actor, host: "another-computer" }, actor_key: "claude-code:mine:another-computer" };
    fs.writeFileSync(path.join(p.store, "assignment/wedge-one.json"), JSON.stringify(elsewhere));
    refused(p.verb("mine", "pause"), notYours);
  } finally { p.done(); }
});

test("the command a stale claim names frees it", () => {
  const p = project();
  try {
    ok(p.start("gone", "one"));
    fs.rmSync(path.join(p.store, "liveness"), { recursive: true, force: true });
    const said = p.start("next", "one");
    refused(said, /is stale/);
    const [, command] = /`flow-agents (assignment-provider release [^`]+)`/.exec(said.stderr);
    ok(p.run("next", command.match(/"[^"]*"|\S+/g).map((part) => part.replace(/^"|"$/g, ""))));
    assert.equal(p.claim("one").status, "released");
  } finally { p.done(); }
});

test("a session is never its own independent reviewer, whichever host its records carry", () => {
  assert.ok(isSameSessionRef("claude-code:a:this-host", `claude-code:a:${NAME}`));
  assert.ok(isSameSessionRef("claude-code:a:some.computer", "claude-code:a:this-host"));
  assert.ok(!isSameSessionRef("claude-code:a:this-host", "claude-code:ab:some.computer"));
  assert.ok(!isSameSessionRef("claude-code:a:this-host", "codex:a:some.computer"));
  assert.ok(!isSameSessionRef("claude-code:a:one", "claude-code:a:two"));
  const ref = (session_ref) => ({ session_ref, session_ref_source: "runtime_derived" });
  assert.equal(reviewerVerifierRelation({ reviewer: ref("claude-code:a:this-host"), implementer: ref("claude-code:a:old-name") }), "same-session");
  assert.equal(reviewerVerifierRelation({ reviewer: ref("claude-code:b:this-host"), implementer: ref("claude-code:a:old-name") }), "undetermined");
});

test("a run begun by the earlier version goes through every step like any other", () => {
  const p = project();
  try {
    const drive = (options) => JSON.parse(execFileSync("bash", [path.join(REPO, "evals/measure/run-cost.sh"), "--json"], {
      encoding: "utf8", env: { ...process.env, RUN_COST_START_NODE_OPTIONS: options }, stdio: ["ignore", "pipe", "ignore"],
    }));
    const begunEarlier = drive(`--require ${p.earlier}`);
    assert.deepEqual(begunEarlier, drive(""));
    assert.equal(begunEarlier.failed, 0, JSON.stringify(begunEarlier.probes));
  } finally { p.done(); }
});
