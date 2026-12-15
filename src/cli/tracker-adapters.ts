/**
 * Linear and Jira Cloud. A configured team/project is the backlog board. The host binds
 * authentication, cancellation and network policy to one account and owns execution
 * of reviewed mutations. No token is carried in settings or rendered operations.
 */
import { workItemStatuses, type WorkItem } from "../lib/work-item-vocabulary.js";
import {
  detectMutationConflict, parseWorkItemMutationRequest,
  type WorkItemCanonicalStatus, type WorkItemMutationRef, type WorkItemMutationRequest, type WorkItemMutationResult,
} from "../lib/work-item-mutations.js";
import type {
  AssignmentProvider, BoardProvider, ProviderMutationContext, WorkItemMutationProvider, WorkItemProvider,
  WorkItemProviderWarning, WorkItemSelectionSettings,
} from "./provider-interfaces.js";
import type { WorkItemObservation } from "./work-item-observation.js";
import { classifyWorkItem } from "./pull-work-provider.js";
import { trackerAssignment } from "./tracker-assignment.js";
import { readAccount, readIssue, readPage, record, records, renderRequest, requiredText, transitionId } from "./tracker-protocol.js";

export type TrackerSettings = (
  | { kind: "linear"; workspace: string; team: string }
  | { kind: "jira"; site: string; project: string }
) & {
  selection: WorkItemSelectionSettings;
  /** Native Linear state ID or Jira status ID to canonical lifecycle status. */
  status_map: Record<string, WorkItemCanonicalStatus>;
  /** Missing or empty means read only. */
  supported_operations?: ("comment" | "status_transition")[];
};

export interface TrackerRequest {
  method: "GET" | "POST";
  url: string;
  body?: Record<string, unknown>;
}

/** Send only to the exact URL, without redirects. Reject transport failures. */
export type TrackerTransport = (request: TrackerRequest, signal?: AbortSignal) => Promise<{ status: number; body: unknown }>;

export interface TrackerTarget {
  kind: TrackerSettings["kind"];
  id: string;
  native_id: string;
  state_id: string;
  /** Linear state ID, or an issue-specific Jira transition ID. */
  transition_id?: string;
}

export interface TrackerSearchOptions {
  query?: string;
  first?: number;
  cursor?: string;
  signal?: AbortSignal;
}

export interface TrackerPage {
  items: WorkItem[];
  nextCursor?: string;
  warnings: WorkItemProviderWarning[];
}

export interface TrackerMutationResult extends WorkItemMutationResult {
  request?: TrackerRequest;
  advisory?: true;
  target?: TrackerTarget;
}

export interface TrackerAdapters extends WorkItemMutationProvider {
  workItems: WorkItemProvider<TrackerSettings>;
  board: BoardProvider<TrackerSettings>;
  assignment: AssignmentProvider;
  search(options?: TrackerSearchOptions): Promise<TrackerPage>;
  observe(input: {
    work_item_ref: WorkItemMutationRef;
    to_status?: WorkItemCanonicalStatus;
    signal?: AbortSignal;
  }): Promise<WorkItemObservation<TrackerTarget>>;
  mutate(request: WorkItemMutationRequest, context?: ProviderMutationContext): Promise<TrackerMutationResult>;
}

function scope(settings: TrackerSettings) {
  const linear = settings.kind === "linear";
  const owner = linear ? settings.workspace : settings.site;
  const repo = linear ? settings.team : settings.project;
  const slug = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
  const valid = linear ? slug.test(owner) :
    settings.kind === "jira" && owner.endsWith(".atlassian.net") && slug.test(owner.slice(0, -".atlassian.net".length));
  if (!valid || !/^[A-Z][A-Z0-9_]{0,31}$/.test(repo)) throw new Error("Invalid tracker scope.");
  const prefix = `${settings.kind}:${owner}/`;
  const base = linear ? `https://linear.app/${owner}/issue/` : `https://${owner}/browse/`;
  return { owner, repo, prefix, base };
}

export type TrackerAccountObservation =
  | { status: "observed"; kind: TrackerSettings["kind"]; id: string; name: string; scope: string }
  | { status: "unavailable" };

