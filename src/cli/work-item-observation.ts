import { workItemStatuses, type WorkItem } from "../lib/work-item-vocabulary.js";
import type {
  WorkItemCanonicalStatus,
  WorkItemMutationBase,
  WorkItemMutationOperation,
  WorkItemMutationRef,
} from "../lib/work-item-mutations.js";
import type { EffectiveBacklogProviderSettings } from "./provider-interfaces.js";
import type { GithubMutationTarget } from "./work-item-mutation-provider.js";
import { configuredRepos, githubLabelStatus, statusKey } from "./pull-work-provider.js";
import { readGithubObservation, type GithubObservationReader } from "./github-observation-reader.js";

/** Fresh provider facts and coordinates for one item, independent of queue eligibility. */
export type WorkItemObservation<Target> =
  | {
    status: "observed";
    item: WorkItem;
    work_item_ref: WorkItemMutationRef;
    observed: WorkItemMutationBase;
    target: Target;
    supported_operations: WorkItemMutationOperation[];
  }
  | { status: "missing" | "unavailable" | "unsupported"; reason: string };

export interface GithubWorkItemObservationInput {
  settings: EffectiveBacklogProviderSettings;
  work_item_ref: WorkItemMutationRef;
  /** Supply for a transition so a Projects v2 target includes the selected option. */
  to_status?: WorkItemCanonicalStatus;
  signal?: AbortSignal;
}

type Observation = WorkItemObservation<GithubMutationTarget>;
type Failure = Exclude<Observation, { status: "observed" }>;
type GithubRef = Required<WorkItemMutationRef>;
const unavailable: Failure = { status: "unavailable", reason: "The GitHub issue or its status could not be verified." };
const unsupported = (reason: string): Failure => ({ status: "unsupported", reason });

function record(input: unknown): Record<string, unknown> | undefined {
  if (input && typeof input === "object" && !Array.isArray(input)) return input as Record<string, unknown>;
}

function text(value: unknown): value is string {
  return typeof value === "string" && !!value.trim() && value.trim() === value;
}

function isCanonical(status: unknown): status is WorkItemCanonicalStatus {
  return workItemStatuses.some((entry) => entry === status);
}

function resolveRef(settings: EffectiveBacklogProviderSettings, ref: WorkItemMutationRef): GithubRef | undefined {
  const provider = settings?.work_item_provider;
  if (provider?.kind !== "github" || provider.role !== "WorkItemProvider" || !provider.capabilities?.includes("issues")) return;
  const match = typeof ref?.id === "string" && /^github:([a-zA-Z0-9_-]+)\/([a-zA-Z0-9_.-]+)#([1-9][0-9]*)$/.exec(ref.id);
  if (!match || /^\.+$/.test(match[2])) return;
  const [, owner, repo, digits] = match;
  const number = Number(digits);
  if (!Number.isSafeInteger(number)
    || (ref.owner !== undefined && ref.owner.toLowerCase() !== owner.toLowerCase())
    || (ref.repo !== undefined && ref.repo.toLowerCase() !== repo.toLowerCase())
    || (ref.number !== undefined && ref.number !== number)) return;
  const allowed = configuredRepos({ ...settings }).some((candidate) =>
    candidate.owner.toLowerCase() === owner.toLowerCase() && candidate.name.toLowerCase() === repo.toLowerCase());
  return allowed ? { id: ref.id, owner, repo, number } : undefined;
}

// Anchor the membership read to the immutable node obtained by exact REST lookup.
// The field value alone cannot identify a transition's destination option.
const PROJECT_QUERY = `
query WorkItemStatus($id: ID!) {
  node(id: $id) {
    ... on Issue {
      id url number
      projectItems(first: 100) {
        pageInfo { hasNextPage }
        nodes {
          id isArchived
          project {
            id number
            owner { ... on Organization { login } ... on User { login } }
            field(name: "Status") {
              ... on ProjectV2SingleSelectField { id name options { id name } }
            }
          }
          fieldValueByName(name: "Status") {
            ... on ProjectV2ItemFieldSingleSelectValue {
              optionId name
              field { ... on ProjectV2SingleSelectField { id } }
            }
          }
        }
      }
    }
  }
}`;

interface StatusSurface {
  status: string | null;
  projectField?: GithubMutationTarget["project_field"];
  raw?: string;
}

function projectStatus(
  response: unknown, issue: Record<string, unknown>, input: Pick<GithubWorkItemObservationInput, "settings" | "to_status">,
): StatusSurface | Failure {
  const provider = input.settings.board_provider;
  const owner = provider.board.owner ?? provider.repo.owner;
  const root = record(response);
  const node = record(record(root?.data)?.node);
  const items = record(node?.projectItems);
  // Refuse partial reads and any transfer/replacement between REST and GraphQL.
  if (root?.errors || !node || node.id !== issue.node_id || node.number !== issue.number
    || node.url !== issue.html_url || record(items?.pageInfo)?.hasNextPage !== false || !Array.isArray(items?.nodes)) return unavailable;
  const matches = items.nodes.filter((item) => {
    const project = record(record(item)?.project);
    const login = record(project?.owner)?.login;
    return text(login) && login.toLowerCase() === owner.toLowerCase() && project?.number === provider.board.number;
  });
  if (matches.length !== 1) return unsupported("Expected one membership in the configured GitHub project.");
  const member = record(matches[0]);
  const project = record(member?.project);
  const field = record(project?.field);
  const value = record(member?.fieldValueByName);
  if (!member || !text(member.id) || !text(project?.id)) return unavailable;
  if (member.isArchived !== false || !text(field?.id) || field.name !== "Status" || !Array.isArray(field.options)) {
    return unsupported("An active project item with a single-select Status field is required.");
  }
  if (!text(value?.name) || !text(value.optionId) || record(value.field)?.id !== field.id) return unavailable;
  const options = field.options.map(record);
  if (options.some((option) => !text(option?.id) || !text(option.name))
    || new Set(options.map((option) => option?.id)).size !== options.length
    || !options.some((option) => option?.id === value.optionId && option?.name === value.name)) return unavailable;
  const desired = input.to_status;
  const destinations = desired ? options.filter((option) => statusKey(option?.name) === desired) : [];
  if (desired && destinations.length !== 1) return unsupported("The requested status has no unique project option.");
  const optionId = destinations[0]?.id;
  return {
    status: statusKey(value.name),
    raw: value.name,
    projectField: {
      project_id: project.id, item_id: member.id, field_id: field.id,
      ...(text(optionId) ? { option_id: optionId, to_status: desired } : {}),
    },
  };
}

