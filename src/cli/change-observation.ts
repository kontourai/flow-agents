import type { BacklogProviderRepoRef } from "./provider-interfaces.js";
import { readGithubObservation, type GithubObservationRequest } from "./github-observation-reader.js";

/** An exact change on a forge, independent of a Flow run, branch or publish gate.
 * For github.com, ref is the decimal PR number in the base repository. */
export type ChangeIdentity = Readonly<{
  provider: string;
  host: string;
  repository: Readonly<Pick<BacklogProviderRepoRef, "owner" | "name">>;
  ref: string;
}>;

export type ChangeObservation =
  | Readonly<{ state: "open" | "merged" | "closed-without-merge"; identity: ChangeIdentity }>
  | Readonly<{ state: "unavailable"; reason:
      | "unsupported" | "invalid_identity" | "identity_mismatch" | "invalid_response" | "not_found" | "read_failed" | "aborted" }>;

export type ChangeObservationReader = (request: Extract<GithubObservationRequest, { method: "GET" }>) => Promise<unknown>;

/** Local adapter discovery only. A supported forge can still refuse a read. */
export function supportsChangeObservation(target: Pick<ChangeIdentity, "provider" | "host">): boolean {
  return target?.provider === "github" && typeof target.host === "string" && target.host.toLowerCase() === "github.com";
}

function repositoryPart(part: unknown): part is string {
  return typeof part === "string" && /^[A-Za-z0-9_.-]{1,100}$/u.test(part) && !/^\.+$/u.test(part);
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Read the single PR detail endpoint. Never infer a merge from a closed
 * state or merge_commit_sha (GitHub provides a test merge SHA on open PRs).
 * The host may supply its own authenticated, bounded GitHub REST GET reader. */
export async function observeChange(
  target: ChangeIdentity,
  read: ChangeObservationReader = readGithubObservation,
  signal?: AbortSignal,
): Promise<ChangeObservation> {
  if (!supportsChangeObservation(target)) return { state: "unavailable", reason: "unsupported" };
  const { owner, name } = target.repository ?? {};
  const { ref } = target;
  if (!repositoryPart(owner) || !repositoryPart(name) || typeof ref !== "string"
      || !/^[1-9]\d{0,15}$/u.test(ref) || !Number.isSafeInteger(Number(ref))) {
    return { state: "unavailable", reason: "invalid_identity" };
  }
  if (signal?.aborted) return { state: "unavailable", reason: "aborted" };
  const slug = (owner + "/" + name).toLowerCase();
  let raw: unknown;
  try {
    raw = await read({ method: "GET", path: "repos/" + slug + "/pulls/" + ref, signal });
  } catch {
    return { state: "unavailable", reason: signal?.aborted ? "aborted" : "read_failed" };
  }
  if (signal?.aborted) return { state: "unavailable", reason: "aborted" };
  if (record(raw) && raw.status === "404") return { state: "unavailable", reason: "not_found" };
  if (!record(raw) || !record(raw.base) || !record(raw.base.repo)
      || typeof raw.base.repo.full_name !== "string" || typeof raw.html_url !== "string") {
    return { state: "unavailable", reason: "invalid_response" };
  }
  // A transferred repository can answer through a redirect. A fork can own
  // the head, but the base repository and canonical URL must still agree.
  if (raw.number !== Number(ref) || raw.base.repo.full_name.toLowerCase() !== slug
      || raw.html_url.toLowerCase() !== "https://github.com/" + slug + "/pull/" + ref) {
    return { state: "unavailable", reason: "identity_mismatch" };
  }
  const identity = {
    provider: "github", host: "github.com", repository: { owner: owner.toLowerCase(), name: name.toLowerCase() }, ref,
  };
  if (raw.merged === false && raw.merged_at === null && (raw.state === "open" || raw.state === "closed")) {
    return { identity, state: raw.state === "open" ? "open" : "closed-without-merge" };
  }
  if (raw.state === "closed" && raw.merged === true && typeof raw.merged_at === "string") {
    // GitHub REST uses second-precision UTC. Date.parse alone silently rolls
    // invalid dates such as February 30 into the following month.
    const timestamp = Date.parse(raw.merged_at);
    if (Number.isFinite(timestamp) && new Date(timestamp).toISOString().replace(".000Z", "Z") === raw.merged_at) {
      return { identity, state: "merged" };
    }
  }
  return { state: "unavailable", reason: "invalid_response" };
}