/** The active person authenticated to this workspace or site. This conveys no grant to write. */
export async function observeTrackerAccount(
  config: TrackerSettings, transport: TrackerTransport, signal?: AbortSignal,
): Promise<TrackerAccountObservation> {
  try {
    const settings = structuredClone(config);
    const { owner } = scope(settings);
    const person = await readAccount(settings, transport, signal);
    return { status: "observed", kind: settings.kind, scope: owner, ...person };
  } catch {
    return { status: "unavailable" };
  }
}

/** Bind a key, canonical issue link or scoped id to this one workspace and team/project. */
export function trackerWorkItemRef(settings: TrackerSettings, input: string): Required<WorkItemMutationRef> | null {
  const { owner, repo, prefix, base } = scope(settings);
  if (typeof input !== "string") return null;
  let key = input;
  if (key.startsWith(prefix)) key = key.slice(prefix.length);
  else if (key.startsWith(base)) {
    key = key.slice(base.length);
    if (settings.kind === "linear") key = key.replace(/\/[A-Za-z0-9_-]+$/, "");
  }
  const match = /^([A-Z][A-Z0-9_]*)-([1-9]\d*)$/.exec(key);
  if (!match || match[1] !== repo || !Number.isSafeInteger(Number(match[2]))) return null;
  return { id: prefix + key, owner, repo, number: Number(match[2]) };
}

function jiraDescription(value: unknown, depth = 0): string {
  if (value == null) return "";
  if (typeof value === "string") return value;
  if (depth > 30) throw new Error("Unexpected document depth.");
  const node = record(value);
  if (node.type === "text") return requiredTextFragment(node.text);
  if (node.type === "hardBreak") return "\n";
  if (node.type === "mention") return String(record(node.attrs).text ?? "");
  const content = node.content === undefined ? [] : records(node.content);
  return content.map((child) => jiraDescription(child, depth + 1)).join(node.type === "paragraph" ? "" : "\n");
}

function requiredTextFragment(value: unknown): string {
  if (typeof value !== "string") throw new Error("Unexpected tracker text.");
  return value;
}

function normalize(settings: TrackerSettings, raw: unknown, position = 0) {
  const issue = record(raw);
  const linear = settings.kind === "linear";
  const fields = linear ? issue : record(issue.fields);
  const key = requiredText(linear ? issue.identifier : issue.key);
  const ref = trackerWorkItemRef(settings, key);
  const nativeId = requiredText(issue.id);
  const group = record(linear ? issue.team : fields.project);
  if (!ref || key !== `${ref.repo}-${ref.number}` || group.key !== ref.repo) throw new Error("Unexpected tracker issue.");
  const url = scope(settings).base + key;
  if (linear) {
    const link = requiredText(issue.url);
    if (!link.startsWith(url) || trackerWorkItemRef(settings, link)?.id !== ref.id) throw new Error("Unexpected Linear URL.");
  } else if (!/^\d+$/.test(nativeId) || issue.self !== `https://${settings.site}/rest/api/3/issue/${nativeId}`) {
    throw new Error("Unexpected Jira site or issue ID.");
  }
  const state = record(linear ? issue.state : fields.status);
  const stateId = requiredText(state.id);
  const rawStatus = requiredText(state.name);
  const mapped = Object.hasOwn(settings.status_map, stateId) ? settings.status_map[stateId] : undefined;
  const category = requiredText(linear ? state.type : record(state.statusCategory).key);
  const closed = linear ? ["completed", "canceled", "duplicate"].includes(category) : category === "done";
  const assignee = fields.assignee === null ? null : record(fields.assignee);
  const ownerId = assignee && requiredText(linear ? assignee.id : assignee.accountId);
  const nativeLabels = linear ? record(fields.labels) : null;
  if (nativeLabels && record(nativeLabels.pageInfo).hasNextPage !== false) throw new Error("Incomplete tracker labels.");
  if (!nativeLabels && !Array.isArray(fields.labels)) throw new Error("Missing Jira labels.");
  const labels = nativeLabels ? records(nativeLabels.nodes).map((label) => requiredText(label.name)) : (fields.labels as unknown[]).map(requiredText);
  const priority = linear ? fields.priorityLabel : fields.priority && record(fields.priority).name;
  const item: WorkItem = {
    id: ref.id, title: requiredText(linear ? issue.title : fields.summary),
    body: linear ? requiredTextFragment(issue.description ?? "") : jiraDescription(fields.description),
    status: mapped ?? `native:${stateId}`, labels,
    assignees: assignee && ownerId ? [String((linear ? assignee.name : assignee.displayName) ?? ownerId)] : [],
    ...(typeof priority === "string" ? { priority } : {}),
    created_at: requiredText(linear ? issue.createdAt : fields.created),
    updated_at: requiredText(linear ? issue.updatedAt : fields.updated),
    source_provider: {
      role: "WorkItemProvider", kind: settings.kind, owner: ref.owner, repo: ref.repo, number: ref.number, url,
      node_id: nativeId, state: closed ? "CLOSED" : "OPEN", key, assignee_id: ownerId,
      capabilities: ["issues", "labels", "assignees"],
    },
    board_membership: {
      role: "BoardProvider", kind: settings.kind, owner: ref.owner, project_key: ref.repo, project_item_id: nativeId,
      status: rawStatus, status_id: stateId, position, capabilities: ["status_fields"],
    },
  };
  return { ref, item, mapped, nativeId, stateId, ownerId };
}

