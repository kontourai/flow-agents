/** Interpret a reply to one host-executed request. No I/O, retries or execution authority. */
import type { TrackerMutationResult, TrackerTransport } from "./tracker-adapters.js";
import { record, requiredText } from "./tracker-protocol.js";

export type TrackerMutationOutcome =
  | { status: "succeeded"; commentId?: string }
  | { status: "rejected" }
  | { status: "ambiguous" };

type Response = Awaited<ReturnType<TrackerTransport>>;

function linearReceipt(rendered: TrackerMutationResult, response: Response): TrackerMutationOutcome {
  const { request, target, operation } = rendered;
  if (!target || request?.url !== "https://api.linear.app/graphql") return { status: "ambiguous" };
  const variables = record(request.body?.variables);
  const input = record(variables.input);
  const comment = operation === "comment";
  if (comment ? input.issueId !== target.native_id :
    variables.id !== target.native_id || !target.transition_id || input.stateId !== target.transition_id) {
    return { status: "ambiguous" };
  }
  const body = record(response.body);
  if (body.errors !== undefined && (!Array.isArray(body.errors) || body.errors.length > 0)) return { status: "ambiguous" };
  const data = record(body.data);
  const result = record(comment ? data.commentCreate : data.issueUpdate);
  if (response.status !== 200 || result.success !== true) return { status: "ambiguous" };
  const object = comment ? record(result.comment) : result;
  const issue = record(object.issue);
  if (issue.id !== target.native_id) return { status: "ambiguous" };
  if (comment) return { status: "succeeded", commentId: requiredText(object.id) };
  return record(issue.state).id === target.transition_id ? { status: "succeeded" } : { status: "ambiguous" };
}

function jiraReceipt(rendered: TrackerMutationResult, response: Response): TrackerMutationOutcome {
  const { request, target, operation, work_item_ref: ref } = rendered;
  const comment = operation === "comment";
  const site = /^jira:([a-z0-9-]+\.atlassian\.net)\//.exec(ref.id)?.[1];
  if (!target || !request || !site || (ref.owner !== undefined && ref.owner !== site) ||
      !/^\d+$/.test(target.native_id)) return { status: "ambiguous" };
  const issue = `https://${site}/rest/api/3/issue/${target.native_id}`;
  if (request.url !== issue + (comment ? "/comment" : "/transitions")) return { status: "ambiguous" };
  if (comment) {
    const body = record(response.body);
    if (body.errors !== undefined || body.errorMessages !== undefined) return { status: "ambiguous" };
    const id = requiredText(body.id);
    if (response.status === 201 && /^\d+$/.test(id) && body.self === `${issue}/comment/${id}`) {
      return { status: "succeeded", commentId: id };
    }
  } else if (response.status === 204 && response.body == null && target.transition_id &&
      record(request.body?.transition).id === target.transition_id) {
    return { status: "succeeded" };
  }
  return { status: "ambiguous" };
}

/** Only a definite refusal is eligible for a fresh review. Reconcile ambiguous replies before retrying. */
export function classifyTrackerMutation(rendered: TrackerMutationResult, response: Response | undefined): TrackerMutationOutcome {
  try {
    const { status, operation, request, target, advisory, work_item_ref: ref } = rendered;
    if (!response || status !== "rendered" || advisory !== true || request?.method !== "POST" ||
        !target?.native_id || target.id !== ref.id || !ref.id.startsWith(target.kind + ":") ||
        (operation !== "comment" && operation !== "status_transition")) return { status: "ambiguous" };

    // A timeout, gateway error or partial GraphQL result may follow a committed write.
    if ([401, 403, 413].includes(response.status)) return { status: "rejected" };
    if (target.kind === "linear") return linearReceipt(rendered, response);
    if (target.kind === "jira") {
      if ([400, 404, 409, 422].includes(response.status)) return { status: "rejected" };
      return jiraReceipt(rendered, response);
    }
    return { status: "ambiguous" };
  } catch {
    return { status: "ambiguous" };
  }
}