function validateIssue(issue: Record<string, unknown> | undefined, ref: GithubRef): WorkItem | Failure {
  if (issue?.status === "404") return { status: "missing", reason: "GitHub returned 404 for the issue." };
  if (issue?.pull_request !== undefined) return unsupported("The GitHub item is a pull request.");
  const url = `https://github.com/${ref.owner}/${ref.repo}/issues/${ref.number}`;
  if (!issue || !text(issue.html_url) || issue.html_url.toLowerCase() !== url.toLowerCase()
    || issue.number !== ref.number || !text(issue.node_id) || typeof issue.title !== "string"
    || (issue.state !== "open" && issue.state !== "closed") || !Array.isArray(issue.labels)) return unavailable;
  const labels: string[] = [];
  for (const entry of issue.labels) {
    const name = record(entry)?.name;
    if (!text(name)) return unavailable;
    labels.push(name);
  }
  return {
    id: ref.id, title: issue.title, labels,
    body: typeof issue.body === "string" ? issue.body : "",
    status: issue.state === "closed" ? "done" : "todo",
    source_provider: {
      role: "WorkItemProvider", kind: "github", owner: ref.owner, repo: ref.repo,
      number: ref.number, node_id: issue.node_id, state: issue.state.toUpperCase(), url: issue.html_url,
    },
    ...(text(issue.updated_at) ? { updated_at: issue.updated_at } : {}),
  };
}

/**
 * Read only. The result describes the observed status and configured policy, not
 * permission to write. Re-observe with the intended to_status before rendering.
 */
export async function observeGithubWorkItem(
  input: GithubWorkItemObservationInput,
  read: GithubObservationReader = readGithubObservation,
): Promise<Observation> {
  try {
    const { signal, to_status } = input;
    const settings = structuredClone(input.settings);
    const ref = resolveRef(settings, input.work_item_ref);
    if (!ref) return unsupported("Expected a GitHub issue in a configured repository.");
    const policy = settings.mutation_policy;
    const operations = policy?.supported_operations ?? [];
    const viaBoard = policy?.status_transition_target === "board_status_field";
    const board = settings.board_provider;
    if (policy && (policy.conflict_policy !== "provider_wins_with_staleness_detection"
      || !Array.isArray(operations) || (policy.status_transition_target !== undefined && !viaBoard && policy.status_transition_target !== "labels"))) {
      return unsupported("Unsupported GitHub mutation policy.");
    }
    if (viaBoard && (board?.kind !== "github" || board.role !== "BoardProvider" || board.board?.type !== "github_project"
      || !Number.isSafeInteger(board.board.number) || board.board.number <= 0 || !text(board.board.owner ?? board.repo?.owner))) {
      return unsupported("Expected a configured GitHub project.");
    }
    const transitions = operations.includes("status_transition")
      && (viaBoard ? board.capabilities.includes("status_fields") : settings.work_item_provider.capabilities.includes("labels"));
    if (to_status !== undefined && (!isCanonical(to_status) || !transitions)) return unsupported("This status transition is not configured.");
    if (signal?.aborted) return unavailable;
    const issue = record(await read({ method: "GET", path: `repos/${ref.owner}/${ref.repo}/issues/${ref.number}`, signal }));
    const item = validateIssue(issue, ref);
    if (!("id" in item)) return item;
    if (!issue || signal?.aborted) return unavailable;
    const nodeId = item.source_provider.node_id;
    if (!nodeId || !item.labels) return unavailable;
    const surface = viaBoard
      ? projectStatus(await read({ method: "POST", query: PROJECT_QUERY, variables: { id: nodeId }, signal }), issue, { settings, to_status })
      : { status: githubLabelStatus(item.labels) };
    if ("reason" in surface) return surface;
    if (signal?.aborted) return unavailable;
    item.source_provider.capabilities = settings.work_item_provider.capabilities;
    const supported_operations: WorkItemMutationOperation[] = [];
    if (operations.includes("comment") && settings.work_item_provider.capabilities.includes("comments")) supported_operations.push("comment");
    if (transitions && isCanonical(surface.status)) supported_operations.push("status_transition");
    if (to_status && !isCanonical(surface.status)) return unsupported("No unambiguous, canonical current status on the configured surface.");
    if (surface.status !== null) item.status = surface.status;
    if (surface.projectField) {
      item.board_membership = {
        role: board.role, kind: board.kind, board: board.board, status: surface.raw,
        project_item_id: surface.projectField.item_id, capabilities: board.capabilities,
      };
    }
    return {
      status: "observed", item, work_item_ref: ref, supported_operations,
      // The issue's open/closed fallback is presentation only. Never invent a status label to remove.
      observed: surface.status === null ? {} : { status: surface.status },
      target: {
        repo: { owner: ref.owner, name: ref.repo }, number: ref.number,
        ...(surface.projectField ? { project_field: surface.projectField } : {}),
      },
    };
  } catch {
    return unavailable;
  }
}