function page(settings: TrackerSettings, raw: unknown[]): TrackerPage {
  const warnings: WorkItemProviderWarning[] = [];
  const seen = new Set<string>();
  const items = raw.map((row, index) => {
    const { item, mapped } = normalize(settings, row, index);
    if (seen.has(item.id)) throw new Error("Duplicate tracker issue.");
    seen.add(item.id);
    if (!mapped) warnings.push({ code: "unmapped_status", message: `No lifecycle mapping for ${item.id}.` });
    return item;
  });
  return { items, warnings };
}

function matches(selection: WorkItemSelectionSettings, item: WorkItem) {
  const { issue_state, include_labels, exclude_statuses } = selection.filters;
  return (issue_state === "all" || item.source_provider.state === issue_state.toUpperCase())
    && (!include_labels.length || include_labels.some((label) => item.labels?.includes(label)))
    && !exclude_statuses.includes(item.status!);
}

function providerRoles(settings: TrackerSettings): Pick<TrackerAdapters, "workItems" | "board"> {
  function scopedPage(config: TrackerSettings, rows: unknown) {
    const requested = scope(config);
    const bound = scope(settings);
    if (requested.prefix !== bound.prefix || requested.repo !== bound.repo) throw new Error("Tracker scope mismatch.");
    return page(settings, records(rows));
  }
  return {
    workItems: {
      list(config, raw, options) {
        const { items, warnings } = scopedPage(config, raw);
        const classified = items
          .filter((item) => matches(config.selection, item))
          .map((item) => classifyWorkItem(item, config.selection, options));
        return { items: classified, warnings };
      },
    },
    board: {
      readBoard(config, raw) {
        const { items, warnings } = scopedPage(config, raw);
        // The team/project is itself the board. Every verified issue is a member.
        const ready_queue = items.filter((item) =>
          matches(config.selection, item) && config.selection.filters.ready_statuses.includes(item.status!));
        if (!ready_queue.length) warnings.push({ code: "zero_ready_items", message: "No ready issues on this board page." });
        return { ready_queue, warnings, intake_gaps: [] };
      },
    },
  };
}

