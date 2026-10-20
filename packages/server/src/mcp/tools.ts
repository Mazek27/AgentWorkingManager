import {
  AcquireLeaseInputSchema,
  AddCommentInput,
  AddCriteriaInput,
  AddLinksInput,
  AddNoteInput,
  AddSubtasksInput,
  type Agent,
  AskHumanInput,
  AttachDocumentMcpInput,
  AWM_PROTOCOL_VERSION,
  ClaimTaskInput,
  CloneTaskInput,
  CompleteSprintInput,
  CreateTaskInput,
  CreateTasksInput,
  CreateTasksItem,
  type Criterion,
  CriterionText,
  DECISION_TITLE_MAX,
  DecisionStatusSchema,
  DefineFieldInput,
  DOCUMENT_GET_MAX_CHARS,
  DOCUMENT_MCP_MAX_CHARS,
  DOCUMENT_VERSIONS_KEPT,
  type DocumentChunk,
  DocumentName,
  type DodCheck,
  dodSummary,
  EditCommentInput,
  ESTIMATE_SIZE_MINUTES,
  ESTIMATE_SIZES,
  formatMinutes,
  GetDocumentMcpInput,
  isChoiceFieldType,
  isDodStatus,
  LabelName,
  LEASE_TTL_DEFAULT_SECONDS,
  LEASE_TTL_MAX_SECONDS,
  LEASE_TTL_MIN_SECONDS,
  LEASE_WAIT_MAX_SECONDS,
  LinkTasksInput,
  ListCommentsQuery,
  ListReservationsInputSchema,
  ListTasksInput,
  MAX_BULK_TASKS,
  MAX_RELATION_TARGETS,
  MarkMessagesReadInput,
  MESSAGE_TEXT_MAX,
  MilestoneName,
  PostMessageInput,
  PROJECT_NOTES_MAX,
  PROJECT_NOTES_SHORT_MAX,
  ProposeDecisionInput,
  type Question,
  READ_MESSAGES_DEFAULT_LIMIT,
  READ_MESSAGES_MAX_LIMIT,
  ReadMessagesInput,
  RegisterAgentInput,
  ReleaseLeaseInputSchema,
  ReleaseReservationInputSchema,
  ReleaseTaskInput,
  RenewLeaseInputSchema,
  ReserveNumberInputSchema,
  RestoreTaskInput,
  ReviewFindingKindSchema,
  type Schedule,
  ScheduleName,
  SEARCH_KINDS,
  SearchQuery,
  SetFieldValueInput,
  SetLabelInput,
  SetMilestoneInput,
  SetProjectNotesInput,
  SetScheduleInput,
  SetSprintInput,
  SetTemplateInput,
  SprintCarryOverSchema,
  SprintName,
  SprintRef,
  STATUSES,
  SyncSubtasksInput,
  splitAgentCredential,
  type TaskDetail,
  type TaskRef,
  TaskRelationKindSchema,
  TEMPLATE_STEPS_MAX,
  TemplateName,
  UnlinkTasksInput,
  UpdateCriterionInput,
  UpdateSubtaskInput,
  UpdateTaskInput,
  VoteDecisionInput,
  WAIT_FOR_ANSWER_DEFAULT_SEC,
  WAIT_FOR_ANSWER_MAX_SEC,
  WaitForAnswerInput,
} from '@awm/shared';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import { ConflictError, ForbiddenError, InvalidInputError, NotFoundError, UpstreamError } from '../errors.js';
import {
  currentAgentRequest,
  type PresentedAgentCredential,
  runWithAgentRequest,
} from '../services/agent-credentials.js';
import type { AccessKind } from '../services/index.js';
import { daysLeftUtc, registerAgentResult, type Services } from '../services/index.js';
import { modelWarning, unmodelled } from '../services/model-warning.js';
import { runAsUser } from '../services/request-user.js';
import { RECALL_CONTEXT_CHARS, relatedFor, toRecallHits } from './related.js';
import {
  lean,
  leanCriterion,
  listItem,
  MCP_LIST_DESCRIPTION_CHARS,
  MCP_TASK_ACTIVITY_LIMIT,
  MCP_TASK_NOTE_ENTRIES_LIMIT,
  MCP_TASK_QUESTIONS_LIMIT,
  taskResult,
  trim,
} from './results.js';
import type { McpServerOptions } from './server.js';

/** Added to the update_task result when a task is set done without any handoff summary. */
export const HANDOFF_HINT = 'Task done without a handoff. Call update_task with summary {changed, files, remaining}.';
/** The same for a task sent to review (CONTRACT "Review gate"): the human reviewer reads the handoff. */
export const REVIEW_HANDOFF_HINT =
  'Task in review without a handoff. Call update_task with summary {changed, files, remaining}; the reviewer reads it.';
/**
 * Added to the update_task result when a done task's DoD check has unconfirmed items (never blocks), e.g.
 * `2/4 DoD items unconfirmed: Tests pass; Docs updated. ...`.
 */
export function dodWarning(check: DodCheck | null): string | undefined {
  const s = dodSummary(check);
  if (!s || s.missing.length === 0) return undefined;
  return (
    `${s.missing.length}/${s.total} DoD items unconfirmed: ${s.missing.join('; ')}. ` +
    'Verify them and call update_task with dodConfirmed (all verified ids), or explain in add_note.'
  );
}

/** Clip a criterion text for the criteriaWarning. */
const clipCriterion = (t: string): string => (t.length > 80 ? `${t.slice(0, 79)}…` : t);
/**
 * Added to the update_task result when a task is set done / in_review with unticked acceptance criteria (never
 * blocks), e.g. `2/5 acceptance criteria not ticked: A; B. Verify them and tick them with update_criterion, or explain in add_note.`
 * Texts are clipped to 80 chars, at most 5 listed (`; +N more`).
 */
export function criteriaWarning(criteria: Pick<Criterion, 'text' | 'done'>[]): string | undefined {
  const open = criteria.filter((c) => !c.done);
  if (open.length === 0) return undefined;
  const listed = open
    .slice(0, 5)
    .map((c) => clipCriterion(c.text))
    .join('; ');
  const more = open.length > 5 ? `; +${open.length - 5} more` : '';
  return (
    `${open.length}/${criteria.length} acceptance criteria not ticked: ${listed}${more}. ` +
    'Verify them and tick them with update_criterion, or explain in add_note.'
  );
}

/**
 * Added to the update_task result when an epic (a task with child tasks) is set done / in_review while children are
 * still open (never blocks), e.g. `2 child task(s) still open: #a 'T' (todo), #b 'U' (in_progress); the epic is done anyway.`
 * Lists at most 5. Undefined when none is open.
 */
export function childrenWarning(open: TaskRef[]): string | undefined {
  if (open.length === 0) return undefined;
  const shown = open.slice(0, 5).map((c) => `#${c.id} '${c.title}' (${c.status})`);
  const more = open.length > shown.length ? `, +${open.length - shown.length} more` : '';
  return `${open.length} child task(s) still open: ${shown.join(', ')}${more}; the epic is done anyway.`;
}
/** Titles of the create-input steps without a `model`. */
const Id = z.string().min(1);
/**
 * Formatting rule for free text agents write and the UI renders as Markdown (task description/notes,
 * subtask notes, add_note, handoff summary, release note). Same rule as the protocol text (CONTRACT "Notes semantics").
 */
export const MARKDOWN_TEXT =
  'Markdown (GFM): short paragraphs, "-" lists for enumerations, backticks for paths/commands/ids/SHAs, ' +
  'fenced code blocks for multi-line code/output.';
/** create_task / create_tasks `priority` (CONTRACT "Priority and WIP limit"). */
const PRIORITY_TEXT = "'p0' urgent | 'p1' high | 'p2' normal (default) | 'p3' low.";
/** create_task / create_tasks `labels` (CONTRACT "Labels"). */
const LABELS_TEXT =
  'Label names (case-insensitive; register_agent labels / list_labels); an unknown name fails listing the valid ones.';
const LABEL_IDS_TEXT = 'Label ids (UI use); prefer labels by name.';
/** create_task / create_tasks / update_task `fields` (CONTRACT "Custom fields"). */
const FIELDS_TEXT =
  'Custom field values by field name (list_fields / register_agent fields): text, number, YYYY-MM-DD, option name, ' +
  '[option names], true/false; null clears; only the named fields change.';
/** `dueDate` of tasks (CONTRACT "Due dates"). */
const DUE_DATE_TEXT = 'Due date, a calendar date YYYY-MM-DD.';
/** `estimate` of tasks and subtasks (CONTRACT "Estimates and actual time"). */
const ESTIMATE_TEXT = `Estimate: 'S' | 'M' | 'L' | 'XL' (${ESTIMATE_SIZES.map((s) => `${s} ~${formatMinutes(ESTIMATE_SIZE_MINUTES[s])}`).join(', ')}) or minutes as a number.`;
/** create_task / create_tasks `subtasks`. */
const MODEL_TEXT =
  "Model that executes the step: 'haiku' mechanical, 'sonnet' regular implementation, 'opus' risky / cross-cutting.";
const SUBTASKS_TEXT =
  'Planned steps, in order: titles, or {title, estimate, model}. ' +
  `${MODEL_TEXT} Steps without a model get a modelWarning in the result.`;
/** create_task / create_tasks `criteria` (CONTRACT "Acceptance criteria"). */
const CRITERIA_TEXT = 'Acceptance criteria: observable conditions for done, created unticked (max 50, 500 chars each).';
const RELATED_TEXT =
  'related (optional): up to 5 earlier tasks, handoffs, decisions or project notes similar to this task (same shape as recall hits); read them before planning.';
const agentIdField = {
  agentId: Id.optional().describe('Your agentId from register_agent. Always pass it.'),
};

const ok = (data: Record<string, unknown>): CallToolResult => ({
  content: [{ type: 'text', text: JSON.stringify(data) }],
  structuredContent: data,
});

const fail = (message: string): CallToolResult => ({ isError: true, content: [{ type: 'text', text: message }] });

/** Turns domain/validation errors into `isError` results; rethrows anything else (JSON-RPC error). */
const toFailure = (err: unknown): CallToolResult => {
  if (
    err instanceof NotFoundError ||
    err instanceof ConflictError ||
    err instanceof ForbiddenError ||
    err instanceof InvalidInputError ||
    err instanceof UpstreamError
  ) {
    return fail(err.message);
  }
  if (err instanceof z.ZodError) return fail(`Invalid input:\n${z.prettifyError(err)}`);
  throw err;
};

/** Runs a tool body, turning domain/validation errors into `isError` results instead of JSON-RPC errors. */
function run(fn: () => Record<string, unknown>): CallToolResult {
  try {
    return ok(fn());
  } catch (err) {
    return toFailure(err);
  }
}

/** Async twin of `run`, for long-polling tools (wait_for_answer). */
async function runAsync(fn: () => Promise<Record<string, unknown>>): Promise<CallToolResult> {
  try {
    return ok(await fn());
  } catch (err) {
    return toFailure(err);
  }
}

/** MCP calls always act as an agent (`via: 'mcp'`), with or without agentId (CONTRACT "Review gate"). */
const actorOf = (agentId: string | undefined) => ({ via: 'mcp' as const, ...(agentId ? { agentId } : {}) });

const questionResult = (q: Question) => ({ questionId: q.id, taskId: q.taskId, status: q.status });

const scheduleResult = (s: Schedule) => ({
  name: s.name,
  cron: s.cron,
  timezone: s.timezone,
  title: s.title,
  description: s.description,
  template: s.template,
  milestone: s.milestone,
  labels: s.labels,
  enabled: s.enabled,
  nextRunAt: s.nextRunAt,
  lastRunAt: s.lastRunAt,
  lastTaskId: s.lastTaskId,
  consecutiveFailures: s.consecutiveFailures,
  lastError: s.lastError,
});

/** Arg name -> the access kind of the id it carries. */
const ARG_KINDS: Record<string, AccessKind> = {
  projectId: 'project',
  taskId: 'task',
  subtaskId: 'subtask',
  criterionId: 'criterion',
  questionId: 'question',
  documentId: 'document',
  commentId: 'comment',
  agentId: 'agent',
};

/** Throws NotFoundError when any id argument names a resource of a project the request's user cannot see. */
function guardArgs(services: Services, args: unknown): void {
  if (!args || typeof args !== 'object') return;
  for (const [key, kind] of Object.entries(ARG_KINDS)) {
    const value = (args as Record<string, unknown>)[key];
    if (typeof value === 'string' && value) services.access.assertResource(kind, value);
  }
}

const projectIdField = { projectId: Id.describe('Your projectId from register_agent.') };

/** `agentControl` of an MCP result (CONTRACT "Agent pause and stop"): only for a paused or stopping agent. */
export type McpAgentControl =
  | { stopRequested: true; stopReason: string | null }
  | { paused: true; pauseReason: string | null; pausedBy: string | null };

/** The `agentControl` field for `agent`, or undefined when it is neither paused nor asked to stop (stop wins). */
export function agentControlField(agent: Agent | null): McpAgentControl | undefined {
  if (!agent) return undefined;
  if (agent.stopRequestedAt) return { stopRequested: true, stopReason: agent.stopReason };
  if (agent.pausedAt) return { paused: true, pauseReason: agent.pauseReason, pausedBy: agent.pausedBy };
  return undefined;
}

/** The first text line of a result that carries `agentControl`. */
export function agentControlLine(control: McpAgentControl): string {
  if ('stopRequested' in control) {
    return (
      `AWM: a human asked you to STOP${control.stopReason ? ` (${control.stopReason})` : ''}. ` +
      'Record your state (update_subtask / add_note), release_task with a note, start nothing new and end your turn.'
    );
  }
  return (
    `AWM: you are PAUSED${control.pausedBy ? ` by ${control.pausedBy}` : ''}${control.pauseReason ? ` (${control.pauseReason})` : ''}. ` +
    'Finish this call, start no new work and claim nothing; tell the user and wait until a human resumes you.'
  );
}

