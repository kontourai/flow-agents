import { createHash } from "node:crypto";
import type { AssignmentProvider } from "../lib/assignment-model.js";
import type { TrackerSettings } from "./tracker-adapters.js";

/**
 * Tracker assignees are people, not Flow sessions. Agent leases live in a host-supplied
 * durable AssignmentProvider. A native assignee always wins, even when a Flow lease
 * predates that assignment. Releasing a lease never changes the native assignee.
 */
export function trackerAssignment(
  settings: TrackerSettings,
  scope: string,
  resolve: (subject: string) => string | null,
  nativeAssignee: (subject: string) => Promise<string | null>,
  claims?: AssignmentProvider,
): AssignmentProvider {
  // Keep keys reversible for list() and avoid lossy punctuation removal or truncation
  // in file-backed stores (sanitizeSegment caps a subject at 64 characters).
  const prefix = createHash("sha256").update(scope).digest("hex").slice(0, 24) + ".";
  function subjects(id: string) {
    const canonical = resolve(id);
    if (!canonical || canonical !== id) throw new Error("Expected a scoped tracker subject.");
    const key = prefix + id.slice(scope.length);
    if (key.length > 64) throw new Error("Tracker subject is too long for the assignment store.");
    return { key, id };
  }
  function store() {
    if (!claims) throw new Error("A durable Flow assignment provider is required.");
    return claims;
  }
  async function eligible(id: string) {
    const { key } = subjects(id);
    if (await nativeAssignee(id)) throw new Error("A tracker assignee holds this issue.");
    return key;
  }
  return {
    async status(id) {
      const { key } = subjects(id);
      const assignee = await nativeAssignee(id);
      const native = { subject_id: id, provider: settings.kind, assignee, record: null };
      if (assignee || !claims) return native;
      const stored = await claims.status(key);
      if (stored.subject_id !== key || (stored.record && stored.record.subject_id !== key)) throw new Error("Unexpected assignment identity.");
      return { ...native, assignee: stored.assignee, record: stored.record && { ...stored.record, subject_id: id } };
    },
    async claim(id, actor, meta) {
      await store().claim(await eligible(id), actor, { ...meta, workItemRef: id });
    },
    async supersede(id, from, to, meta) {
      await store().supersede(await eligible(id), from, to, { ...meta, workItemRef: id });
    },
    async release(id, actor, meta) {
      await store().release(subjects(id).key, actor, meta);
    },
    async list(actorKey) {
      const ids = await store().list(actorKey);
      return ids.filter((id) => id.startsWith(prefix))
        .map((id) => scope + id.slice(prefix.length))
        .filter((id) => resolve(id) === id);
    },
  };
}