/** A separate adapter instance binds a single selected account to a single Project scope. */
export function createTrackerAdapters(config: TrackerSettings, transport: TrackerTransport, claims?: AssignmentProvider): TrackerAdapters {
  const settings = structuredClone(config);
  const { prefix } = scope(settings);
  const transitions = new Map<WorkItemCanonicalStatus, string>();
  for (const [native, status] of Object.entries(settings.status_map)) {
    if (!native.trim() || !workItemStatuses.includes(status) || transitions.has(status)) throw new Error("Tracker status mappings must be unique and canonical.");
    transitions.set(status, native);
  }
  const operations = settings.supported_operations ?? [];
  if (operations.some((operation) => operation !== "comment" && operation !== "status_transition")) throw new Error("Unsupported tracker operation.");
  const observe: TrackerAdapters["observe"] = async ({ work_item_ref, to_status, signal }) => {
    const ref = trackerWorkItemRef(settings, work_item_ref.id);
    if (!ref || ref.id !== work_item_ref.id ||
        (work_item_ref.owner !== undefined && work_item_ref.owner !== ref.owner) ||
        (work_item_ref.repo !== undefined && work_item_ref.repo !== ref.repo) ||
        (work_item_ref.number !== undefined && work_item_ref.number !== ref.number)) {
      return { status: "unsupported", reason: "Reference is outside the configured tracker scope." };
    }
    const desired = to_status && transitions.get(to_status);
    if (to_status !== undefined && (!operations.includes("status_transition") || !desired)) {
      return { status: "unsupported", reason: "Status transition disabled or unmapped." };
    }
    try {
      const row = await readIssue(settings, ref.id.slice(prefix.length), transport, signal);
      if (!row) return { status: "missing", reason: "Issue not found." };
      const { item, mapped, nativeId, stateId } = normalize(settings, row);
      if (item.id !== ref.id) return { status: "unsupported", reason: "Issue identity changed." };
      const target: TrackerTarget = { kind: settings.kind, id: ref.id, native_id: nativeId, state_id: stateId };
      if (desired) {
        if (!mapped) return { status: "unsupported", reason: "No mapping for the current status." };
        target.transition_id = await transitionId(settings, nativeId, desired, transport, signal);
        if (!target.transition_id) return { status: "unsupported", reason: "No unique supported transition." };
      }
      return {
        status: "observed", item, work_item_ref: ref, observed: { status: item.status }, target,
        supported_operations: operations.filter((op) => op !== "status_transition" || mapped !== undefined),
      };
    } catch {
      return { status: "unavailable", reason: "Could not verify the tracker issue." };
    }
  };
  return {
    ...providerRoles(settings),
    assignment: trackerAssignment(settings, `${prefix}${scope(settings).repo}-`,
      (id) => trackerWorkItemRef(settings, id)?.id ?? null,
      async (id) => {
        const result = await observe({ work_item_ref: { id } });
        if (result.status !== "observed") throw new Error("Could not verify the tracker assignee.");
        const assignee = result.item.source_provider.assignee_id;
        return assignee === null ? null : requiredText(assignee);
      }, claims),
    async search(options = {}) {
      try {
        const { rows, nextCursor } = await readPage(settings, transport, options);
        return { ...page(settings, rows), nextCursor };
      } catch {
        throw new Error("Could not verify the tracker search page.");
      }
    },
    observe,
    async mutate(input, context) {
      const request = parseWorkItemMutationRequest(input);
      const { schema_version, operation, work_item_ref } = request;
      const common = { schema_version, operation, work_item_ref };
      if (operation === "field_update" || !operations.includes(operation)) {
        return { ...common, status: "rejected", reason: "Tracker operation disabled or unsupported." };
      }
      const current = await observe({ work_item_ref, to_status: operation === "status_transition" ? request.payload.to_status : undefined });
      if (current.status !== "observed") {
        return { ...common, status: current.status === "unsupported" ? "rejected" : "not_verified", reason: current.reason };
      }
      const { target, observed } = current;
      const conflict = detectMutationConflict(request, observed);
      if (conflict) return { ...common, status: "conflict", conflict };
      if (context?.providerTarget !== undefined) {
        const previous = record(context.providerTarget ?? {});
        if (previous.id !== target.id || previous.kind !== target.kind || previous.native_id !== target.native_id ||
            previous.state_id !== target.state_id || (previous.transition_id !== undefined && previous.transition_id !== target.transition_id)) {
          return { ...common, status: "rejected", reason: "Reviewed tracker target changed." };
        }
      }
      return { ...common, status: "rendered", advisory: true, target, request: renderRequest(settings, target, request) };
    },
  };
}