/**
 * Adds `agentControl` to `result`: a first text block with the notice, and on a success the field in
 * structuredContent (the JSON text block that mirrors it is rewritten to match).
 */
function withAgentControl(result: CallToolResult, control: McpAgentControl): CallToolResult {
  const notice = { type: 'text' as const, text: agentControlLine(control) };
  if (!result.structuredContent) return { ...result, content: [notice, ...result.content] };
  const structuredContent = { ...result.structuredContent, agentControl: control };
  return { ...result, content: [notice, { type: 'text', text: JSON.stringify(structuredContent) }], structuredContent };
}

/** Agent id arguments that only name another agent: a compound credential there is stripped, never verified or stored. */
const TARGET_AGENT_ARGS = ['toAgentId', 'assignedAgentId'] as const;

/**
 * Strips compound agent credentials (`<agentId>.<secret>`, CONTRACT "Agent credentials") from a tool's arguments:
 * `agentId` becomes the plain id and its secret a presented credential; `toAgentId` / `assignedAgentId` are only
 * stripped. Arguments without one are returned as they are (tools without an input schema get `extra` here).
 */
export function stripAgentCredentials(args: unknown): { args: unknown; credential?: PresentedAgentCredential } {
  if (!args || typeof args !== 'object') return { args };
  const record = args as Record<string, unknown>;
  let out: Record<string, unknown> | undefined;
  let credential: PresentedAgentCredential | undefined;
  const agentId = record.agentId;
  const compound = typeof agentId === 'string' ? splitAgentCredential(agentId) : null;
  if (compound) {
    out = { ...record, agentId: compound.agentId };
    credential = { ...compound, source: 'argument' };
  }
  for (const key of TARGET_AGENT_ARGS) {
    const value = record[key];
    const target = typeof value === 'string' ? splitAgentCredential(value) : null;
    if (target) out = { ...(out ?? record), [key]: target.agentId };
  }
  return out ? { args: out, ...(credential ? { credential } : {}) } : { args };
}

/**
 * `server` whose `registerTool` wraps every handler:
 * - agent credentials (CONTRACT "Agent credentials"): compound ids are stripped (`stripAgentCredentials`) and the
 *   `agentId` of every tool but `register_agent` is verified as the acting agent (mode `on`: an `isError` result for
 *   a missing / invalid credential); the handler runs with the request's presented credentials in scope;
 * - pause / stop (CONTRACT "Agent pause and stop"): after the handler, a call whose `agentId` names a paused or
 *   stopping agent gets `agentControl` and a first text line; otherwise the result is unchanged.
 * Tools without an input schema get `extra` as their first argument, which has no `agentId`.
 */
function controlAwareServer(
  server: McpServer,
  services: Services,
  opts: McpServerOptions,
): Pick<McpServer, 'registerTool'> {
  const decorate = (args: unknown, result: CallToolResult): CallToolResult => {
    const agentId = args && typeof args === 'object' ? (args as { agentId?: unknown }).agentId : undefined;
    if (typeof agentId !== 'string' || agentId === '') return result;
    const control = agentControlField(services.agents.get(agentId));
    return control ? withAgentControl(result, control) : result;
  };
  const agentRequest = opts.agentRequest ?? currentAgentRequest() ?? { credentials: [] };
  const wrap =
    (name: string, cb: (...a: unknown[]) => CallToolResult | Promise<CallToolResult>) =>
    (...a: unknown[]) => {
      const { args, credential } = stripAgentCredentials(a[0]);
      return runAsUser(opts.user ?? null, () =>
        runWithAgentRequest(agentRequest, () => {
          const agentId = args && typeof args === 'object' ? (args as { agentId?: unknown }).agentId : undefined;
          if (name !== 'register_agent' && typeof agentId === 'string' && agentId !== '') {
            try {
              services.agentAuth.enforce(agentId, { transport: 'mcp', route: name }, credential ? [credential] : []);
            } catch (err) {
              return toFailure(err);
            }
          }
          const out = cb(args, ...a.slice(1));
          return out instanceof Promise ? out.then((r) => decorate(args, r)) : decorate(args, out);
        }),
      );
    };
  const registerTool = (
    name: string,
    config: unknown,
    cb: (...a: unknown[]) => CallToolResult | Promise<CallToolResult>,
  ) =>
    (server.registerTool as unknown as (n: string, c: unknown, f: unknown) => unknown).call(
      server,
      name,
      config,
      wrap(name, cb),
    );
  return { registerTool: registerTool as unknown as McpServer['registerTool'] };
}

/** Description of a `taskId` input without its own (CONTRACT "Task keys"). */
const TASK_REF_DESCRIPTION = 'Task id or task key (AWM-12).';

