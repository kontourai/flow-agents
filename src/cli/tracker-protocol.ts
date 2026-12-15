/** Native reads and advisory request rendering. Only reads use the host's transport. */
import type { WorkItemMutationRequest } from "../lib/work-item-mutations.js";
import { renderCommentBody } from "./work-item-mutation-provider.js";
import type { TrackerRequest, TrackerSearchOptions, TrackerSettings, TrackerTarget, TrackerTransport } from "./tracker-adapters.js";

type JsonObject = Record<string, unknown>;

export function record(value: unknown): JsonObject {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Expected a tracker record.");
  return value as JsonObject;
}

export function requiredText(value: unknown): string {
  if (typeof value !== "string" || !value.trim()) throw new Error("Missing tracker field.");
  return value;
}

export function records(value: unknown): JsonObject[] {
  if (!Array.isArray(value)) throw new Error("Missing tracker results.");
  return value.map(record);
}

function linearRequest(query: string, variables: JsonObject): TrackerRequest {
  return { url: "https://api.linear.app/graphql", method: "POST", body: { query, variables } };
}

function jiraBase(site: string): string {
  return `https://${site}/rest/api/3`;
}

const linearFields = `
  id identifier title description url updatedAt createdAt priorityLabel
  team { key }
  state { id name type }
  assignee { id name }
  labels(first: 100) { nodes { name } pageInfo { hasNextPage } }
`;
const jiraFields = ["project", "summary", "description", "created", "updated", "status", "labels", "assignee", "priority"];

/** A missing result is distinct from an error or a partial GraphQL response. */
async function read(
  transport: TrackerTransport,
  request: TrackerRequest,
  signal?: AbortSignal,
  allowMissing = false,
): Promise<JsonObject | null> {
  signal?.throwIfAborted();
  const response = await transport(request, signal);
  signal?.throwIfAborted();
  if (allowMissing && response.status === 404 && request.method === "GET") return null;
  if (response.status !== 200) throw new Error("Tracker request failed.");
  const data = record(response.body);
  if (data.errors !== undefined) {
    const errors = records(data.errors);
    if (allowMissing && errors.length === 1 && ["NOT_FOUND", "ENTITY_NOT_FOUND"].includes(String(record(errors[0].extensions).code))) {
      return null;
    }
    if (errors.length) throw new Error("Incomplete tracker read.");
  }
  return data;
}

function linearWorkspace(body: JsonObject, workspace: string) {
  const data = record(body.data);
  if (record(data.organization).urlKey !== workspace) throw new Error("Unexpected Linear workspace.");
  return data;
}

export async function readAccount(settings: TrackerSettings, transport: TrackerTransport, signal?: AbortSignal) {
  if (settings.kind === "linear") {
    const request = linearRequest(`query TrackerAccount {
      organization { urlKey }
      viewer { id name active app }
    }`, {});
    const data = linearWorkspace(record(await read(transport, request, signal)), settings.workspace);
    const viewer = record(data.viewer);
    if (viewer.active !== true || viewer.app !== false) throw new Error("Expected an active person.");
    return { id: requiredText(viewer.id), name: requiredText(viewer.name) };
  }
  const base = jiraBase(settings.site);
  const user = record(await read(transport, { method: "GET", url: `${base}/myself` }, signal));
  const id = requiredText(user.accountId);
  const self = new URL(requiredText(user.self));
  if (user.active !== true || user.accountType !== "atlassian" || self.origin + self.pathname !== `${base}/user` ||
      self.username || self.password || self.hash || self.searchParams.getAll("accountId").length !== 1 ||
      self.searchParams.get("accountId") !== id) throw new Error("Unexpected Jira account.");
  return { id, name: requiredText(user.displayName) };
}

export async function readIssue(
  settings: TrackerSettings, key: string, transport: TrackerTransport, signal?: AbortSignal,
): Promise<JsonObject | null> {
  if (settings.kind === "linear") {
    const request = linearRequest(`query TrackerIssue($id: String!) {
      organization { urlKey }
      issue(id: $id) { ${linearFields} }
    }`, { id: key });
    const body = await read(transport, request, signal, true);
    return body && record(linearWorkspace(body, settings.workspace).issue);
  }
  return read(transport, { method: "GET", url: `${jiraBase(settings.site)}/issue/${key}?fields=${jiraFields.join(",")}` }, signal, true);
}

