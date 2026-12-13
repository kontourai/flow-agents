import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir, userInfo } from "node:os";
import { join, win32 } from "node:path";
import { resolveTrustedGithubExecutable } from "./github-change-provider.js";

/** Only adapter code supplies paths and GraphQL documents. Credentials stay with the reader. */
export type GithubObservationRequest = Readonly<
  | { method: "GET"; path: string; signal?: AbortSignal }
  | { method: "POST"; query: string; variables: Readonly<Record<string, string | number | boolean | null>>; signal?: AbortSignal }
>;

export type GithubObservationReader = (request: GithubObservationRequest) => Promise<unknown>;

type Execute = (argv: readonly string[], options: {
  cwd: string; env: NodeJS.ProcessEnv; signal: AbortSignal; maxBuffer: number;
}) => Promise<string>;

const unavailable = () => new Error("GitHub observation unavailable");

const execute: Execute = (argv, options) => new Promise((resolve, reject) => {
  execFile(resolveTrustedGithubExecutable(), [...argv], {
    ...options, shell: false, windowsHide: true, encoding: "utf8", killSignal: "SIGKILL",
  }, (error, stdout) => {
    if (!error) return resolve(stdout);
    // gh writes GitHub's error envelope to stdout and exits nonzero. Never
    // return a partial response from an aborted, oversized or failed read.
    if (argv[0] === "api" && error.code === 1 && !error.killed) {
      try {
        if (JSON.parse(stdout)?.status === "404") return resolve('{"status":"404"}');
      } catch { /* No trustworthy response. */ }
    }
    reject(unavailable());
  });
});

function apiArguments(request: GithubObservationRequest): string[] {
  const argv = ["api", "--hostname", "github.com", "--method", request.method];
  if (request.method === "GET") {
    if (!/^repos\/(?!\.{1,2}\/)[\w.-]+\/(?!\.{1,2}\/)[\w.-]+\/(?:issues|pulls)\/[1-9]\d*$/u.test(request.path)) throw unavailable();
    return [...argv, request.path];
  }
  if (request.method !== "POST" || !/^\s*query\b/u.test(request.query) || /\bmutation\b/u.test(request.query)) throw unavailable();
  argv.push("graphql", "-f", "query=" + request.query);
  for (const [key, value] of Object.entries(request.variables)) {
    if (!/^[_a-zA-Z]\w*$/u.test(key) || key === "query" || key === "operationName") throw unavailable();
    // gh's typed -F expands @file and {owner}. Strings must remain raw.
    if (typeof value === "string") argv.push("-f", key + "=" + value);
    else if (value === null || typeof value === "boolean" || Number.isSafeInteger(value)) argv.push("-F", key + "=" + String(value));
    else throw unavailable();
  }
  return argv;
}

/** Use the trusted host login for one bounded read. As with the publish
 * adapter, the token-bearing process must never read caller-controlled gh
 * configuration, proxies or credentials. No caller repository is consulted. */
export async function readGithubObservation(request: GithubObservationRequest, run: Execute = execute): Promise<unknown> {
  const deadline = AbortSignal.timeout(15_000);
  const signal = request.signal ? AbortSignal.any([request.signal, deadline]) : deadline;
  let cwd: string | undefined;
  try {
    signal.throwIfAborted();
    const argv = apiArguments(request);
    cwd = await mkdtemp(join(tmpdir(), "flow-agents-gh-observe-"));
    const home = userInfo().homedir;
    const env: NodeJS.ProcessEnv = {
      GH_PROMPT_DISABLED: "1",
      ...(process.platform === "win32"
        ? { PATH: "C:\\Windows\\System32;C:\\Windows", SystemRoot: "C:\\Windows", WINDIR: "C:\\Windows" }
        : { PATH: "/run/current-system/sw/bin:/usr/bin:/bin:/usr/sbin:/sbin" }),
    };
    const login = {
      ...env, HOME: home,
      ...(process.platform === "win32" ? { USERPROFILE: home, APPDATA: win32.join(home, "AppData", "Roaming") } : {}),
    };
    const token = (await run(["auth", "token", "--hostname", "github.com"], {
      env: login, cwd, signal, maxBuffer: 16 * 1024,
    })).trim();
    if (!token || /[\0\r\n]/u.test(token)) throw unavailable();
    signal.throwIfAborted();
    const result = JSON.parse(await run(argv, {
      env: { ...env, GH_TOKEN: token, GH_CONFIG_DIR: cwd }, cwd, signal, maxBuffer: 2 * 1024 * 1024,
    }));
    signal.throwIfAborted();
    if (request.method === "POST" && result?.errors !== undefined) throw unavailable();
    return result;
  } catch {
    throw unavailable();
  } finally {
    if (cwd) await rm(cwd, { recursive: true, force: true });
  }
}