export function registerTools(mcpServer: McpServer, services: Services, opts: McpServerOptions = {}): void {
  const server = controlAwareServer(mcpServer, services, opts);
  const {
    access,
    agents,
    projects,
    fields,
    tasks,
    subtasks,
    questions,
    messages,
    templates,
    milestones,
    sprints,
    labels,
    schedules,
    documents,
    decisions,
    relations,
    criteria,
    comments,
    leases,
    counters,
  } = services;
  /** `trim` with the project's live fields: `fields` by name in task results (CONTRACT "Custom fields"). */
  const trimTask = (detail: TaskDetail): TaskDetail => trim(detail, fields.liveOf(detail.projectId));
  const touch = (agentId: string | undefined) => {
    if (agentId) agents.touch(agentId);
  };

  // Task keys (CONTRACT "Task keys"): every tool's `taskId` input also takes a task key (`AWM-12`, any case). The
  // handlers below always see the task id; tools registered on this server instance get it too.
  const registerTool = server.registerTool.bind(server);
  type ToolArgs = Record<string, unknown> & { taskId?: unknown };
  (server as { registerTool: unknown }).registerTool = (
    name: string,
    config: { inputSchema?: Record<string, z.ZodType> },
    cb: (...args: unknown[]) => unknown,
  ) => {
    const taskIdField = config.inputSchema?.taskId;
    if (!taskIdField) return (registerTool as (...a: unknown[]) => unknown)(name, config, cb);
    const inputSchema = {
      ...config.inputSchema,
      taskId: taskIdField.description ? taskIdField : taskIdField.describe(TASK_REF_DESCRIPTION),
    };
    return (registerTool as (...a: unknown[]) => unknown)(
      name,
      { ...config, inputSchema },
      (args: ToolArgs, ...rest: unknown[]) =>
        cb(typeof args.taskId === 'string' ? { ...args, taskId: tasks.resolveRef(args.taskId) } : args, ...rest),
    );
  };

  // Every tool runs as the token's user and passes the generic args check (CONTRACT "Project access"): an id of a
  // project the user cannot see answers the same `isError` "not found" as an unknown one. Unknown ids pass through.
  // biome-ignore lint/suspicious/noExplicitAny: generic wrapper over registerTool handlers of any arity
  const register = ((name: string, config: { inputSchema?: unknown }, handler: (...a: any[]) => unknown) =>
    server.registerTool(
      name,
      config as never,
      // biome-ignore lint/suspicious/noExplicitAny: see above
      ((...a: any[]) =>
        runAsUser(opts.user ?? null, () => {
          if (config.inputSchema) {
            try {
              guardArgs(services, a[0]);
            } catch (err) {
              return toFailure(err);
            }
          }
          return handler(...a);
        })) as never,
    )) as unknown as McpServer['registerTool'];

  register(
    'register_agent',
    {
      title: 'Register agent',
      description:
        'Call once at session start. Resolves the project by repoUrl first, then by name (created if needed) and registers/refreshes this agent. ' +
        'Returns agentId (pass it to every later call; it is your heartbeat), projectId, role (your stored role or null), claimableTasks (the ready todo/in_progress tasks you ' +
        'may claim: unassigned, yours, or held by a stale agent (orphaned: true); yours first, then by priority (p0 first), ' +
        'then board order; each item has priority, labels, blockedBy, isReady, orphaned and hasNotes but not the notes text, ' +
        'which get_task returns), otherOpenCount ' +
        '(open tasks held by live others, blocked, or waiting on dependencies), unreadMessages (call read_messages when > 0), ' +
        'liveAgents ([{id, name}] of other live agents, for post_message toAgentId), ' +
        'recentHandoffs (latest task handoffs in the project, newest first: what previous agents changed and left open), ' +
        'projectNotes (short form {text, truncated, version} of the project notes: durable decisions and conventions; ' +
        'call get_project_notes when truncated; follow them; null = none), ' +
        'decisions (short form {text, truncated, count} of the accepted decisions (ADRs), one "ADR-<n> <title>: <decision>" ' +
        'line each, newest first; follow them; call list_decisions when truncated; null = none), ' +
        "templates (names of the project's task templates; pass one as create_task template to append its standard steps), " +
        "milestones (names of the project's milestones: groups of tasks; pass one as list_tasks / create_task milestone), " +
        "labels (names of the project's labels; pass them as create_task / update_task labels or one as list_tasks label), " +
        "definitionOfDone ([{id, text}]: the project's completion criteria; pass the ids you verified as update_task dodConfirmed " +
        'when setting done; [] = none), reviewRequired (true = the project has a review gate: finish with update_task status ' +
        '"in_review" instead of "done"; a human approves it or sends it back), requireCriteria (true = done / in_review ' +
        'from an agent is rejected while the task has unticked acceptance criteria: tick the verified ones with update_criterion), ' +
        "gates (the project's gate settings: what the plugin checks before git push / gh pr create / gh pr merge; " +
        'enabled false = off), ' +
        'paused / pauseReason (true = a human paused you: start no work, claim nothing, tell the user and wait) and ' +
        'stopRequested / stopReason (true = a human asked you to stop: release_task with a note and end your turn), ' +
        'and the server protocolVersion; protocolNotice is present only on a protocol mismatch (relay it to the user once). ' +
        'credential ("issued" | "kept" | "withheld"): when "issued", agentSecret and agentCredential (<agentId>.<agentSecret>) are returned once: ' +
        'pass agentCredential as agentId in every later call and never share it (messages, prompts, toAgentId take the plain agentId). ' +
        'While you are paused or asked to stop, every result of a call with your agentId carries agentControl.',
      inputSchema: {
        ...RegisterAgentInput.shape,
        name: RegisterAgentInput.shape.name.describe(
          'Short agent name, unique per concurrent session, e.g. "claude-code-3f2a9c".',
        ),
        project: RegisterAgentInput.shape.project.describe('Project name: the repository folder name.'),
        rootPath: RegisterAgentInput.shape.rootPath.describe('Absolute path of the working directory.'),
        repoUrl: RegisterAgentInput.shape.repoUrl.describe(
          "The repository's origin remote (`git remote get-url origin`, any form: git@host:o/r.git, ssh://, https://). " +
            'The project linked to that repository is used whatever its name; omit when the folder has no git remote.',
        ),
        protocolVersion: RegisterAgentInput.shape.protocolVersion.describe(
          `Protocol version your AWM instructions declare (e.g. ${AWM_PROTOCOL_VERSION}).`,
        ),
        role: RegisterAgentInput.shape.role.describe(
          "Optional role: 'planner' | 'implementer' | 'reviewer' | 'other' (e.g. the role an orchestrator gave you when " +
            'delegating). Omitted = keep the stored role; null = clear it.',
        ),
      },
    },
    (args) =>
      run(() => {
        const input = RegisterAgentInput.parse(args);
        const result = registerAgentResult(agents.register(input), input.protocolVersion);
        // claimableTasks are list items: no custom field values (get_task has them).
        return { ...result, claimableTasks: result.claimableTasks.map(({ fields: _f, ...t }) => t) };
      }),
  );

  register(
    'list_projects',
    {
      title: 'List projects',
      description:
        'Lists the projects you can access (all projects unless the board restricts some) with task counts per status (archived tasks excluded; archivedCount counts them). Returns { projects }.',
    },
    () => run(() => ({ projects: access.filterVisible(projects.list()) })),
  );

  register(
    'list_tasks',
    {
      title: 'List tasks',
      description:
        'Lists a project\'s open tasks: done tasks are hidden unless status: "done" or includeDone: true. Each item has priority, labels, subtask counts, blockedBy (ids of tasks it waits on), ' +
        'isReady (all of them done), orphaned (its agent stopped responding; claim_task may take it over), assignedAgent ({id, name}) and hasNotes; ' +
        'the notes text is not included and description is cut to ' +
        `${MCP_LIST_DESCRIPTION_CHARS} characters (descriptionTruncated: true): read the full description, notes, noteEntries and documents with get_task. ` +
        'Only start tasks with isReady: true. Filters: status, priority, milestone: "<name>" ("none" = tasks without a ' +
        'milestone), sprint: "<name>" | "active" | "none" (= backlog, tasks in no sprint), label: "<name>" ("none" = tasks without labels), role (the role of the assigned agent), due (overdue | soon | none | any) and fields ({"<field name>": "none" | "any" | option name(s) | true/false | "min..max"}, ANDed). Archived (old done) tasks are hidden unless ' +
        'includeArchived: true. parentId: "<taskId>" lists only the direct children of that parent task (an epic), "none" only top-level tasks; ' +
        'items carry parentId and childCounts {total, done} (epic progress; omitted while the task has no children). Pass deleted: true to list only deleted tasks (the trash, newest first, with deletedAt); ' +
        'restore_task brings one back. Returns { tasks }.',
      inputSchema: { ...ListTasksInput.shape, ...agentIdField },
    },
    ({ agentId, ...rest }) =>
      run(() => {
        const input = ListTasksInput.parse(rest);
        touch(agentId);
        const milestone =
          input.milestone === undefined
            ? undefined
            : input.milestone.toLowerCase() === 'none'
              ? ('none' as const)
              : milestones.mustGetByName(input.projectId, input.milestone).id;
        const sprint =
          input.sprint === undefined
            ? undefined
            : ['none', 'active'].includes(input.sprint.toLowerCase())
              ? (input.sprint.toLowerCase() as 'none' | 'active')
              : sprints.mustGetByName(input.projectId, input.sprint).id;
        const label =
          input.label === undefined
            ? undefined
            : input.label.toLowerCase() === 'none'
              ? ('none' as const)
              : [labels.mustGetByName(input.projectId, input.label).id];
        // Done tasks are most of a long-lived board and agents rarely need them (CONTRACT "Task list items").
        const withDone = input.includeDone || input.includeArchived || input.deleted;
        return {
          tasks: tasks
            .list(input.projectId, {
              status: input.status ? [input.status] : withDone ? undefined : STATUSES.filter((s) => s !== 'done'),
              priority: input.priority ? [input.priority] : undefined,
              includeArchived: input.includeArchived,
              deleted: input.deleted,
              milestone,
              sprint,
              label,
              role: input.role,
              parent:
                input.parentId === undefined
                  ? undefined
                  : input.parentId.toLowerCase() === 'none'
                    ? 'none'
                    : input.parentId,
              due: input.due,
              fields:
                input.fields === undefined ? undefined : fields.filterClausesByName(input.projectId, input.fields),
            })
            .map(listItem),
        };
      }),
  );

  register(
    'get_task',
    {
      title: 'Get task',
      description:
        `Returns one task with its subtasks, notes (the replaceable scratchpad), noteEntries (the newest ${MCP_TASK_NOTE_ENTRIES_LIMIT} add_note entries, oldest first; noteEntriesTotal counts all), summary (the latest handoff {changed, files, remaining}, or null), ` +
        'documents (metadata of attached documents; read one with get_document), ' +
        'files and commits (linked to the task; each subtask carries its own), ' +
        `the last ${MCP_TASK_ACTIVITY_LIMIT} activity entries, ` +
        'blockedByTasks (prerequisites), blocks (tasks waiting on it), openQuestions and questions ' +
        `(your questions to the human with their answers; up to ${MCP_TASK_QUESTIONS_LIMIT}, newest first, cancelled omitted), ` +
        "dodCheck (the Definition-of-Done check recorded at done, or null), gateCheck (the latest gate check recorded before a push, omitted when none) and definitionOfDone (the project's current DoD items [{id, text}]). " +
        'An epic or child task also has parentId, ancestors (the parent chain, root first) and children (its direct child tasks) and childCounts {total, done}; each is omitted when empty.',
      inputSchema: { taskId: Id, ...agentIdField },
    },
    ({ taskId, agentId }) =>
      run(() => {
        touch(agentId);
        const detail = tasks.mustGet(taskId);
        return taskResult(detail, projects.mustGet(detail.projectId).definitionOfDone, fields.liveOf(detail.projectId));
      }),
  );

  register(
    'create_task',
    {
      title: 'Create task',
      description:
        'Creates a task assigned to you (when agentId is given), optionally with a plan as "subtasks" (titles, or {title, estimate, model}) ' +
        'and prerequisites as "blockedBy". "template" appends the steps of a project template after your subtasks ' +
        '(names: register_agent templates / list_templates). "milestone" files the task under a project milestone ' +
        '(names: register_agent milestones / list_milestones). "priority" is p0 urgent | p1 high | p2 normal (default) | ' +
        'p3 low. "labels" tags the task with project labels by name (names: register_agent labels / list_labels; a ' +
        'template\'s labels are added). "criteria" are acceptance criteria (observable conditions for done, created unticked). "estimate" is S | M | L | XL or minutes. "dueDate" is a calendar date YYYY-MM-DD. ' +
        '"parentId" files the task under a parent task (an epic: a task whose children are full tasks, unlike subtasks, which are steps). ' +
        '"fields" sets custom field values by name (list_fields; required fields must be given). Returns the task with subtask ids. ' +
        RELATED_TEXT,
      inputSchema: {
        ...CreateTaskInput.shape,
        description: CreateTaskInput.shape.description.describe(`What and why. ${MARKDOWN_TEXT}`),
        sprint: CreateTaskInput.shape.sprint.describe(
          'Sprint name (case-insensitive) or "active" to plan the task into.',
        ),
        sprintId: CreateTaskInput.shape.sprintId.describe('Sprint id (UI use); prefer sprint by name.'),
        milestone: CreateTaskInput.shape.milestone.describe(
          'Milestone name (case-insensitive) to file the task under.',
        ),
        milestoneId: CreateTaskInput.shape.milestoneId.describe('Milestone id (UI use); prefer milestone by name.'),
        subtasks: CreateTaskInput.shape.subtasks.describe(SUBTASKS_TEXT),
        blockedBy: CreateTaskInput.shape.blockedBy.describe('Task ids that must be done before this task can start.'),
        template: CreateTaskInput.shape.template.describe(
          'Template name; its steps are appended after your own subtasks, and its description, acceptance criteria (appended), priority and estimate fill what you did not give.',
        ),
        agentId: CreateTaskInput.shape.agentId.describe('Your agentId; the task is assigned to you.'),
        priority: CreateTaskInput.shape.priority.describe(PRIORITY_TEXT),
        labels: CreateTaskInput.shape.labels.describe(LABELS_TEXT),
        labelIds: CreateTaskInput.shape.labelIds.describe(LABEL_IDS_TEXT),
        estimate: CreateTaskInput.shape.estimate.describe(ESTIMATE_TEXT),
        criteria: CreateTaskInput.shape.criteria.describe(CRITERIA_TEXT),
        parentId: CreateTaskInput.shape.parentId.describe(
          'Id or task key (AWM-12) of the parent task (an epic); same project.',
        ),
        dueDate: CreateTaskInput.shape.dueDate.describe(DUE_DATE_TEXT),
        fields: CreateTaskInput.shape.fields.describe(FIELDS_TEXT),
      },
    },
    (args) =>
      runAsync(async () => {
        const input = CreateTaskInput.parse(args);
        const detail = trim(tasks.create(input, actorOf(input.agentId)), fields.liveOf(input.projectId));
        const warning = modelWarning(unmodelled(input.subtasks));
        const related = await relatedFor(services, {
          projectId: detail.projectId,
          title: detail.title,
          description: detail.description,
          excludeTaskIds: [detail.id],
          visible: access.visibleProjectIds(),
        });
        return { ...detail, ...(warning ? { modelWarning: warning } : {}), ...(related.length ? { related } : {}) };
      }),
  );

  register(
    'create_tasks',
    {
      title: 'Create several tasks',
      description:
        'Creates several tasks in one call and one transaction (all or nothing); prefer it over repeated create_task when ' +
        'creating 2+ tasks. Each item takes the create_task fields (title, description, status, subtasks, template, ' +
        'milestone, sprint, priority, labels, estimate, criteria, parentId, dueDate, fields) plus an optional "key" (unique in the batch); "blockedBy" may list keys of other items of the same ' +
        'batch (earlier or later) as well as existing task ids; "parentId" likewise is a key of another item (the epic) or an existing task id or task key. Tasks are assigned to you (when agentId is given) and ' +
        `placed in input order; max ${MAX_BULK_TASKS} per call. Returns { tasks: [{key?, id, title, status, position, ` +
        'blockedBy, isReady, subtaskIds}] } in input order (get_task for details). ' +
        RELATED_TEXT,
      inputSchema: {
        projectId: CreateTasksInput.shape.projectId,
        agentId: CreateTasksInput.shape.agentId.describe('Your agentId; every task is assigned to you.'),
        tasks: z
          .array(
            CreateTasksItem.extend({
              key: CreateTasksItem.shape.key.describe(
                'Batch-local name of this task; other items may list it in blockedBy.',
              ),
              description: CreateTasksItem.shape.description.describe(`What and why. ${MARKDOWN_TEXT}`),
              blockedBy: CreateTasksItem.shape.blockedBy.describe(
                'Keys of other items in this batch (earlier or later) and/or existing task ids that must be done first.',
              ),
              subtasks: CreateTasksItem.shape.subtasks.describe(SUBTASKS_TEXT),
              template: CreateTasksItem.shape.template.describe(
                'Template name; its steps are appended after the subtasks, and its description, acceptance criteria (appended), priority and estimate fill what the item did not give.',
              ),
              milestone: CreateTasksItem.shape.milestone.describe(
                'Milestone name (case-insensitive) to file the task under.',
              ),
              milestoneId: CreateTasksItem.shape.milestoneId.describe(
                'Milestone id (UI use); prefer milestone by name.',
              ),
              sprint: CreateTasksItem.shape.sprint.describe(
                'Sprint name (case-insensitive) or "active" to plan the task into.',
              ),
              sprintId: CreateTasksItem.shape.sprintId.describe('Sprint id (UI use); prefer sprint by name.'),
              priority: CreateTasksItem.shape.priority.describe(PRIORITY_TEXT),
              labels: CreateTasksItem.shape.labels.describe(LABELS_TEXT),
              labelIds: CreateTasksItem.shape.labelIds.describe(LABEL_IDS_TEXT),
              estimate: CreateTasksItem.shape.estimate.describe(ESTIMATE_TEXT),
              criteria: CreateTasksItem.shape.criteria.describe(CRITERIA_TEXT),
              parentId: CreateTasksItem.shape.parentId.describe(
                'Parent task: a key of another item in this batch, or an existing task id or task key (AWM-12).',
              ),
              dueDate: CreateTasksItem.shape.dueDate.describe(DUE_DATE_TEXT),
              fields: CreateTasksItem.shape.fields.describe(FIELDS_TEXT),
            }),
          )
          .min(1)
          .max(MAX_BULK_TASKS)
          .describe('The tasks to create, in order.'),
      },
    },
    (args) =>
      runAsync(async () => {
        const input = CreateTasksInput.parse(args);
        const result = tasks.createMany(input, actorOf(input.agentId));
        const warning = modelWarning(input.tasks.flatMap((t) => unmodelled(t.subtasks)));
        const visible = access.visibleProjectIds();
        const batchIds = result.tasks.map((t) => t.id);
        const withRelated = await Promise.all(
          result.tasks.map(async (t, i) => {
            const related = await relatedFor(services, {
              projectId: input.projectId,
              title: t.title,
              description: input.tasks[i]?.description,
              excludeTaskIds: batchIds,
              visible,
            });
            return related.length ? { ...t, related } : t;
          }),
        );
        return { ...result, tasks: withRelated, ...(warning ? { modelWarning: warning } : {}) };
      }),
  );

  register(
    'update_task',
    {
      title: 'Update task',
      description:
        'Updates task fields (title, description, status, notes, summary, files, commits, assignedAgentId, position, milestone, sprint, priority, labels, estimate, parentId, dueDate, fields). "fields" MERGES custom field values by name (null clears one). "sprint" (a name, or "active"; null = back to the backlog) plans the task into a sprint; a completed sprint is read-only. "labels" REPLACES the task\'s labels ([] clears). "notes" REPLACES the notes scratchpad (versioned; the previous text stays in the UI history); ' +
        'add_note records separate note entries. "files"/"commits" REPLACE the linked lists; use add_links to append. ' +
        'When finishing, set status "done" AND pass summary {changed, files, remaining}: the handoff the next agent reads (its files are also linked to the task). ' +
        'In a project with reviewRequired (register_agent) set status "in_review" instead: "done" from an agent is rejected there, ' +
        'a human approves the task (done) or sends it back (in_progress, with a note and a direct message to you); in_review is not available without the gate. ' +
        'To take a task use claim_task, not assignedAgentId. A task that is not ready (isReady: false) cannot be set to in_progress. ' +
        'Setting status "done" cancels the open questions of the task. ' +
        'If the project has a Definition of Done, pass dodConfirmed with the ids you verified when setting done (or in_review). ' +
        'Done tasks are auto-archived after a while; pass archived: false to restore one. ' +
        '"parentId" moves the task under another parent task (an epic), null makes it top-level; a cycle is rejected. ' +
        'Setting an epic done / in_review while child tasks are open adds childrenWarning (never blocks).',
      inputSchema: {
        taskId: Id,
        ...agentIdField,
        ...UpdateTaskInput.shape,
        description: UpdateTaskInput.shape.description.describe(`What and why; null clears it. ${MARKDOWN_TEXT}`),
        notes: UpdateTaskInput.shape.notes.describe(
          `REPLACES the notes scratchpad (versioned); add_note records separate note entries. ${MARKDOWN_TEXT}`,
        ),
        blockedBy: UpdateTaskInput.shape.blockedBy.describe("Replaces this task's dependencies (task ids; [] clears)."),
        summary: UpdateTaskInput.shape.summary.describe(
          'Handoff: changed = what you did (1-3 sentences), files = paths you touched (repo-relative), ' +
            'remaining = follow-ups/known issues ("" if none). null clears. ' +
            `changed and remaining are ${MARKDOWN_TEXT}`,
        ),
        files: UpdateTaskInput.shape.files.describe(
          'REPLACES the linked files (repo-relative paths; [] clears). Use add_links to append.',
        ),
        commits: UpdateTaskInput.shape.commits.describe(
          'REPLACES the linked commit SHAs ([] clears). Use add_links to append.',
        ),
        prs: UpdateTaskInput.shape.prs.describe(
          'REPLACES the linked pull request URLs ([] clears). Use add_links to append.',
        ),
        dodConfirmed: UpdateTaskInput.shape.dodConfirmed.describe(
          'Ids of Definition-of-Done items you verified (from register_agent/get_task definitionOfDone). ' +
            'Send with status "done" (or "in_review"). Replaces the confirmed set.',
        ),
        archived: UpdateTaskInput.shape.archived.describe(
          'true archives a done task (hidden from lists), false restores it.',
        ),
        milestone: UpdateTaskInput.shape.milestone.describe(
          'Milestone name (case-insensitive) to move the task to; null removes it.',
        ),
        milestoneId: UpdateTaskInput.shape.milestoneId.describe(
          'Milestone id (UI use); prefer milestone by name. null removes it.',
        ),
        sprint: UpdateTaskInput.shape.sprint.describe(
          'Sprint name (case-insensitive) or "active" to plan the task into; null moves it back to the backlog.',
        ),
        sprintId: UpdateTaskInput.shape.sprintId.describe('Sprint id (UI use); prefer sprint by name. null = backlog.'),
        priority: UpdateTaskInput.shape.priority.describe("'p0' urgent | 'p1' high | 'p2' normal | 'p3' low."),
        labels: UpdateTaskInput.shape.labels.describe(`REPLACES the task's labels ([] clears). ${LABELS_TEXT}`),
        labelIds: UpdateTaskInput.shape.labelIds.describe(
          `REPLACES the task's labels by id ([] clears). ${LABEL_IDS_TEXT}`,
        ),
        estimate: UpdateTaskInput.shape.estimate.describe(`${ESTIMATE_TEXT} null clears it.`),
        parentId: UpdateTaskInput.shape.parentId.describe(
          'Moves the task under this parent task (id or task key AWM-12); null makes it top-level.',
        ),
        dueDate: UpdateTaskInput.shape.dueDate.describe(`${DUE_DATE_TEXT} null clears it.`),
        fields: UpdateTaskInput.shape.fields.describe(FIELDS_TEXT),
      },
    },
    ({ taskId, agentId, ...rest }) =>
      run(() => {
        const input = UpdateTaskInput.parse(rest);
        const detail = trimTask(tasks.update(taskId, input, actorOf(agentId)));
        // Soft enforcement (CONTRACT "Handoff summary"): done / in_review without any handoff succeeds with a hint.
        const finishing = input.status !== undefined && isDodStatus(input.status);
        const missing = finishing && input.summary === undefined && detail.summary === null;
        // Definition of done never blocks: unconfirmed items on a done / in-review task only add a warning.
        const warning =
          isDodStatus(detail.status) && (finishing || input.dodConfirmed !== undefined)
            ? dodWarning(detail.dodCheck)
            : undefined;
        // Acceptance criteria never block here either (the requireCriteria gate rejects in the service).
        const cWarning = finishing && isDodStatus(detail.status) ? criteriaWarning(detail.criteria) : undefined;
        const open = isDodStatus(detail.status) && finishing ? childrenWarning(tasks.openChildren(taskId)) : undefined;
        return {
          ...detail,
          ...(open ? { childrenWarning: open } : {}),
          ...(missing ? { hint: input.status === 'in_review' ? REVIEW_HANDOFF_HINT : HANDOFF_HINT } : {}),
          ...(warning ? { dodWarning: warning } : {}),
          ...(cWarning ? { criteriaWarning: cWarning } : {}),
        };
      }),
  );

  register(
    'claim_task',
    {
      title: 'Claim task',
      description:
        'Atomically take a task before working on it: assigns it to you and sets in_progress. ' +
        'Takes over orphaned tasks (held by a stale agent). ' +
        'Fails if another live agent holds it (then pick another task), if it is done, blocked or in review, if it is not ready ' +
        '(a blockedBy task is not done), or while a human has paused you or asked you to stop. Returns the task (with summary = its previous handoff, if any) plus ' +
        'dependencyHandoffs: the handoffs of its blockedBy tasks (what they changed and left open). ' +
        "wipWarning is present when you now hold more in_progress tasks than the project's WIP limit (never blocks). " +
        RELATED_TEXT,
      inputSchema: {
        taskId: Id,
        agentId: ClaimTaskInput.shape.agentId.describe('Your agentId from register_agent (required).'),
      },
    },
    ({ taskId, ...rest }) =>
      runAsync(async () => {
        const { agentId } = ClaimTaskInput.parse(rest);
        const detail = trimTask(tasks.claim(taskId, agentId));
        // After the claim committed: the WIP limit only warns (CONTRACT "Priority and WIP limit").
        const warning = tasks.wipWarning(agentId);
        const related = await relatedFor(services, {
          projectId: detail.projectId,
          title: detail.title,
          description: detail.description,
          excludeTaskIds: [detail.id],
          visible: access.visibleProjectIds(),
        });
        return {
          ...detail,
          dependencyHandoffs: tasks.dependencyHandoffs(taskId),
          ...(warning ? { wipWarning: warning } : {}),
          ...(related.length ? { related } : {}),
        };
      }),
  );

  register(
    'release_task',
    {
      title: 'Release task',
      description:
        'Give a task back (unassign; in_progress -> todo), optionally with a handoff note on where you left off. ' +
        'Returns { taskId, status }.',
      inputSchema: {
        taskId: Id,
        agentId: ReleaseTaskInput.shape.agentId.describe('Your agentId from register_agent (required).'),
        note: ReleaseTaskInput.shape.note.describe(`Handoff note: where you left off, what remains. ${MARKDOWN_TEXT}`),
      },
    },
    ({ taskId, ...rest }) =>
      run(() => {
        const { agentId, note } = ReleaseTaskInput.parse(rest);
        return tasks.release(taskId, agentId, note);
      }),
  );

  register(
    'restore_task',
    {
      title: 'Restore task',
      description:
        'Restore a deleted task (or, with subtaskId, one deleted subtask of a live task) from the trash, unchanged. ' +
        'Only when the user asks for it. Fails if it is not deleted, was purged, or (for a subtask) its task is deleted. ' +
        'Returns the task (as get_task).',
      inputSchema: {
        taskId: Id,
        subtaskId: RestoreTaskInput.shape.subtaskId.describe(
          'Restore this deleted subtask of the task instead of the task.',
        ),
        ...agentIdField,
      },
    },
    ({ taskId, agentId, ...rest }) =>
      run(() => {
        const { subtaskId } = RestoreTaskInput.parse(rest);
        const actor = actorOf(agentId);
        if (subtaskId) {
          const sub = subtasks.get(subtaskId);
          if (!sub || sub.taskId !== taskId) throw new NotFoundError('Subtask', subtaskId);
          subtasks.restore(subtaskId, actor);
          const detail = tasks.mustGet(taskId);
          return taskResult(
            detail,
            projects.mustGet(detail.projectId).definitionOfDone,
            fields.liveOf(detail.projectId),
          );
        }
        const detail = tasks.restore(taskId, actor);
        return taskResult(detail, projects.mustGet(detail.projectId).definitionOfDone, fields.liveOf(detail.projectId));
      }),
  );

  register(
    'clone_task',
    {
      title: 'Clone task',
      description:
        'Copy a task as a new todo task at the end of the board: description, priority, estimate, labels, milestone, ' +
        'dependencies and the subtasks (all todo). Not copied: status, assignee, notes, documents, links, questions, ' +
        'handoff. Default title "Copy: <title>". Does not claim the copy. Returns the new task (as get_task).',
      inputSchema: {
        taskId: Id,
        title: CloneTaskInput.shape.title.describe('Title of the copy (default "Copy: <original title>").'),
        milestone: CloneTaskInput.shape.milestone.describe(
          "Milestone of the copy by name (case-insensitive); null = none. Omitted = the original's.",
        ),
        ...agentIdField,
      },
    },
    ({ taskId, agentId, ...rest }) =>
      run(() => {
        const input = CloneTaskInput.parse(rest);
        const detail = tasks.clone(taskId, input, actorOf(agentId));
        return taskResult(detail, projects.mustGet(detail.projectId).definitionOfDone, fields.liveOf(detail.projectId));
      }),
  );

  const relationTargets = z
    .array(Id)
    .min(1)
    .max(MAX_RELATION_TARGETS)
    .describe(`Task ids of the same project (1-${MAX_RELATION_TARGETS}).`);

  // Targets take task keys too (CONTRACT "Task keys") and pass the same access check as `taskId` (CONTRACT "Project
  // access"): a task of a project the user cannot see answers "not found" like an unknown id.
  const relationTargetIds = (targets: string[]): string[] =>
    targets.map((t) => {
      const id = tasks.resolveRef(t);
      access.assertResource('task', id);
      return id;
    });

  register(
    'link_tasks',
    {
      title: 'Link tasks',
      description:
        'Record a non-blocking relation between tasks of the same project: kind "relates" (symmetric, any number of ' +
        'targets) or "duplicates" (taskId is a duplicate of the single target, the original; close: true also sets ' +
        'taskId to done, subject to the review gate). Both tasks show it (get_task relations). Not for ordering (use ' +
        'blockedBy) and not for files/commits (use add_links). Linking an already-related pair with another kind ' +
        'fails: unlink_tasks first. Returns { taskId, relations, added, removed, closed }.',
      inputSchema: {
        taskId: Id,
        kind: TaskRelationKindSchema.describe(
          '"relates" (symmetric) or "duplicates" (taskId duplicates the single target, the original).',
        ),
        targets: relationTargets,
        close: z.boolean().optional().describe('Only with "duplicates": also set taskId to done in the same call.'),
        ...agentIdField,
      },
    },
    ({ taskId, agentId, ...rest }) =>
      run(() => {
        const input = LinkTasksInput.parse({ ...rest, targets: relationTargetIds(rest.targets) });
        return relations.link(taskId, input, actorOf(agentId));
      }),
  );

  register(
    'unlink_tasks',
    {
      title: 'Unlink tasks',
      description:
        'Remove the relation (any kind, either direction) between taskId and each target; targets without one are ' +
        "ignored. Returns the task's remaining relations ({ taskId, relations, added, removed, closed }).",
      inputSchema: { taskId: Id, targets: relationTargets, ...agentIdField },
    },
    ({ taskId, agentId, ...rest }) =>
      run(() => {
        const input = UnlinkTasksInput.parse({ ...rest, targets: relationTargetIds(rest.targets) });
        return relations.unlink(taskId, input, actorOf(agentId));
      }),
  );

  register(
    'add_subtasks',
    {
      title: 'Add subtasks',
      description:
        'Appends subtasks to the end of a task\'s plan: "titles" are titles, or {title, estimate, model} (model: opus | sonnet | haiku). ' +
        'Returns { subtasks } (the created ones), plus modelWarning when some have no model.',
      inputSchema: {
        taskId: Id,
        ...AddSubtasksInput.shape,
        titles: AddSubtasksInput.shape.titles.describe(SUBTASKS_TEXT),
        ...agentIdField,
      },
    },
    ({ taskId, agentId, ...rest }) =>
      run(() => {
        const input = AddSubtasksInput.parse(rest);
        const created = subtasks.add(taskId, input, actorOf(agentId));
        const warning = modelWarning(created.filter((s) => s.model === null).map((s) => s.title));
        return { subtasks: created.map(lean), ...(warning ? { modelWarning: warning } : {}) };
      }),
  );

  register(
    'update_subtask',
    {
      title: 'Update subtask',
      description:
        'Updates a subtask (title, status, notes, position, files, commits, estimate, model). "model" is opus | sonnet | haiku (null clears it). Set status "in_progress" before working on it and "done" right after. ' +
        '"notes" REPLACES the subtask notes scratchpad (versioned; the previous text stays in the UI history); add_note with subtaskId records separate note entries. ' +
        'A status change on a "todo" task moves the task to "in_progress" (rejected while the task is not ready). ' +
        '"files"/"commits" REPLACE the linked lists; use add_links with subtaskId to append. Returns the subtask.',
      inputSchema: {
        subtaskId: Id,
        ...agentIdField,
        ...UpdateSubtaskInput.shape,
        notes: UpdateSubtaskInput.shape.notes.describe(
          `REPLACES the subtask notes scratchpad (versioned); add_note records separate note entries. ${MARKDOWN_TEXT}`,
        ),
        effort: UpdateSubtaskInput.shape.effort.describe(
          'Measured time ({seconds, inputTokens?, outputTokens?, cacheReadTokens?, model?}); normally sent by the AWM plugin, so leave it out. REPLACES the stored effort; null clears.',
        ),
        estimate: UpdateSubtaskInput.shape.estimate.describe(`${ESTIMATE_TEXT} null clears it.`),
        model: UpdateSubtaskInput.shape.model.describe(`${MODEL_TEXT} null clears it.`),
      },
    },
    ({ subtaskId, agentId, ...rest }) =>
      run(() => lean(subtasks.update(subtaskId, UpdateSubtaskInput.parse(rest), actorOf(agentId)))),
  );

  register(
    'add_links',
    {
      title: 'Add links',
      description:
        'Link files you changed (repo-relative paths) and commits you made (SHAs) to a task, or to a subtask with subtaskId. ' +
        'Appends, de-duplicated. Pull request URLs (prs) link to the task only. ' +
        'Returns { taskId, subtaskId, files, commits, prs, added } (the current lists).',
      inputSchema: {
        taskId: Id,
        subtaskId: AddLinksInput.shape.subtaskId.describe(
          'Link to this subtask of the task instead of the task itself.',
        ),
        files: AddLinksInput.shape.files.describe(
          'Paths you changed, repo-relative (absolute paths under rootPath are made relative).',
        ),
        commits: AddLinksInput.shape.commits.describe('Commit SHAs (7-40 hex chars).'),
        prs: AddLinksInput.shape.prs.describe('Pull request URLs (http/https); task-level only, so omit subtaskId.'),
        commitMeta: AddLinksInput.shape.commitMeta.describe(
          'Optional metadata for the SHAs in commits: {sha, subject?, author?, committedAt?}; the AWM plugin sends it for the commits it links.',
        ),
        ...agentIdField,
      },
    },
    ({ taskId, agentId, ...rest }) =>
      run(() => tasks.addLinks(taskId, AddLinksInput.parse(rest), actorOf(agentId), { commitMetaSource: 'manual' })),
  );

  register(
    'sync_subtasks',
    {
      title: 'Sync subtasks',
      description:
        "Mirror a todo list onto the task's subtasks (match by title, create missing, optionally prune). " +
        'Matched subtasks get the item status; prune: true moves subtasks not in items to the trash. Items take an optional model ' +
        '(opus | sonnet | haiku). Returns the task, plus modelWarning when items without a model were created.',

      inputSchema: { taskId: Id, ...SyncSubtasksInput.shape, ...agentIdField },
    },
    ({ taskId, agentId, ...rest }) =>
      run(() => {
        const input = SyncSubtasksInput.parse(rest);
        const before = new Set(tasks.mustGet(taskId).subtasks.map((s) => s.id));
        const detail = trimTask(subtasks.sync(taskId, input, actorOf(agentId)));
        // New steps (not there before the sync) that still have no model.
        const warning = modelWarning(
          detail.subtasks.filter((s) => !before.has(s.id) && s.model == null).map((s) => s.title),
        );
        return warning ? { ...detail, modelWarning: warning } : detail;
      }),
  );

  register(
    'add_criteria',
    {
      title: 'Add acceptance criteria',
      description:
        'Appends acceptance criteria to a task: short, observable conditions that must hold for the task to be done (unticked). ' +
        'Returns { criteria } (the created ones: {id, text, done}).',
      inputSchema: {
        taskId: Id,
        texts: AddCriteriaInput.shape.texts.describe('Criteria texts (observable conditions, max 500 chars each).'),
        ...agentIdField,
      },
    },
    ({ taskId, agentId, ...rest }) =>
      run(() => {
        const input = AddCriteriaInput.parse(rest);
        return { criteria: criteria.add(taskId, input, actorOf(agentId)).map(leanCriterion) };
      }),
  );

  register(
    'update_criterion',
    {
      title: 'Update acceptance criterion',
      description:
        'Ticks (done: true) or unticks an acceptance criterion, edits its text or moves it (position, 1-based). ' +
        'Tick only criteria you verified. Returns the criterion {id, text, done}.',
      inputSchema: {
        criterionId: Id,
        text: CriterionText.optional().describe('New text (max 500 chars).'),
        done: z.boolean().optional().describe('true ticks, false unticks.'),
        position: z
          .number()
          .int()
          .min(1)
          .optional()
          .describe("Move to this 1-based place in the task's criteria list (larger than the count = last)."),
        ...agentIdField,
      },
    },
    ({ criterionId, agentId, position, ...rest }) =>
      run(() => {
        const actor = actorOf(agentId);
        if (position === undefined)
          return { ...leanCriterion(criteria.update(criterionId, UpdateCriterionInput.parse(rest), actor)) };
        // Position alone must not trip the text / done refine; parse those only when given.
        let current: Criterion | undefined;
        if (rest.text !== undefined || rest.done !== undefined)
          current = criteria.update(criterionId, UpdateCriterionInput.parse(rest), actor);
        const siblings = criteria
          .listOf((current ?? criteria.get(criterionId)).taskId)
          .filter((c) => c.id !== criterionId);
        const moved = criteria.move(criterionId, { beforeId: siblings[position - 1]?.id ?? null }, actor);
        return { ...leanCriterion(moved) };
      }),
  );

  register(
    'remove_criterion',
    {
      title: 'Remove acceptance criterion',
      description: 'Removes an acceptance criterion. Returns { removed: criterionId }.',
      inputSchema: { criterionId: Id, ...agentIdField },
    },
    ({ criterionId, agentId }) =>
      run(() => {
        criteria.remove(criterionId, actorOf(agentId));
        return { removed: criterionId };
      }),
  );

  register(
    'add_note',
    {
      title: 'Add note',
      description:
        'Adds one note entry (author + time) to a task, or to one of its subtasks when subtaskId is given. ' +
        'Use for blockers, decisions and progress worth recording; keep it short (long Markdown goes into attach_document). Returns the task.',
      inputSchema: {
        taskId: Id,
        ...AddNoteInput.shape,
        text: AddNoteInput.shape.text.describe(`The note. ${MARKDOWN_TEXT}`),
        ...agentIdField,
      },
    },
    ({ taskId, agentId, ...rest }) =>
      run(() => trimTask(tasks.addNote(taskId, AddNoteInput.parse(rest), actorOf(agentId)))),
  );

  register(
    'add_comment',
    {
      title: 'Add comment',
      description:
        "Adds a comment (Markdown, max 20000 chars) to a task's discussion thread. Mention a user or agent with @name: users get a notification, agents a direct message. " +
        'Use comments to talk to people (questions, answers, review remarks); add_note stays the progress log. ' +
        'Returns the comment plus unresolvedMentions: the @names that matched nobody.',
      inputSchema: {
        taskId: Id,
        body: AddCommentInput.shape.body.describe(`The comment. ${MARKDOWN_TEXT}`),
        ...agentIdField,
      },
    },
    ({ taskId, agentId, ...rest }) =>
      run(() => {
        const { comment, unresolved } = comments.add(taskId, AddCommentInput.parse(rest), actorOf(agentId));
        return { ...comment, unresolvedMentions: unresolved };
      }),
  );

  register(
    'list_comments',
    {
      title: 'List comments',
      description:
        "Lists a task's comments, newest first: { comments, total } (total counts the not-deleted ones). Deleted comments come back as placeholders " +
        '(deletedAt set, empty body). Page back with beforeId = the id of the oldest comment you have.',
      inputSchema: {
        taskId: Id,
        limit: ListCommentsQuery.shape.limit.optional().describe('Max comments to return.'),
        beforeId: ListCommentsQuery.shape.beforeId.describe(
          'Return only comments older than this comment id (exclusive).',
        ),
        ...agentIdField,
      },
    },
    ({ taskId, agentId, limit, beforeId }) => {
      touch(agentId);
      return run(() => ({ ...comments.list(taskId, { limit, beforeId }) }));
    },
  );

  register(
    'edit_comment',
    {
      title: 'Edit comment',
      description:
        "Replaces the body of your own comment (Markdown, max 20000 chars); editing someone else's comment fails. Newly added @mentions are notified. Returns the comment.",
      inputSchema: {
        commentId: Id.describe('Comment id (from add_comment / list_comments).'),
        body: EditCommentInput.shape.body.describe(`The new comment text. ${MARKDOWN_TEXT}`),
        ...agentIdField,
      },
    },
    ({ commentId, agentId, ...rest }) =>
      run(() => ({ ...comments.edit(commentId, EditCommentInput.parse(rest), actorOf(agentId)) })),
  );

  register(
    'delete_comment',
    {
      title: 'Delete comment',
      description:
        'Deletes your own comment (it stays in the thread as a "deleted" placeholder). Returns { commentId, deleted: true }.',
      inputSchema: { commentId: Id.describe('Comment id (from add_comment / list_comments).'), ...agentIdField },
    },
    ({ commentId, agentId }) =>
      run(() => {
        comments.remove(commentId, actorOf(agentId));
        return { commentId, deleted: true };
      }),
  );

  register(
    'attach_document',
    {
      title: 'Attach document',
      description:
        'Attaches long Markdown (a spec, plan, report or long note) to a task, or to one of its subtasks with subtaskId, as a named document. ' +
        `Inline content is limited to ${DOCUMENT_MCP_MAX_CHARS} chars; for an existing .md file or anything longer use the plugin script awm-doc.mjs. ` +
        'Attaching the same name again stores a new version (identical content returns unchanged: true). Mention the document in a short add_note. ' +
        'Returns { id, taskId, subtaskId, name, size, version, agentName, updatedAt, unchanged }.',
      inputSchema: {
        taskId: Id,
        name: DocumentName.describe(
          'File name ending in .md, e.g. "spec.md" (no path). The same name stores a new version.',
        ),
        content: z.string().min(1).describe(`The document, at most ${DOCUMENT_MCP_MAX_CHARS} chars. ${MARKDOWN_TEXT}`),
        subtaskId: Id.optional().describe('Attach to this subtask of the task instead of the task itself.'),
        ...agentIdField,
      },
    },
    ({ taskId, agentId, ...rest }) =>
      run(() => documents.attach(taskId, AttachDocumentMcpInput.parse(rest), actorOf(agentId))),
  );

  register(
    'list_documents',
    {
      title: 'List documents',
      description:
        "Lists a task's documents (metadata only: name, version, size, author; task-level first), or one subtask's with subtaskId. " +
        'Returns { documents }; read one with get_document.',
      inputSchema: {
        taskId: Id,
        subtaskId: Id.optional().describe('Only the documents of this subtask.'),
        ...agentIdField,
      },
    },
    ({ taskId, subtaskId, agentId }) =>
      run(() => {
        touch(agentId);
        return { documents: documents.list(taskId, subtaskId) };
      }),
  );

  register(
    'get_document',
    {
      title: 'Get document',
      description:
        'Returns one document with its Markdown content: the current version, or an older one with version ' +
        `(up to ${DOCUMENT_VERSIONS_KEPT} previous versions are kept). Long documents come in chunks of up to ` +
        `${DOCUMENT_GET_MAX_CHARS} chars: the result has { content, offset, totalChars, truncated, nextOffset }; ` +
        'call again with offset: nextOffset until nextOffset is null (or download the file via GET /api/documents/:id?raw=1).',
      inputSchema: {
        documentId: Id,
        version: GetDocumentMcpInput.shape.version.describe('An older version number (default: the current one).'),
        offset: GetDocumentMcpInput.shape.offset.describe(
          'Char offset to start at (default 0); use the previous nextOffset.',
        ),
        maxChars: GetDocumentMcpInput.shape.maxChars.describe(
          `Max chars to return (default and max ${DOCUMENT_GET_MAX_CHARS}).`,
        ),
        ...agentIdField,
      },
    },
    ({ documentId, version, offset, maxChars, agentId }) =>
      run(() => {
        touch(agentId);
        const doc = documents.get(documentId, version);
        const total = doc.content.length;
        if (offset >= total) throw new ConflictError(`offset ${offset} is past the end (${total} chars)`);
        let end = Math.min(offset + maxChars, total);
        if (end < total) {
          const last = doc.content.charCodeAt(end - 1);
          const next = doc.content.charCodeAt(end);
          // never split a surrogate pair; a 1-char window over a pair takes the whole pair
          if (last >= 0xd800 && last <= 0xdbff && next >= 0xdc00 && next <= 0xdfff)
            end = end - 1 > offset ? end - 1 : end + 1;
        }
        const chunk: DocumentChunk = {
          ...doc,
          content: doc.content.slice(offset, end),
          offset,
          totalChars: total,
          truncated: end < total,
          nextOffset: end < total ? end : null,
        };
        return chunk;
      }),
  );

  register(
    'ask_human',
    {
      title: 'Ask human',
      description:
        'Ask the human watching the board a question about a task (shown in the UI). Does not change the task status. ' +
        'Returns { questionId, taskId, status: "open" }; then call wait_for_answer, or keep working on other steps and ' +
        'check get_task later. Fails if the task is done or already has 5 open questions. toUser addresses one named user.',
      inputSchema: {
        taskId: Id,
        question: AskHumanInput.shape.question.describe('One clear question.'),
        subtaskId: AskHumanInput.shape.subtaskId.describe('The subtask the question is about (optional).'),
        options: AskHumanInput.shape.options.describe(
          'Up to 6 short choices the human can pick with one click (optional).',
        ),
        kind: AskHumanInput.shape.kind.describe(
          'What you need (optional): decision = pick one of the options, approval = yes/no before acting, info = a fact or pointer only the human has, blocker = the human must act outside the board. Shown as a chip on the board.',
        ),
        toUser: AskHumanInput.shape.toUser.describe(
          'Ask one person: a user name from register_agent users (case-insensitive; optional, omitted = anyone). An unknown name fails listing the valid ones.',
        ),
        ...agentIdField,
      },
    },
    ({ taskId, agentId, ...rest }) =>
      run(() => questionResult(questions.ask(taskId, AskHumanInput.parse(rest), actorOf(agentId)))),
  );

  register(
    'wait_for_answer',
    {
      title: 'Wait for answer',
      description:
        `Waits up to timeoutSec (default ${WAIT_FOR_ANSWER_DEFAULT_SEC}, max ${WAIT_FOR_ANSWER_MAX_SEC}) for an answer. ` +
        'Returns { questionId, taskId, status, answer, timedOut }: status open (timedOut: true) | answered (with answer) | ' +
        'cancelled. Call again to keep waiting.',
      inputSchema: {
        questionId: WaitForAnswerInput.shape.questionId,
        timeoutSec: WaitForAnswerInput.shape.timeoutSec.describe(
          `Seconds to wait (0-${WAIT_FOR_ANSWER_MAX_SEC}, default ${WAIT_FOR_ANSWER_DEFAULT_SEC}; 0 = just check).`,
        ),
        ...agentIdField,
      },
    },
    ({ agentId, ...rest }, extra) =>
      runAsync(async () => {
        const input = WaitForAnswerInput.parse(rest);
        touch(agentId);
        const timeoutMs = (input.timeoutSec ?? WAIT_FOR_ANSWER_DEFAULT_SEC) * 1000;
        // Graceful shutdown ends the wait early with the normal timed-out result; the client repeats the call.
        const signal = opts.shutdown ? AbortSignal.any([extra.signal, opts.shutdown]) : extra.signal;
        const { question, timedOut } = await questions.waitForAnswer(input.questionId, timeoutMs, signal);
        touch(agentId);
        return { ...questionResult(question), answer: question.answer, timedOut };
      }),
  );

  register(
    'cancel_question',
    {
      title: 'Cancel question',
      description:
        'Withdraws an open question you no longer need answered. Returns { questionId, taskId, status: "cancelled" }.',
      inputSchema: { questionId: Id, ...agentIdField },
    },
    ({ questionId, agentId }) => run(() => questionResult(questions.cancel(questionId, actorOf(agentId)))),
  );

  register(
    'acquire_lease',
    {
      title: 'Acquire lease',
      description:
        'Takes the project lease `name` (e.g. "merge-deploy": one holder per project at a time, FIFO queue) before a step that ' +
        `must not run twice in parallel, such as merging and deploying. ttlSeconds: how long you hold it unless renewed (default ${LEASE_TTL_DEFAULT_SECONDS}, ` +
        `${LEASE_TTL_MIN_SECONDS}-${LEASE_TTL_MAX_SECONDS}). Returns { acquired, position, state: { holder, queue } }. ` +
        'acquired: true = you hold it now (calling again while you hold it just renews it). acquired: false = someone else holds it. ' +
        'wait: true queues you (position = your 1-based place in the queue) and, with timeoutSec > 0, long-polls up to ' +
        `timeoutSec seconds (max ${LEASE_WAIT_MAX_SECONDS}) until it is yours; on timeout you stay queued (while you keep calling): call again with wait: true ` +
        'until acquired. Without wait nothing is queued. Release it with release_lease right after the work; call renew_lease ' +
        'while a step outlasts the TTL. An expired holder or a stale agent loses the lease automatically. taskId (id or key) and note are shown on the board.',
      inputSchema: {
        name: AcquireLeaseInputSchema.shape.name.describe(
          'Lease name, lowercase letters, digits, . _ - (max 64), e.g. "merge-deploy".',
        ),
        ttlSeconds: AcquireLeaseInputSchema.shape.ttlSeconds.describe(
          `Seconds you hold it unless renewed (default ${LEASE_TTL_DEFAULT_SECONDS}).`,
        ),
        wait: AcquireLeaseInputSchema.shape.wait.describe(
          'true = join the FIFO queue when it is held (default false: just report).',
        ),
        timeoutSec: AcquireLeaseInputSchema.shape.timeoutSec.describe(
          `With wait: seconds to long-poll for the lease (0-${LEASE_WAIT_MAX_SECONDS}, default 0 = queue and return at once).`,
        ),
        taskId: AcquireLeaseInputSchema.shape.taskId.describe('The task the lease is held for (id or key; optional).'),
        note: AcquireLeaseInputSchema.shape.note.describe(
          'Short free text shown next to the lease (optional, max 500 chars).',
        ),
        agentId: Id.describe('Your agentId from register_agent.'),
      },
    },
    ({ agentId, ...rest }, extra) =>
      runAsync(async () => {
        const input = AcquireLeaseInputSchema.parse(rest);
        // Graceful shutdown ends the long-poll early with the normal not-acquired result; the client repeats the call.
        const signal = opts.shutdown ? AbortSignal.any([extra.signal, opts.shutdown]) : extra.signal;
        return { ...(await leases.acquire(agentId, input, { signal })) };
      }),
  );

  register(
    'renew_lease',
    {
      title: 'Renew lease',
      description:
        'Extends a lease you hold to now + ttlSeconds (default: its current TTL). Call it while a step outlasts the TTL. ' +
        'Fails when you are not the holder or the lease already expired (acquire it again). Returns { state }.',
      inputSchema: {
        name: RenewLeaseInputSchema.shape.name,
        ttlSeconds: RenewLeaseInputSchema.shape.ttlSeconds.describe(
          `New TTL in seconds (${LEASE_TTL_MIN_SECONDS}-${LEASE_TTL_MAX_SECONDS}; default: unchanged).`,
        ),
        agentId: Id.describe('Your agentId from register_agent.'),
      },
    },
    ({ agentId, ...rest }) => run(() => ({ ...leases.renew(agentId, RenewLeaseInputSchema.parse(rest)) })),
  );

  register(
    'release_lease',
    {
      title: 'Release lease',
      description:
        'Releases the lease you hold right after the work (the next in the queue gets it), or leaves the queue when you only wait. ' +
        'Idempotent: returns { released, left, state } with both false when you neither held nor waited.',
      inputSchema: {
        name: ReleaseLeaseInputSchema.shape.name,
        agentId: Id.describe('Your agentId from register_agent.'),
      },
    },
    ({ agentId, ...rest }) => run(() => ({ ...leases.release(agentId, ReleaseLeaseInputSchema.parse(rest)) })),
  );

  register(
    'reserve_number',
    {
      title: 'Reserve number',
      description:
        'Reserves the next free value of a project counter for your task, so parallel PRs never take the same migration number or ' +
        'plugin / protocol version. counter: a name such as "migration" (zero-padded int), "protocol" (int) or "plugin-version" (x.y.z). ' +
        'floor: the highest value on the freshly pulled main branch (git pull first, read it from the repo); it seeds and raises the counter ' +
        'and is required the first time. Returns { reservation: { value, ... }, reused, superseded, counter }: use reservation.value. ' +
        'Calling again for the same task returns the same value while it is still above the floor (reused: true); when main has passed it ' +
        '(someone merged that value), the old reservation is released as superseded and a new value is returned (renumber your files). ' +
        'Call it again at merge time, inside the merge-deploy lease, with a fresh floor. bump (semver counters only): major | minor | patch ' +
        '(default patch). Release it with release_reservation when the work is abandoned.',
      inputSchema: {
        counter: ReserveNumberInputSchema.shape.counter.describe(
          'Counter name: "migration", "protocol", "plugin-version" or your own (lowercase letters, digits, -).',
        ),
        taskId: ReserveNumberInputSchema.shape.taskId.describe('The task the number is reserved for (id or key).'),
        floor: ReserveNumberInputSchema.shape.floor.describe(
          'Highest value currently on the main branch (e.g. "0072", "38", "0.66.0"). Required the first time.',
        ),
        bump: ReserveNumberInputSchema.shape.bump.describe('Semver counters: which part to bump (default patch).'),
        note: ReserveNumberInputSchema.shape.note.describe(
          'Short free text shown on the board (optional, max 500 chars).',
        ),
        agentId: Id.describe('Your agentId from register_agent.'),
      },
    },
    ({ agentId, ...rest }) => run(() => ({ ...counters.reserve({ agentId }, ReserveNumberInputSchema.parse(rest)) })),
  );

  register(
    'list_reservations',
    {
      title: 'List reservations',
      description:
        'Lists the counters of your project with floor, current value, next value and the active reservations (value, task, agent). ' +
        'includeReleased: true adds the newest released ones. counter narrows it to one counter.',
      inputSchema: {
        counter: ListReservationsInputSchema.shape.counter.describe('Only this counter (optional).'),
        includeReleased: ListReservationsInputSchema.shape.includeReleased.describe(
          'true = also the newest released reservations.',
        ),
        agentId: Id.describe('Your agentId from register_agent.'),
      },
    },
    ({ agentId, ...rest }) =>
      run(() => {
        const agent = agents.get(agentId);
        if (!agent) throw new NotFoundError('Agent', agentId);
        return { ...counters.list(agent.projectId, ListReservationsInputSchema.parse(rest)) };
      }),
  );

  register(
    'release_reservation',
    {
      title: 'Release reservation',
      description:
        'Releases an active reservation (its value becomes free again for the next reserve_number) when the work is abandoned. ' +
        'Idempotent. reservationId comes from reserve_number or list_reservations. Returns { reservation }.',
      inputSchema: {
        reservationId: ReleaseReservationInputSchema.shape.reservationId.describe('The reservation id.'),
        agentId: Id.describe('Your agentId from register_agent.'),
      },
    },
    ({ agentId, ...rest }) =>
      run(() => {
        const { reservationId } = ReleaseReservationInputSchema.parse(rest);
        const agent = agents.get(agentId);
        if (!agent) throw new NotFoundError('Agent', agentId);
        if (counters.get(reservationId)?.projectId !== agent.projectId)
          throw new NotFoundError('Reservation', reservationId);
        return { ...counters.release({ agentId }, reservationId) };
      }),
  );

  register(
    'get_project_notes',
    {
      title: 'Get project notes',
      description:
        "Returns the project's full notes (durable decisions/conventions) and their version: " +
        '{ projectId, notes (null = none), version, updatedAt, updatedByName }.',
      inputSchema: { projectId: Id.describe('Your projectId from register_agent.'), ...agentIdField },
    },
    ({ projectId, agentId }) =>
      run(() => {
        touch(agentId);
        return projects.getNotes(projectId);
      }),
  );

  register(
    'get_board_review',
    {
      title: 'Get board review',
      description:
        'Heuristic board review (stale in-progress tasks, thin todos, near-duplicate titles, orphaned tasks, old open questions, overdue milestones); read-only. ' +
        'Returns { report: { project, generatedAt, settings, counts, total, findings: { total, items: [{kind, taskId, milestoneId?, title, detail, ageDays?, otherTaskId?, otherTitle?, score?}] } }, settings: { allowProposals } }. ' +
        'Used by the awm:board-review agent; it never changes the board.',
      inputSchema: {
        projectId: Id.optional().describe('Project to review (default: the project of agentId).'),
        kinds: z.array(ReviewFindingKindSchema).min(1).optional().describe('Only these finding kinds (default: all).'),
        ...agentIdField,
      },
    },
    ({ projectId, kinds, agentId }) =>
      run(() => {
        touch(agentId);
        const pid = projectId ?? (agentId ? agents.mustGet(agentId).projectId : undefined);
        if (!pid) throw new InvalidInputError('Pass projectId or agentId');
        const report = services.review.build(pid);
        const wanted = kinds ? new Set(kinds) : null;
        const items = wanted ? report.findings.items.filter((f) => wanted.has(f.kind)) : report.findings.items;
        const total = wanted ? [...wanted].reduce((n, k) => n + (report.counts[k] ?? 0), 0) : report.findings.total;
        return {
          report: { ...report, findings: { total, items } },
          settings: { allowProposals: services.review.getSettings(pid).allowProposals },
        };
      }),
  );

  register(
    'set_project_notes',
    {
      title: 'Set project notes',
      description:
        'Saves project notes: durable decisions and conventions for all future agents (not task progress). ' +
        'mode "append" adds a paragraph (preferred); "replace" rewrites all (pass baseVersion from get_project_notes). ' +
        `Max ${PROJECT_NOTES_MAX} chars; agents see the first ${PROJECT_NOTES_SHORT_MAX} chars at register_agent (shared with the accepted decisions, so often fewer), so keep key rules at the top. ` +
        'Returns { projectId, version, length, truncatedInRegister }.',
      inputSchema: {
        projectId: Id.describe('Your projectId from register_agent.'),
        text: SetProjectNotesInput.shape.text.describe(
          'append: the paragraph to add (one or two sentences); replace: the complete new notes ("" clears them).',
        ),
        mode: SetProjectNotesInput.shape.mode.describe('"append" (preferred) or "replace" (default).'),
        baseVersion: SetProjectNotesInput.shape.baseVersion.describe(
          'The version you read (get_project_notes / register_agent); the call fails if the notes changed since.',
        ),
        ...agentIdField,
      },
    },
    ({ projectId, agentId, ...rest }) =>
      run(() => {
        const input = SetProjectNotesInput.parse(rest);
        touch(agentId);
        const n = projects.setNotes(projectId, input, actorOf(agentId));
        const length = n.notes?.length ?? 0;
        // Notes share the register budget with the accepted decisions (CONTRACT "Decision log").
        return {
          projectId,
          version: n.version,
          length,
          truncatedInRegister: decisions.notesTruncatedInRegister(projectId),
        };
      }),
  );

  register(
    'propose_decision',
    {
      title: 'Propose decision',
      description:
        'Proposes a project-wide decision (an ADR: architecture, technology, a convention chosen over alternatives) for the ' +
        'human to accept or reject on the board. It is numbered ADR-<n>; once accepted it reaches every agent in ' +
        'register_agent decisions. Pass supersedes = the number of an accepted decision this one replaces (it becomes ' +
        'superseded when this one is accepted) and taskId = the task it came from. Do not wait for the verdict. ' +
        'Returns { decisionId, number, status: "proposed" }.',
      inputSchema: {
        ...projectIdField,
        title: ProposeDecisionInput.shape.title.describe(
          `Short title, e.g. "Use SQLite in WAL mode" (max ${DECISION_TITLE_MAX} chars).`,
        ),
        context: ProposeDecisionInput.shape.context.describe(
          `Why a decision is needed: the problem and constraints. ${MARKDOWN_TEXT}`,
        ),
        decision: ProposeDecisionInput.shape.decision.describe(`What is decided, in a few sentences. ${MARKDOWN_TEXT}`),
        consequences: ProposeDecisionInput.shape.consequences.describe(
          `What follows: trade-offs, follow-ups. ${MARKDOWN_TEXT}`,
        ),
        taskId: ProposeDecisionInput.shape.taskId.describe(
          'The task this decision came from (usually your current task).',
        ),
        supersedes: ProposeDecisionInput.shape.supersedes.describe(
          'Number n of the accepted ADR-<n> this decision replaces.',
        ),
        ...agentIdField,
      },
    },
    ({ agentId, ...rest }) =>
      run(() => {
        const d = decisions.propose(ProposeDecisionInput.parse(rest), actorOf(agentId));
        return { decisionId: d.id, number: d.number, status: d.status };
      }),
  );

  register(
    'list_decisions',
    {
      title: 'List decisions',
      description:
        "Lists the project's decision log (ADRs) by number, optionally only one status (proposed | accepted | rejected | " +
        'superseded). Accepted decisions are binding; superseded ones name their replacement. ' +
        'Returns { decisions: [{ number, title, status, context, decision, consequences, supersedes, supersededBy, taskId, agentName, userName, createdAt, decidedAt, votes: { for, against, mine } }] }; votes are the for / against counts and your own vote (for | against | null), see vote_decision.',
      inputSchema: {
        ...projectIdField,
        status: DecisionStatusSchema.optional().describe('Only decisions with this status; omit for all.'),
        ...agentIdField,
      },
    },
    ({ projectId, status, agentId }) =>
      run(() => {
        touch(agentId);
        return {
          decisions: decisions.list(projectId, status ? { status } : {}, actorOf(agentId)).map((d) => ({
            number: d.number,
            title: d.title,
            status: d.status,
            context: d.context,
            decision: d.decision,
            consequences: d.consequences,
            supersedes: d.supersedesNumber,
            supersededBy: d.supersededByNumber,
            taskId: d.taskId,
            agentName: d.agentName,
            userName: d.userName,
            createdAt: d.createdAt,
            decidedAt: d.decidedAt,
            votes: d.votes,
          })),
        };
      }),
  );

  register(
    'vote_decision',
    {
      title: 'Vote on a decision',
      description:
        'Votes on a proposed decision (ADR-<number>): "for" or "against"; "none" withdraws your vote. One vote per agent, changeable ' +
        'while the decision is proposed; votes advise the human, who still decides. Fails once the decision is accepted, rejected or superseded. ' +
        'Returns { number, status, votes: { for, against, mine } }.',
      inputSchema: {
        ...projectIdField,
        number: VoteDecisionInput.shape.number.describe('Number n of ADR-<n>.'),
        vote: VoteDecisionInput.shape.vote.describe('for | against | none (withdraw).'),
        ...agentIdField,
      },
    },
    ({ projectId, number, vote, agentId }) =>
      run(() => {
        touch(agentId);
        const input = VoteDecisionInput.parse({ projectId, number, vote });
        const id = decisions.idByNumber(input.projectId, input.number);
        const actor = actorOf(agentId);
        const d = input.vote === 'none' ? decisions.clearVote(id, actor) : decisions.setVote(id, input.vote, actor);
        return { number: d.number, status: d.status, votes: d.votes };
      }),
  );

  register(
    'recall',
    {
      title: 'Recall earlier work',
      description:
        'Searches the whole board (tasks, handoffs, notes, decisions, documents, messages) for earlier work on a topic: use it to find ' +
        'what was done, decided or left open before, instead of reading through messages. Semantic + keyword search; falls back to ' +
        'keyword-only search when embeddings are off (mode "fts"). Returns { mode, hits: [{ kind, taskKey, taskId, taskTitle, taskStatus, ' +
        'projectName, title, snippet, date, fromName?, context? }] }; context holds the handoff { changed, remaining } or the decision { number, title, status, decision }.',
      inputSchema: {
        query: z
          .string()
          .trim()
          .min(1)
          .max(200)
          .describe('What to look for, in plain words (a topic, a question, a keyword, a task key).'),
        projectId: Id.optional().describe('Only this project; omit to search every project you can access.'),
        kinds: z
          .array(z.enum(SEARCH_KINDS))
          .optional()
          .describe(`Only these kinds (${SEARCH_KINDS.join(', ')}); omit for all.`),
        limit: z.number().int().min(1).max(20).optional().describe('Max hits (default 8).'),
        ...agentIdField,
      },
    },
    ({ query, projectId, kinds, limit, agentId }) =>
      runAsync(async () => {
        touch(agentId);
        if (projectId) access.assertResource('project', projectId);
        const q = SearchQuery.parse({
          q: query,
          mode: 'hybrid',
          ...(kinds?.length ? { kinds } : {}),
          ...(projectId ? { projectId } : {}),
          limit: limit ?? 8,
        });
        const result = await services.search.searchHybrid(q, access.visibleProjectIds());
        const hits = toRecallHits(result.results, { tasks, decisions }, RECALL_CONTEXT_CHARS);
        return { mode: result.mode, hits };
      }),
  );

  register(
    'list_templates',
    {
      title: 'List templates',
      description:
        "Shows the project's task templates (named standard step lists, by name). Pass a name as create_task template " +
        'to append its steps after your own subtasks (and add its labels), and to fill the description, acceptance criteria, priority ' +
        'and estimate you did not give. Returns { templates: [{ name, description, subtasks, steps?, labels, taskDescription?, criteria?, priority?, estimate? }] } ' +
        '(subtasks = the step titles; steps = [{ title, estimate, model }], only when a step has an estimate or model; taskDescription..estimate are left out when unset).',
      inputSchema: { ...projectIdField, ...agentIdField },
    },
    ({ projectId, agentId }) =>
      run(() => {
        touch(agentId);
        return {
          templates: templates.list(projectId).map((t) => ({
            name: t.name,
            description: t.description,
            subtasks: t.subtasks,
            ...(t.steps.some((st) => st.estimate !== null || st.model !== null) ? { steps: t.steps } : {}),
            labels: t.labels,
            ...(t.taskDescription !== null ? { taskDescription: t.taskDescription } : {}),
            ...(t.criteria.length > 0 ? { criteria: t.criteria } : {}),
            ...(t.priority !== null ? { priority: t.priority } : {}),
            ...(t.estimate !== null ? { estimate: t.estimate } : {}),
          })),
        };
      }),
  );

  register(
    'set_template',
    {
      title: 'Set template',
      description:
        'Creates or replaces a project task template by name (case-insensitive): its ordered steps (a title, or { title, estimate?, model? } like create_task subtasks), and the ' +
        'description and labels unless omitted. It can also carry the task fields copied into tasks created from it ' +
        '(taskDescription, criteria, priority, estimate; an explicit create_task value wins). Only when the user asks to define one. ' +
        'Tasks already created from it are unchanged. Returns { name, subtasks (titles), steps: [{ title, estimate, model }], labels, taskDescription, criteria, priority, estimate, created }.',
      inputSchema: {
        ...projectIdField,
        name: TemplateName.describe('Template name, e.g. "feature" (unique per project, case-insensitive).'),
        subtasks: SetTemplateInput.shape.subtasks.describe(
          `Steps in order (1-${TEMPLATE_STEPS_MAX}), each a title or { title, estimate?, model? }. ${ESTIMATE_TEXT} model: 'opus' | 'sonnet' | 'haiku' (the model the step suits).`,
        ),
        description: SetTemplateInput.shape.description.describe(
          'What the template is for; null clears it, omitted keeps it.',
        ),
        labels: SetTemplateInput.shape.labels.describe(
          'Label names (existing, case-insensitive) added to tasks created from the template; [] clears, omitted keeps them.',
        ),
        taskDescription: SetTemplateInput.shape.taskDescription.describe(
          `Markdown description given to tasks created from the template when they have none; null clears, omitted keeps it. ${MARKDOWN_TEXT}`,
        ),
        criteria: SetTemplateInput.shape.criteria.describe(
          'Acceptance criteria added (unticked) to tasks created from the template; [] clears, omitted keeps them.',
        ),
        priority: SetTemplateInput.shape.priority.describe(
          `Priority for tasks created from the template unless they set one. ${PRIORITY_TEXT} null clears, omitted keeps it.`,
        ),
        estimate: SetTemplateInput.shape.estimate.describe(
          `Estimate for tasks created from the template unless they set one. ${ESTIMATE_TEXT} null clears, omitted keeps it.`,
        ),
        ...agentIdField,
      },
    },
    ({ agentId, ...rest }) =>
      run(() => {
        const input = SetTemplateInput.parse(rest);
        const { template, created } = templates.upsertByName(input, actorOf(agentId));
        return {
          name: template.name,
          subtasks: template.subtasks,
          steps: template.steps,
          labels: template.labels,
          taskDescription: template.taskDescription,
          criteria: template.criteria,
          priority: template.priority,
          estimate: template.estimate,
          created,
        };
      }),
  );

  register(
    'delete_template',
    {
      title: 'Delete template',
      description:
        'Deletes a project task template by name (case-insensitive). Existing tasks are unchanged. Returns { deleted: name }.',
      inputSchema: { ...projectIdField, name: TemplateName.describe('Template name.'), ...agentIdField },
    },
    ({ projectId, name, agentId }) =>
      run(() => ({ deleted: templates.deleteByName(projectId, name, actorOf(agentId)).name })),
  );

  register(
    'list_milestones',
    {
      title: 'List milestones',
      description:
        "Shows the project's milestones (named groups of tasks, e.g. a release or a feature area) with their task counts " +
        'by status. Pass a name as list_tasks milestone to see its tasks, or as create_task / update_task milestone to file ' +
        'a task under it. Each milestone also carries a forecast from the last 7 days of throughput: etaDate (YYYY-MM-DD, ' +
        'null without throughput), risk (ok | at_risk | late against dueDate) and uncertain (true with < 3 days of data). ' +
        'Returns { milestones: [{ name, description, dueDate, taskCounts, etaDate, risk, uncertain }] }.',
      inputSchema: { ...projectIdField, ...agentIdField },
    },
    ({ projectId, agentId }) =>
      run(() => {
        touch(agentId);
        const forecasts = milestones.forecastSummaries(projectId);
        return {
          milestones: milestones.list(projectId).map((m) => ({
            name: m.name,
            description: m.description,
            dueDate: m.dueDate,
            taskCounts: m.taskCounts,
            ...forecasts.get(m.name.toLowerCase()),
          })),
        };
      }),
  );

  register(
    'set_milestone',
    {
      title: 'Set milestone',
      description:
        'Creates a project milestone by name (case-insensitive), or updates the description / due date of the existing one ' +
        '(omitted fields are kept). Only when the user asks to define one. Returns { name, description, dueDate, created }.',
      inputSchema: {
        ...projectIdField,
        name: MilestoneName.describe(
          'Milestone name, e.g. "v1.0" or "Onboarding" (unique per project, case-insensitive).',
        ),
        description: SetMilestoneInput.shape.description.describe(
          'What the milestone covers; null clears it, omitted keeps it.',
        ),
        dueDate: SetMilestoneInput.shape.dueDate.describe('Target date YYYY-MM-DD; null clears it, omitted keeps it.'),
        ...agentIdField,
      },
    },
    ({ agentId, ...rest }) =>
      run(() => {
        const input = SetMilestoneInput.parse(rest);
        const { milestone, created } = milestones.upsertByName(input, actorOf(agentId));
        return { name: milestone.name, description: milestone.description, dueDate: milestone.dueDate, created };
      }),
  );

  register(
    'delete_milestone',
    {
      title: 'Delete milestone',
      description:
        'Deletes a project milestone by name (case-insensitive). Its tasks stay and are left without a milestone. ' +
        'Returns { deleted: name }.',
      inputSchema: { ...projectIdField, name: MilestoneName.describe('Milestone name.'), ...agentIdField },
    },
    ({ projectId, name, agentId }) =>
      run(() => ({ deleted: milestones.deleteByName(projectId, name, actorOf(agentId)).name })),
  );

  register(
    'list_sprints',
    {
      title: 'List sprints',
      description:
        "Shows the project's sprints (time boxes: planned / active / completed) with progress (done vs total tasks, estimate minutes) " +
        'and the velocity of completed sprints. Pass a name as list_tasks / create_task / update_task sprint. Returns ' +
        '{ sprints: [{ name, state, goal, startDate, endDate, daysLeft (active only), stats }], velocity: { completedSprints, averageDoneMinutes } } ' +
        '(completed: the newest 5).',
      inputSchema: { ...projectIdField, ...agentIdField },
    },
    ({ projectId, agentId }) =>
      run(() => {
        touch(agentId);
        const all = sprints.list(projectId);
        const nowMs = Date.now();
        const shown = [
          ...all.filter((s) => s.state !== 'completed'),
          ...all.filter((s) => s.state === 'completed').slice(0, 5),
        ];
        const velocity = sprints.velocity(projectId);
        return {
          sprints: shown.map((s) => ({
            name: s.name,
            state: s.state,
            goal: s.goal,
            startDate: s.startDate,
            endDate: s.endDate,
            ...(s.state === 'active' ? { daysLeft: daysLeftUtc(s.endDate, nowMs) } : {}),
            stats: s.stats,
          })),
          velocity: { completedSprints: velocity.sprints.length, averageDoneMinutes: velocity.averageDoneMinutes },
        };
      }),
  );

  register(
    'set_sprint',
    {
      title: 'Set sprint',
      description:
        'Creates a sprint by name (case-insensitive), or updates the goal / dates / capacity of the existing planned or active one (omitted fields are kept); ' +
        'dates are YYYY-MM-DD and default to a 14-day box from today. start: true starts it (one sprint per project is active; ' +
        'starting another fails). Only when the user asks. Returns { name, state, goal, startDate, endDate, capacityHours, created }.',
      inputSchema: {
        ...projectIdField,
        name: SprintName.describe(
          'Sprint name, e.g. "Sprint 12" (unique per project, case-insensitive; not none / active / backlog).',
        ),
        goal: SetSprintInput.shape.goal.describe('What the sprint is for; null clears it, omitted keeps it.'),
        startDate: SetSprintInput.shape.startDate.describe('YYYY-MM-DD; omitted keeps it (new sprint: today).'),
        endDate: SetSprintInput.shape.endDate.describe(
          'YYYY-MM-DD, not before startDate; omitted keeps it (new sprint: 14 days box).',
        ),
        start: SetSprintInput.shape.start.describe('true starts the sprint (planned -> active).'),
        capacityHours: SetSprintInput.shape.capacityHours.describe(
          'Planned capacity in hours (> 0, <= 10000); null clears it, omitted keeps it.',
        ),
        ...agentIdField,
      },
    },
    ({ agentId, ...rest }) =>
      run(() => {
        const input = SetSprintInput.parse(rest);
        const { sprint, created } = sprints.upsertByName(input, actorOf(agentId));
        return {
          name: sprint.name,
          state: sprint.state,
          goal: sprint.goal,
          startDate: sprint.startDate,
          endDate: sprint.endDate,
          capacityHours: sprint.capacityHours ?? null,
          created,
        };
      }),
  );

  register(
    'complete_sprint',
    {
      title: 'Complete sprint',
      description:
        'Completes a sprint (default: the active one) and decides what happens to its open tasks: openTasks "backlog" moves them to the ' +
        'backlog, "keep" leaves them in the (now read-only) sprint, "move" moves them to the planned sprint toSprint. Only when the user asks. ' +
        'Returns { name, stats, moved (count of tasks moved out), toSprint (name or null) }.',
      inputSchema: {
        ...projectIdField,
        name: SprintName.optional().describe('Sprint to complete; omitted = the active sprint.'),
        openTasks: SprintCarryOverSchema.describe('What to do with the open (not done) tasks: backlog | keep | move.'),
        toSprint: SprintRef.optional().describe(
          'Name of the planned sprint to move the open tasks to; required for openTasks "move".',
        ),
        ...agentIdField,
      },
    },
    ({ projectId, name, openTasks, toSprint, agentId }) =>
      run(() => {
        touch(agentId);
        const sprint = name === undefined ? sprints.active(projectId) : sprints.mustGetByName(projectId, name);
        if (!sprint) {
          const err = new NotFoundError('Sprint', 'active');
          err.message = 'No active sprint in this project (pass name)';
          throw err;
        }
        if (openTasks === 'move' && toSprint === undefined)
          throw new InvalidInputError('toSprint is required when openTasks is move');
        const target = toSprint === undefined ? undefined : sprints.mustGetByName(projectId, toSprint);
        const input = CompleteSprintInput.parse({ openTasks, ...(target ? { toSprintId: target.id } : {}) });
        const result = sprints.complete(sprint.id, input, actorOf(agentId));
        return {
          name: result.sprint.name,
          stats: result.sprint.completedStats ?? result.sprint.stats,
          moved: result.moved.length,
          toSprint: target?.name ?? null,
        };
      }),
  );

  register(
    'list_schedules',
    {
      title: 'List schedules',
      description:
        'Shows the project\'s recurring-task schedules: each creates a task "<title> <YYYY-MM-DD>" on its cron schedule ' +
        '(with the template steps and milestone; blockedBy the previous run while that task is open). ' +
        'A schedule whose runs keep failing is retried with a backoff and disabled after 10 failures in a row (consecutiveFailures, lastError). ' +
        'Returns { schedules: [{ name, cron, timezone, title, description, template, milestone, labels, enabled, nextRunAt, lastRunAt, lastTaskId, consecutiveFailures, lastError }] }.',
      inputSchema: { ...projectIdField, ...agentIdField },
    },
    ({ projectId, agentId }) =>
      run(() => {
        touch(agentId);
        return { schedules: schedules.list(projectId).map(scheduleResult) };
      }),
  );

  register(
    'set_schedule',
    {
      title: 'Set schedule',
      description:
        'Creates a recurring-task schedule by name (case-insensitive), or updates the given fields of the existing one ' +
        '(omitted fields are kept; null clears description / template / milestone). A new schedule needs cron and title. ' +
        'Only when the user asks for a recurring task. Returns the schedule (with nextRunAt) and created.',
      inputSchema: {
        ...projectIdField,
        name: ScheduleName.describe('Schedule name, e.g. "Dependency update" (unique per project, case-insensitive).'),
        cron: SetScheduleInput.shape.cron.describe(
          '5-field cron "minute hour day-of-month month day-of-week" (e.g. "0 9 * * 1" = Mondays 09:00) or @daily / @weekly / @monthly.',
        ),
        timezone: SetScheduleInput.shape.timezone.describe(
          'IANA time zone of the cron fields, e.g. "Europe/Warsaw" (default UTC).',
        ),
        title: SetScheduleInput.shape.title.describe(
          'Task title; each run appends its date, e.g. "Dependency update 2026-10-13".',
        ),
        description: SetScheduleInput.shape.description.describe(`Task description. ${MARKDOWN_TEXT} null clears it.`),
        template: SetScheduleInput.shape.template.describe('Template name whose steps each task gets; null clears it.'),
        milestone: SetScheduleInput.shape.milestone.describe('Milestone name to file each task under; null clears it.'),
        labels: SetScheduleInput.shape.labels.describe(
          'Label names (case-insensitive; must exist) each task gets, besides the template labels; replaces the set, [] clears.',
        ),
        enabled: SetScheduleInput.shape.enabled.describe('false pauses the schedule (default true for a new one).'),
        ...agentIdField,
      },
    },
    ({ agentId, ...rest }) =>
      run(() => {
        const input = SetScheduleInput.parse(rest);
        const { schedule, created } = schedules.upsertByName(input, actorOf(agentId));
        return { ...scheduleResult(schedule), created };
      }),
  );

  register(
    'run_schedule',
    {
      title: 'Run schedule now',
      description:
        "Runs a recurring-task schedule by name (case-insensitive) now: creates its task at once, titled with today's date " +
        '(also while the schedule is paused; the next scheduled run is unchanged). Only when the user asks for it. ' +
        'Returns { name, taskId, title, lastRunAt, nextRunAt }.',
      inputSchema: { ...projectIdField, name: ScheduleName.describe('Schedule name.'), ...agentIdField },
    },
    ({ projectId, name, agentId }) =>
      run(() => {
        const { schedule, taskId } = schedules.runNowByName(projectId, name, actorOf(agentId));
        return {
          name: schedule.name,
          taskId,
          title: tasks.mustGet(taskId).title,
          lastRunAt: schedule.lastRunAt,
          nextRunAt: schedule.nextRunAt,
        };
      }),
  );

  register(
    'delete_schedule',
    {
      title: 'Delete schedule',
      description:
        'Deletes a recurring-task schedule by name (case-insensitive). Tasks it already created stay. Returns { deleted: name }.',
      inputSchema: { ...projectIdField, name: ScheduleName.describe('Schedule name.'), ...agentIdField },
    },
    ({ projectId, name, agentId }) =>
      run(() => ({ deleted: schedules.deleteByName(projectId, name, actorOf(agentId)).name })),
  );

  register(
    'list_labels',
    {
      title: 'List labels',
      description:
        "Shows the project's labels (named, coloured tags; a task can carry several) with the number of tasks carrying " +
        'each. Pass names as create_task / update_task labels, or one as list_tasks label. ' +
        'Returns { labels: [{ name, color, taskCount }] }.',
      inputSchema: { ...projectIdField, ...agentIdField },
    },
    ({ projectId, agentId }) =>
      run(() => {
        touch(agentId);
        return {
          labels: labels.list(projectId).map((l) => ({ name: l.name, color: l.color, taskCount: l.taskCount })),
        };
      }),
  );

  register(
    'set_label',
    {
      title: 'Set label',
      description:
        'Creates a project label by name (case-insensitive), or changes the colour of the existing one (omitted color ' +
        'keeps it; a new label without color gets the first unused palette colour). Only when the user asks to define one. ' +
        'Returns { name, color, created }.',
      inputSchema: {
        ...projectIdField,
        name: LabelName.describe('Label name, e.g. "bug" or "frontend" (unique per project, case-insensitive).'),
        color: SetLabelInput.shape.color.describe('One of the palette colours.'),
        ...agentIdField,
      },
    },
    ({ agentId, ...rest }) =>
      run(() => {
        const input = SetLabelInput.parse(rest);
        const { label, created } = labels.upsertByName(input, actorOf(agentId));
        return { name: label.name, color: label.color, created };
      }),
  );

  register(
    'delete_label',
    {
      title: 'Delete label',
      description:
        'Deletes a project label by name (case-insensitive). Its tasks stay and lose the label. Returns { deleted: name }.',
      inputSchema: { ...projectIdField, name: LabelName.describe('Label name.'), ...agentIdField },
    },
    ({ projectId, name, agentId }) =>
      run(() => ({ deleted: labels.deleteByName(projectId, name, actorOf(agentId)).name })),
  );

  register(
    'list_fields',
    {
      title: 'List fields',
      description:
        "Shows the project's custom fields (typed values on tasks). Set values with create_task / create_tasks / update_task " +
        'fields: {name: value}; choice values by option name. Returns { fields }.',
      inputSchema: { ...projectIdField, ...agentIdField },
    },
    ({ projectId, agentId }) =>
      run(() => {
        touch(agentId);
        return {
          fields: fields.liveOf(projectId).map((f) => ({
            name: f.name,
            type: f.type,
            required: f.required,
            onCard: f.onCard,
            inList: f.inList,
            filterable: f.filterable,
            ...(isChoiceFieldType(f.type) ? { options: f.options.map((o) => o.name) } : {}),
          })),
        };
      }),
  );

  register(
    'define_field',
    {
      title: 'Define field',
      description:
        'Creates a project custom field by name (case-insensitive), or changes the flags of the existing one (omitted values ' +
        'keep it; its type cannot change). A new field needs type (text, number, boolean, date, choice, multi_choice) and, for ' +
        'choice types, options. Options are added, never removed. Only when the user asks to define a field. ' +
        'Returns { name, type, options, created }.',
      inputSchema: {
        ...projectIdField,
        name: DefineFieldInput.shape.name.describe('Field name (unique per project, case-insensitive).'),
        type: DefineFieldInput.shape.type.describe(
          'text | number | boolean | date | choice | multi_choice (required for a new field).',
        ),
        options: DefineFieldInput.shape.options.describe('Option names to add (choice / multi_choice only).'),
        required: DefineFieldInput.shape.required.describe('true: create_task must give a value.'),
        onCard: DefineFieldInput.shape.onCard.describe('Show the value on Board cards.'),
        inList: DefineFieldInput.shape.inList.describe('Show the value in List rows.'),
        filterable: DefineFieldInput.shape.filterable.describe('Offer a filter control in the UI.'),
        archived: DefineFieldInput.shape.archived.describe(
          'true archives the field (hidden, values kept), false restores it.',
        ),
        ...agentIdField,
      },
    },
    ({ agentId, ...rest }) =>
      run(() => {
        const input = DefineFieldInput.parse(rest);
        const { field, created } = fields.defineByName(input, actorOf(agentId));
        return { name: field.name, type: field.type, options: field.options.map((o) => o.name), created };
      }),
  );

  register(
    'set_field',
    {
      title: 'Set field value',
      description:
        'Sets one custom field value on one task by field name (list_fields): text, number, YYYY-MM-DD, option name, ' +
        '[option names] for multi_choice, true/false; value null clears it. Same as update_task fields. Returns the task (as update_task).',
      inputSchema: {
        taskId: Id,
        name: SetFieldValueInput.shape.name.describe('Field name (case-insensitive).'),
        value: SetFieldValueInput.shape.value.describe('The value; null clears it.'),
        ...agentIdField,
      },
    },
    ({ agentId, ...rest }) =>
      run(() => {
        const input = SetFieldValueInput.parse(rest);
        return trimTask(tasks.setFieldValue(input.taskId, input.name, input.value, actorOf(agentId)));
      }),
  );

  register(
    'post_message',
    {
      title: 'Post message',
      description:
        'Posts a short message to every agent on this project (omit toAgentId) or to one agent (toAgentId from liveAgents / ' +
        'read_messages). Use for coordination: what you are changing, what you finished, what you need. Returns { id, createdAt }.',
      inputSchema: {
        projectId: PostMessageInput.shape.projectId.describe('Your projectId from register_agent.'),
        text: PostMessageInput.shape.text.describe(`One or two sentences (max ${MESSAGE_TEXT_MAX} chars).`),
        toAgentId: PostMessageInput.shape.toAgentId.describe('Recipient agentId; omit to reach everyone.'),
        agentId: Id.describe('Your agentId from register_agent (required: the sender).'),
      },
    },
    (args) =>
      run(() => {
        const input = PostMessageInput.extend({ agentId: Id }).parse(args);
        const m = messages.post(input);
        return { id: m.id, createdAt: m.createdAt };
      }),
  );

  register(
    'read_messages',
    {
      title: 'Read messages',
      description:
        'Returns one page of your unread project messages (broadcasts and ones sent to you): the newest limit, oldest first. ' +
        'fromName null = the human (UI). Pass since (ISO) to re-read the history instead (marks nothing read). ' +
        'Returns { messages, skipped, nextCursor }: skipped counts older matches; while nextCursor is non-null call again with ' +
        'cursor: nextCursor (same agentId/since/limit) to get the older ones. Unread messages are marked read only once the walk ' +
        'reaches the oldest unread one, unless you pass markRead (for an inbox too large to walk).',
      inputSchema: {
        agentId: ReadMessagesInput.shape.agentId.describe('Your agentId from register_agent (required).'),
        since: ReadMessagesInput.shape.since.describe(
          'ISO timestamp: re-read messages created after it (does not mark anything read).',
        ),
        limit: ReadMessagesInput.shape.limit.describe(
          `Max messages (1-${READ_MESSAGES_MAX_LIMIT}, default ${READ_MESSAGES_DEFAULT_LIMIT}); older ones are counted in skipped and returned by the next pages.`,
        ),
        cursor: ReadMessagesInput.shape.cursor.describe(
          'nextCursor of the previous page (same agentId/since/limit) to get the next older page.',
        ),
        markRead: ReadMessagesInput.shape.markRead.describe(
          'Unread mode only (not with since). "page": mark the whole inbox up to this page\'s newest message read now and keep ' +
            'nextCursor for the older pages; "all": the same without nextCursor. Default: marked read only when the walk reaches the oldest unread one.',
        ),
      },
    },
    (args) => run(() => ({ ...messages.read(ReadMessagesInput.parse(args)) })),
  );

  register(
    'mark_messages_read',
    {
      title: 'Mark messages read',
      description:
        'Marks your unread project messages read without returning them: up to upTo (a message id from read_messages) or, ' +
        'omitted, everything visible now. Use it for an inbox too large to read: read the newest page, then mark the rest read. ' +
        'Returns { marked, unread }.',
      inputSchema: {
        agentId: MarkMessagesReadInput.shape.agentId.describe('Your agentId from register_agent (required).'),
        upTo: MarkMessagesReadInput.shape.upTo.describe(
          'Message id (from read_messages): it and everything older is marked read. Omit to mark everything visible now.',
        ),
      },
    },
    (args) => run(() => ({ ...messages.markRead(MarkMessagesReadInput.parse(args)) })),
  );
}