export async function readPage(settings: TrackerSettings, transport: TrackerTransport, options: TrackerSearchOptions) {
  const { query = "", cursor, first = 20, signal } = options;
  if (!Number.isInteger(first) || first < 1 || first > 50 || typeof query !== "string" || query.length > 160 ||
      (cursor !== undefined && (typeof cursor !== "string" || !cursor || cursor.length > 8192))) throw new Error("Invalid search parameters.");
  let rows: JsonObject[];
  let nextCursor: string | undefined;
  if (settings.kind === "linear") {
    const request = linearRequest(`query TrackerIssues($filter: IssueFilter!, $first: Int!, $after: String) {
      organization { urlKey }
      issues(filter: $filter, first: $first, after: $after) {
        nodes { ${linearFields} }
        pageInfo { hasNextPage endCursor }
      }
    }`, {
      filter: { team: { key: { eq: settings.team } }, ...(query ? { title: { containsIgnoreCase: query } } : {}) },
      first, after: cursor ?? null,
    });
    const data = linearWorkspace(record(await read(transport, request, signal)), settings.workspace);
    const issues = record(data.issues);
    rows = records(issues.nodes);
    const page = record(issues.pageInfo);
    if (typeof page.hasNextPage !== "boolean") throw new Error("Missing Linear page information.");
    if (page.hasNextPage) nextCursor = requiredText(page.endCursor);
  } else {
    // Jira's enhanced search API accepts JQL. Never pass a caller-provided expression.
    if (/[^\p{Letter}\p{Number} _-]/u.test(query)) throw new Error("Use words for Jira search.");
    const jql = `project = "${settings.project}"` + (query ? ` AND summary ~ "${query}"` : "") + " ORDER BY priority DESC, key ASC";
    const body = record(await read(transport, {
      method: "POST", url: `${jiraBase(settings.site)}/search/jql`,
      body: { jql, fields: jiraFields, maxResults: first, ...(cursor ? { nextPageToken: cursor } : {}) },
    }, signal));
    rows = records(body.issues);
    if (body.isLast === false || body.nextPageToken != null) nextCursor = requiredText(body.nextPageToken);
  }
  if (rows.length > first || (nextCursor && nextCursor === cursor)) throw new Error("Invalid tracker page.");
  return { rows, nextCursor };
}

/** Jira transitions are per-issue actions, not status IDs. A screen may require extra form data. */
export async function transitionId(
  settings: TrackerSettings, nativeId: string, stateId: string, transport: TrackerTransport, signal?: AbortSignal,
): Promise<string | undefined> {
  if (settings.kind === "linear") {
    const query = `query TrackerState($id: String!) {
      organization { urlKey }
      workflowState(id: $id) { id team { key } }
    }`;
    const data = linearWorkspace(record(await read(transport, linearRequest(query, { id: stateId }), signal)), settings.workspace);
    const state = record(data.workflowState);
    return state.id === stateId && record(state.team).key === settings.team ? stateId : undefined;
  }
  const response = record(await read(transport, {
    method: "GET", url: `${jiraBase(settings.site)}/issue/${nativeId}/transitions`,
  }, signal));
  const matches = records(response.transitions).filter((t) => record(t.to).id === stateId && !t.hasScreen && t.isAvailable !== false);
  return matches.length === 1 ? requiredText(matches[0].id) : undefined;
}

export function renderRequest(
  settings: TrackerSettings, target: TrackerTarget, request: Exclude<WorkItemMutationRequest, { operation: "field_update" }>,
): TrackerRequest {
  const id = target.native_id;
  if (request.operation === "comment") {
    const body = renderCommentBody(request.payload);
    if (settings.kind === "linear") {
      return linearRequest("mutation TrackerComment($input: CommentCreateInput!) { commentCreate(input: $input) { success comment { id issue { id } } } }",
        { input: { issueId: id, body } });
    }
    const content = body.split(/\r\n?|\n/).map((text) => ({ type: "paragraph", content: text ? [{ type: "text", text }] : [] }));
    return { method: "POST", url: `${jiraBase(settings.site)}/issue/${id}/comment`, body: { body: { version: 1, type: "doc", content } } };
  }
  const transition = requiredText(target.transition_id);
  if (settings.kind === "linear") {
    return linearRequest("mutation TrackerStatus($id: String!, $input: IssueUpdateInput!) { issueUpdate(id: $id, input: $input) { success issue { id state { id } } } }",
      { id, input: { stateId: transition } });
  }
  return { method: "POST", url: `${jiraBase(settings.site)}/issue/${id}/transitions`, body: { transition: { id: transition } } };
}
