import {
  AcquireLeaseInputSchema,
  AddCommentInput,
  AddCriteriaInput,
  AddLinksInput,
  AddNoteInput,
  AddSubtasksInput,
  type Agent,
  AgentDescriptionSchema,
  AppTypeName,
  AskHumanInput,
  AttachDocumentMcpInput,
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
  LinkTasksInput,
  ListCommentsQuery,
  ListReservationsInputSchema,
  ListTasksInput,
  MAX_BULK_TASKS,
  MAX_QUESTION_OPTION_LENGTH,
  MAX_QUESTION_OPTIONS,
  MAX_RELATION_TARGETS,
  MarkMessagesReadInput,
  MCP_LONG_POLL_MAX_SEC,
  MESSAGE_TEXT_MAX,
  MilestoneName,
  type OverlapWarning,
  PostMessageInput,
  PROJECT_NOTES_MAX,
  PROJECT_NOTES_SHORT_MAX,
  ProposeDecisionInput,
  type Question,
  READ_MESSAGES_DEFAULT_LIMIT,
  READ_MESSAGES_MAX_LIMIT,
  ReactionEmojiSchema,
  ReactionTargetKindSchema,
  ReadMessagesInput,
  RegisterAgentInput,
  ReleaseLeaseInputSchema,
  ReleasePathsInputSchema,
  ReleaseReservationInputSchema,
  ReleaseTaskInput,
  RenewLeaseInputSchema,
  ReportCheckInputSchema,
  ReserveNumberInputSchema,
  ReservePathsInputSchema,
  RestoreTaskInput,
  ReviewFindingKindSchema,
  type Schedule,
  ScheduleName,
  SEARCH_KINDS,
  SearchQuery,
  SetAppTypeInput,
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
  SUMMARY_MAX_FILES,
  SUMMARY_OVERFLOW_MAX,
  SUMMARY_TEXT_MAX,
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
  UpdateTaskMcpInput,
  VoteDecisionInput,
  WAIT_FOR_ANSWER_DEFAULT_SEC,
  WAIT_FOR_ANSWER_MAX_SEC,
  WaitForAnswerInput,
} from '@awm/shared';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { ErrorCode, McpError } from '@modelcontextprotocol/sdk/types.js';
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
  briefTask,
  briefTaskResult,
  compactListItem,
  criterionAck,
  lean,
  leanCriterion,
  linksAck,
  listItem,
  MCP_LIST_DESCRIPTION_CHARS,
  noteAck,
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
/** Max ids of one `taskIds` call (update_task / release_task, CONTRACT "Bulk edits over MCP"). */
export const MCP_BULK_TASK_IDS_MAX = 50;
const TaskIdsField = z
  .array(Id)
  .min(1)
  .max(MCP_BULK_TASK_IDS_MAX)
  .optional()
  .describe(`Instead of taskId: up to ${MCP_BULK_TASK_IDS_MAX} task ids or keys, same change on each, all or nothing.`);
/**
 * Formatting hint for free text agents write and the UI renders as Markdown (task description/notes, subtask notes,
 * add_note, handoff summary, release note). The full rule is in the instructions / awm://guide (CONTRACT "Notes semantics").
 */
export const MARKDOWN_TEXT = 'Markdown (GFM).';
/** create_task / create_tasks `priority` (CONTRACT "Priority and WIP limit"). */
const PRIORITY_TEXT = 'p0 urgent, p1 high, p2 normal (default), p3 low.';
/** create_task / create_tasks `labels` (CONTRACT "Labels"). */
const LABELS_TEXT = 'Label names (case-insensitive); an unknown name fails.';
const UI_ID_TEXT = 'UI use; prefer the name field.';
// create_task / create_tasks / update_task take `appType` (a name, CONTRACT "App types"); the UI's `appTypeId` stays off
// MCP (tools/list size cap). The guide explains inheritance.
const { appTypeId: _createTypeId, ...createTaskShape } = CreateTaskInput.shape;
const { appTypeId: _updateTypeId, ...updateTaskShape } = UpdateTaskMcpInput.shape;
/** create_task / create_tasks / update_task `fields` (CONTRACT "Custom fields"). */
const FIELDS_TEXT = 'Custom field values {field name: value}; null clears one; unnamed fields stay.';
/** `estimate` of tasks and subtasks (CONTRACT "Estimates and actual time"). */
const ESTIMATE_TEXT = `S | M | L | XL (${ESTIMATE_SIZES.map((s) => `${s} ~${formatMinutes(ESTIMATE_SIZE_MINUTES[s])}`).join(', ')}) or minutes.`;
/** create_task / create_tasks `subtasks`. */
const MODEL_TEXT = 'Executing model: haiku mechanical, sonnet regular, opus risky.';
const SUBTASKS_TEXT = `Steps in order: titles or {title, estimate, model}. ${MODEL_TEXT} Missing model gives a modelWarning.`;
/** create_task / create_tasks `criteria` (CONTRACT "Acceptance criteria"). */
const CRITERIA_TEXT = 'Acceptance criteria: observable conditions for done, created unticked (max 50).';
const RELATED_TEXT = 'May return related: similar earlier items.';
const ViewField = z
  .enum(['brief', 'full'])
  .optional()
  .describe('"brief" (default) or "full" (more fields, see the tool description).');

const agentIdField = {
  agentId: Id.optional(),
};

const ok = (data: Record<string, unknown>): CallToolResult => ({
  content: [{ type: 'text', text: JSON.stringify(data) }],
  structuredContent: data,
});

const fail = (message: string): CallToolResult => ({ isError: true, content: [{ type: 'text', text: message }] });

/** claim_task on a task a live other agent holds: the 409 plus up to 3 tasks the agent could claim instead. */
class HeldClaimFailure extends Error {
  constructor(
    message: string,
    readonly nextReady: { id: string; key: string | null; title: string }[],
  ) {
    super(message);
  }
}

/** Turns domain/validation errors into `isError` results; rethrows anything else (JSON-RPC error). */
const toFailure = (err: unknown): CallToolResult => {
  if (err instanceof HeldClaimFailure) {
    const line = err.nextReady.length
      ? `Ready instead: ${err.nextReady.map((r) => `${r.key ?? r.id} "${r.title}"`).join(', ')}`
      : 'No other ready task';
    return {
      isError: true,
      content: [{ type: 'text', text: `${err.message}. ${line}` }],
      structuredContent: { error: err.message, nextReady: err.nextReady },
    };
  }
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

/** Task-scoped id args: a write naming one of these with an agentId must come from an agent of the task's project. */
const TASK_SCOPED_ARGS = ['taskId', 'subtaskId', 'criterionId', 'questionId', 'documentId', 'commentId'] as const;

/** Tools that only read: they stay open across projects (CONTRACT "Project scoping of agent writes"). */
const READ_TOOLS = new Set([
  'get_task',
  'list_comments',
  'list_documents',
  'get_document',
  'wait_for_answer',
  'list_reservations',
  'recall',
]);

/**
 * CONTRACT "Project scoping of agent writes": a write tool called with an agentId and a task-scoped id of another
 * project is refused with the same ConflictError as claim_task. Unknown ids and unknown agents pass through (the
 * handler answers them).
 */
function guardAgentProject(services: Services, tool: string, args: unknown): void {
  if (READ_TOOLS.has(tool) || !args || typeof args !== 'object') return;
  const a = args as Record<string, unknown>;
  const agentId = a.agentId;
  if (typeof agentId !== 'string' || !agentId || !services.agents.get(agentId)) return;
  for (const key of TASK_SCOPED_ARGS) {
    const value = a[key];
    if (typeof value !== 'string' || !value) continue;
    const projectId = services.access.projectOf(ARG_KINDS[key] as AccessKind, value);
    if (projectId !== null) services.agents.assertInProject(agentId, projectId);
  }
}

/** MCP-only argument aliases: tool -> alias -> canonical field. The alias is mapped before the handler runs. */
const ARG_ALIASES: Record<string, Record<string, string>> = {
  add_note: { note: 'text' },
  add_subtasks: { subtasks: 'titles' },
};

/** Names agents use for `text` (post_message `content`, add_note `note`): mapped without a schema field (tools/list size). */
const TEXT_ALIASES = ['content', 'message', 'note'] as const;

/**
 * Normalises a tool's arguments before the SDK validates them against `shape` (the tool's input shape):
 * - `content` / `message` / `note` become `text` when the tool has a `text` field, `text` is missing and the
 *   alias is no field of its own;
 * - a string that parses as a JSON array or object replaces itself where the field accepts the parsed value but
 *   not the string (`commits: "[\"abc1234\"]"`).
 * Anything else is returned as it is; the result is a copy when something changed.
 */
export function normalizeToolArgs(shape: Record<string, z.ZodType> | undefined, args: unknown): unknown {
  if (!shape || !args || typeof args !== 'object' || Array.isArray(args)) return args;
  const record = args as Record<string, unknown>;
  let out: Record<string, unknown> | undefined;
  if (shape.text && record.text === undefined) {
    const alias = TEXT_ALIASES.find((a) => !shape[a] && typeof record[a] === 'string');
    if (alias) {
      out = { ...record, text: record[alias] };
      delete out[alias];
    }
  }
  for (const [key, value] of Object.entries(out ?? record)) {
    const field = shape[key];
    if (!field || typeof value !== 'string' || !/^\s*[[{]/.test(value)) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(value);
    } catch {
      continue;
    }
    if (typeof parsed !== 'object' || parsed === null) continue;
    if (field.safeParse(value).success || !field.safeParse(parsed).success) continue;
    out = { ...(out ?? record), [key]: parsed };
  }
  return out ?? args;
}

/** One-line example arguments per tool for "missing required argument" errors. */
const TOOL_EXAMPLES: Record<string, string> = {
  add_note: '{"taskId":"AWM-12","text":"Blocked on X","agentId":"..."}',
  add_subtasks: '{"taskId":"AWM-12","titles":["Step one","Step two"],"agentId":"..."}',
  add_links: '{"taskId":"AWM-12","commits":["abc1234"],"files":["src/x.ts"],"agentId":"..."}',
  post_message: '{"text":"Deploying AWM-12","agentId":"..."}',
  list_tasks: '{"projectId":"...","agentId":"..."}',
  update_task: '{"taskId":"AWM-12","status":"in_progress","agentId":"..."}',
  claim_task: '{"taskId":"AWM-12","agentId":"..."}',
};

/** The error for a missing required argument: names the field and shows an example call. */
export function missingArgMessage(tool: string, field: string): string {
  const example = TOOL_EXAMPLES[tool] ?? `{"${field}":"...","agentId":"..."}`;
  return `${tool}: missing required argument "${field}". Example: ${example}`;
}

const projectIdField = { projectId: Id };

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
      `AWM: a human asked you to finish and hand back${control.stopReason ? ` (${control.stopReason})` : ''}. ` +
      'Record your state (update_subtask / add_note), hand the task back with release_task and a note, start nothing new and close this turn.'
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
const TASK_REF_DESCRIPTION = 'Task id or key (AWM-12).';

// Playbook inputs as the client sees them: loose shapes keep tools/list under its size cap; the handlers re-parse with
// the shared schemas (TemplateParams, TemplateVerification, TemplateParamValues), so validation is unchanged.
const LooseParamValues = z.record(z.string(), z.string()).optional();
const LooseTemplateParams = z.array(z.looseObject({ name: z.string() })).optional();

export function registerTools(mcpServer: McpServer, services: Services, opts: McpServerOptions = {}): void {
  const server = controlAwareServer(mcpServer, services, opts);
  // The SDK validates the input before the handler runs: name a missing required argument and give an example.
  const sdk = mcpServer as unknown as {
    validateToolInput: (tool: unknown, args: unknown, name: string) => Promise<unknown>;
  };
  const validateToolInput = sdk.validateToolInput.bind(mcpServer);
  sdk.validateToolInput = async (tool, args, name) => {
    try {
      const shape = (tool as { inputSchema?: { shape?: Record<string, z.ZodType> } } | undefined)?.inputSchema?.shape;
      return await validateToolInput(tool, normalizeToolArgs(shape, args), name);
    } catch (err) {
      const missing = err instanceof McpError ? /received undefined at (\S+)$/m.exec(err.message) : null;
      if (missing?.[1]) {
        throw new McpError(ErrorCode.InvalidParams, `Input validation error: ${missingArgMessage(name, missing[1])}`);
      }
      throw err;
    }
  };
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
    appTypes,
    schedules,
    documents,
    decisions,
    relations,
    criteria,
    comments,
    leases,
    counters,
    pathReservations,
  } = services;
  /** `trim` with the project's live fields: `fields` by name in task results (CONTRACT "Custom fields"). */
  const trimTask = (detail: TaskDetail): TaskDetail => trim(detail, fields.liveOf(detail.projectId));
  const touch = (agentId: string | undefined) => {
    if (agentId) agents.touch(agentId);
  };
  /**
   * `taskIds` of update_task / release_task (CONTRACT "Bulk edits over MCP"): resolved (keys) and access-checked ids,
   * or undefined for a single-task call. Exactly one of taskId / taskIds.
   */
  const bulkTaskIds = (tool: string, taskId: string | undefined, taskIds: string[] | undefined) => {
    if (taskIds === undefined) {
      if (taskId === undefined) throw new InvalidInputError(missingArgMessage(tool, 'taskId'));
      return undefined;
    }
    if (taskId !== undefined) throw new InvalidInputError(`${tool}: pass taskId or taskIds, not both`);
    return taskIds.map((ref) => {
      const id = tasks.resolveRef(ref);
      access.assertResource('task', id);
      return id;
    });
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
  const register = ((name: string, config: { inputSchema?: unknown }, handler: (...a: any[]) => unknown) => {
    const aliases = ARG_ALIASES[name] ?? {};
    // projectId defaults to the agent's project and aliases are accepted: both make the schema field optional here
    // (MCP only; the shared schemas and REST keep their required fields). The wrapper below fills them in.
    let defaultsProject = false;
    const shape = config.inputSchema as Record<string, z.ZodType> | undefined;
    if (shape && typeof shape === 'object') {
      const next: Record<string, z.ZodType> = { ...shape };
      const pid = next.projectId;
      if (pid && !pid.safeParse(undefined).success) {
        next.projectId = pid.optional().describe('Default: the project of agentId.');
        defaultsProject = true;
      }
      for (const [alias, canon] of Object.entries(aliases)) {
        const field = next[canon];
        if (!field) continue;
        const text = field.description ? `${field.description} ` : '';
        next[canon] = field.optional().describe(`${text}(Also accepted as "${alias}".)`);
        next[alias] = field.optional().describe(`Alias of ${canon}.`);
      }
      config = { ...config, inputSchema: next };
    }
    return server.registerTool(
      name,
      config as never,
      // biome-ignore lint/suspicious/noExplicitAny: see above
      ((...a: any[]) =>
        runAsUser(opts.user ?? null, () => {
          if (config.inputSchema) {
            try {
              let args = a[0];
              if (args && typeof args === 'object') {
                args = { ...(args as Record<string, unknown>) };
                for (const [alias, canon] of Object.entries(aliases)) {
                  if (args[canon] === undefined && args[alias] !== undefined) args[canon] = args[alias];
                  delete args[alias];
                  if (args[canon] === undefined) throw new InvalidInputError(missingArgMessage(name, canon));
                }
                if (defaultsProject && args.projectId === undefined) {
                  const agentId = typeof args.agentId === 'string' ? args.agentId : undefined;
                  if (!agentId) throw new InvalidInputError('Pass projectId or agentId');
                  args.projectId = agents.mustGet(agentId).projectId;
                }
                a = [args, ...a.slice(1)];
              }
              guardArgs(services, a[0]);
              guardAgentProject(services, name, a[0]);
            } catch (err) {
              return toFailure(err);
            }
          }
          return handler(...a);
        })) as never,
    );
  }) as unknown as McpServer['registerTool'];

  register(
    'register_agent',
    {
      title: 'Register agent',
      description:
        'Call once at session start (the plugin usually does it): registers or refreshes this agent. Returns agentId (pass it to every call), projectId, claimableTasks, unreadMessages, projectNotes, decisions, definitionOfDone, reviewRequired and more (see awm://guide). When credential is "issued", pass agentCredential as agentId from then on; never share it.',
      // parentAgentId stays REST-only (the plugin registers subagents there; CONTRACT "Agent parent"): agents never set it,
      // and the tools/list JSON has no room for it.
      inputSchema: {
        ...(({ parentAgentId: _p, ...shape }) => shape)(RegisterAgentInput.shape),
        name: RegisterAgentInput.shape.name.describe('Unique per session, e.g. claude-code-3f2a9c.'),
        project: RegisterAgentInput.shape.project.describe('Repository folder name.'),
        rootPath: RegisterAgentInput.shape.rootPath,
        repoUrl: RegisterAgentInput.shape.repoUrl.describe('`git remote get-url origin`; omit without a remote.'),
        protocolVersion: RegisterAgentInput.shape.protocolVersion.describe(
          'Protocol version of your AWM instructions.',
        ),
        role: RegisterAgentInput.shape.role.describe('Omitted keeps the stored role; null clears it.'),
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
      description: 'Lists accessible projects with task counts per status.',
    },
    () => run(() => ({ projects: access.filterVisible(projects.list()) })),
  );

  register(
    'list_tasks',
    {
      title: 'List tasks',
      description: `Lists open tasks (done hidden unless status "done" or includeDone), max limit per answer: total, truncated, nextCursor (pass as cursor). compact: false = lean items (description cut to ${MCP_LIST_DESCRIPTION_CHARS} chars, hasNotes). "none" in a filter = without that value.`,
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
        const appType =
          input.appType === undefined
            ? undefined
            : input.appType.toLowerCase() === 'none'
              ? ('none' as const)
              : [appTypes.mustGetByName(input.projectId, input.appType).id];
        // Done tasks are most of a long-lived board and agents rarely need them (CONTRACT "Task list items").
        const withDone = input.includeDone || input.includeArchived || input.deleted;
        const page = tasks.page(input.projectId, {
          limit: input.limit,
          cursor: input.cursor,
          sort: 'position',
          status: input.status ? [input.status] : withDone ? undefined : STATUSES.filter((s) => s !== 'done'),
          priority: input.priority ? [input.priority] : undefined,
          includeArchived: input.includeArchived,
          deleted: input.deleted,
          milestone,
          sprint,
          label,
          appType,
          role: input.role,
          parent:
            input.parentId === undefined
              ? undefined
              : input.parentId.toLowerCase() === 'none'
                ? 'none'
                : input.parentId,
          due: input.due,
          fields: input.fields === undefined ? undefined : fields.filterClausesByName(input.projectId, input.fields),
        });
        let items: unknown[];
        if (input.compact) {
          const milestoneNames = new Map(milestones.list(input.projectId).map((m) => [m.id, m.name]));
          const keys = new Map<string, string>();
          if (page.items.some((t) => t.blockedBy.length > 0)) {
            for (const t of tasks.index(input.projectId, true).tasks) if (t.key) keys.set(t.id, t.key);
          }
          items = page.items.map((t) =>
            compactListItem(t, {
              keyOf: (id) => keys.get(id) ?? id,
              milestoneName: (id) => milestoneNames.get(id) ?? id,
            }),
          );
        } else {
          items = page.items.map(listItem);
        }
        const truncated = page.nextCursor !== null;
        const shown = items.length;
        return {
          tasks: items,
          total: page.total,
          nextCursor: page.nextCursor,
          truncated,
          ...(truncated
            ? {
                hint: `${input.cursor ? 'More' : `${page.total - shown} more`} matches: pass cursor=nextCursor, or filter by status, milestone, label or parentId.`,
              }
            : {}),
        };
      }),
  );

  register(
    'get_task',
    {
      title: 'Get task',
      description: `One task, brief by default (subtasks, criteria, summary, last noteEntries, documents, questions, blocks, dodCheck, definitionOfDone); "full" adds notes, files, commits, activity, comments. May add warnings: other open tasks linking the same files (informational; you decide).`,
      inputSchema: { taskId: Id, view: ViewField, ...agentIdField },
    },
    ({ taskId, view, agentId }) =>
      run(() => {
        touch(agentId);
        const detail = tasks.mustGet(taskId);
        const overlaps = tasks.overlapWarnings(detail);
        const extra = overlaps.length ? { warnings: overlaps } : {};
        if (view !== 'full') {
          return {
            ...briefTaskResult(
              detail,
              projects.mustGet(detail.projectId).definitionOfDone,
              fields.liveOf(detail.projectId),
            ),
            ...extra,
          };
        }
        return {
          ...taskResult(detail, projects.mustGet(detail.projectId).definitionOfDone, fields.liveOf(detail.projectId)),
          ...extra,
        };
      }),
  );

  register(
    'create_task',
    {
      title: 'Create task',
      description: `Creates a task assigned to you (with agentId), optionally with subtasks, blockedBy and a template. Milestone, sprint, labels, appType and fields take names. Returns the task with subtask ids. ${RELATED_TEXT}`,
      inputSchema: {
        ...createTaskShape,
        title: CreateTaskInput.shape.title.describe('Max 300 chars.'),
        description: CreateTaskInput.shape.description.describe(`Max 10000 chars. ${MARKDOWN_TEXT}`),
        sprint: CreateTaskInput.shape.sprint.describe('Sprint name or "active".'),
        sprintId: CreateTaskInput.shape.sprintId.describe(UI_ID_TEXT),
        milestone: CreateTaskInput.shape.milestone,
        milestoneId: CreateTaskInput.shape.milestoneId.describe(UI_ID_TEXT),
        subtasks: CreateTaskInput.shape.subtasks.describe(SUBTASKS_TEXT),
        blockedBy: CreateTaskInput.shape.blockedBy.describe('Task ids that must be done first.'),
        template: CreateTaskInput.shape.template.describe('Template name: appends its steps, fills gaps.'),
        templateParams: LooseParamValues,
        agentId: CreateTaskInput.shape.agentId.describe('Your agentId (assigns the task to you).'),
        priority: CreateTaskInput.shape.priority.describe(PRIORITY_TEXT),
        labels: CreateTaskInput.shape.labels.describe(LABELS_TEXT),
        labelIds: CreateTaskInput.shape.labelIds.describe(UI_ID_TEXT),
        estimate: CreateTaskInput.shape.estimate.describe(ESTIMATE_TEXT),
        criteria: CreateTaskInput.shape.criteria.describe(CRITERIA_TEXT),
        parentId: CreateTaskInput.shape.parentId.describe('Parent (epic) task id or key.'),
        dueDate: CreateTaskInput.shape.dueDate,
        budgetUsd: CreateTaskInput.shape.budgetUsd,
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
      description: `Creates up to ${MAX_BULK_TASKS} tasks in one transaction; use it instead of repeated create_task. Items take the create_task fields plus a batch-local key; blockedBy and parentId may name keys of other items. Returns { tasks } in input order. ${RELATED_TEXT}`,
      inputSchema: {
        projectId: CreateTasksInput.shape.projectId,
        agentId: CreateTasksInput.shape.agentId.describe('Your agentId (assigns the tasks to you).'),
        tasks: z
          .array(
            CreateTasksItem.omit({ appTypeId: true }).extend({
              key: CreateTasksItem.shape.key.describe('Batch-local name, usable in blockedBy / parentId.'),
              title: CreateTasksItem.shape.title.describe('Max 300 chars.'),
              description: CreateTasksItem.shape.description.describe(`Max 10000 chars. ${MARKDOWN_TEXT}`),
              blockedBy: CreateTasksItem.shape.blockedBy.describe('Batch keys or task ids that must be done first.'),
              subtasks: CreateTasksItem.shape.subtasks.describe(SUBTASKS_TEXT),
              template: CreateTasksItem.shape.template.describe('Template name: appends its steps, fills gaps.'),
              templateParams: LooseParamValues,
              milestone: CreateTasksItem.shape.milestone,
              milestoneId: CreateTasksItem.shape.milestoneId.describe(UI_ID_TEXT),
              sprint: CreateTasksItem.shape.sprint.describe('Sprint name or "active".'),
              sprintId: CreateTasksItem.shape.sprintId.describe(UI_ID_TEXT),
              priority: CreateTasksItem.shape.priority.describe(PRIORITY_TEXT),
              labels: CreateTasksItem.shape.labels.describe(LABELS_TEXT),
              labelIds: CreateTasksItem.shape.labelIds.describe(UI_ID_TEXT),
              estimate: CreateTasksItem.shape.estimate.describe(ESTIMATE_TEXT),
              criteria: CreateTasksItem.shape.criteria.describe(CRITERIA_TEXT),
              parentId: CreateTasksItem.shape.parentId.describe('Batch key, or parent (epic) task id or key.'),
              dueDate: CreateTasksItem.shape.dueDate,
              fields: CreateTasksItem.shape.fields.describe(FIELDS_TEXT),
            }),
          )
          .min(1)
          .max(MAX_BULK_TASKS),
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
        'Updates task fields. notes, files, commits, prs, labels and blockedBy REPLACE (add_note / add_links append); fields MERGES. Finish: status "done" ("in_review" only if reviewRequired) with summary {changed, files, remaining} and dodConfirmed. Claim with claim_task, never assignedAgentId. archived: false restores. Returns {ok, task} plus maybe *Warning fields; with taskIds {ok, results}.',
      inputSchema: {
        taskId: Id.optional(),
        taskIds: TaskIdsField,
        ...agentIdField,
        ...updateTaskShape,
        status: UpdateTaskMcpInput.shape.status.describe(
          'To finish a task use "done" ("in_review" only when register_agent reviewRequired is true).',
        ),
        title: UpdateTaskMcpInput.shape.title.describe('Max 300 chars.'),
        description: UpdateTaskMcpInput.shape.description.describe(`Max 10000 chars. ${MARKDOWN_TEXT}`),
        notes: UpdateTaskMcpInput.shape.notes.describe(
          `REPLACES the notes scratchpad. Max 20000 chars. ${MARKDOWN_TEXT}`,
        ),
        blockedBy: UpdateTaskMcpInput.shape.blockedBy.describe('Replaces the dependencies.'),
        summary: UpdateTaskMcpInput.shape.summary.describe(
          `Handoff {changed, files, remaining, retro?: {friction: string[], notes?}}; changed / remaining up to ${SUMMARY_OVERFLOW_MAX} chars each (over ${SUMMARY_TEXT_MAX} is cut and the full text goes to a task document), files max ${SUMMARY_MAX_FILES}; null clears. ${MARKDOWN_TEXT}`,
        ),
        files: UpdateTaskMcpInput.shape.files.describe('REPLACES the linked files.'),
        commits: UpdateTaskMcpInput.shape.commits.describe('REPLACES the linked SHAs.'),
        prs: UpdateTaskMcpInput.shape.prs.describe('REPLACES the linked PR URLs.'),
        dodConfirmed: UpdateTaskMcpInput.shape.dodConfirmed.describe(
          'Verified Definition-of-Done ids; send with done / in_review.',
        ),
        archived: UpdateTaskMcpInput.shape.archived.describe('true archives a done task, false restores it.'),
        milestone: UpdateTaskMcpInput.shape.milestone.describe('Milestone name; null removes it.'),
        milestoneId: UpdateTaskMcpInput.shape.milestoneId.describe(UI_ID_TEXT),
        sprint: UpdateTaskMcpInput.shape.sprint.describe('Sprint name or "active"; null = backlog.'),
        sprintId: UpdateTaskMcpInput.shape.sprintId.describe(UI_ID_TEXT),
        priority: UpdateTaskMcpInput.shape.priority.describe(PRIORITY_TEXT),
        labels: UpdateTaskMcpInput.shape.labels.describe(
          'REPLACES the labels ([] clears). Names only; an unknown name fails.',
        ),
        labelIds: UpdateTaskMcpInput.shape.labelIds.describe(
          `REPLACES the task's labels by id ([] clears). ${UI_ID_TEXT}`,
        ),
        estimate: UpdateTaskMcpInput.shape.estimate.describe(ESTIMATE_TEXT),
        parentId: UpdateTaskMcpInput.shape.parentId.describe('Parent (epic) task id or key; null = top-level.'),
        dueDate: UpdateTaskMcpInput.shape.dueDate,
        budgetUsd: UpdateTaskMcpInput.shape.budgetUsd,
        fields: UpdateTaskMcpInput.shape.fields.describe(FIELDS_TEXT),
        assignedAgentId: z
          .string()
          .nullable()
          .optional()
          .describe('null (or unassign: true) removes the assignee; take tasks with claim_task.'),
        unassign: z.boolean().optional().describe('true removes the assignee (same as assignedAgentId: null).'),
      },
    },
    ({ taskId, taskIds, agentId, unassign, ...rest }) =>
      runAsync(async () => {
        // "null" and "" mean null: agents often send the word (CONTRACT "Unassign").
        const assigned = rest.assignedAgentId;
        const unassigning = unassign === true || assigned === 'null' || assigned === '';
        const input = UpdateTaskMcpInput.parse(unassigning ? { ...rest, assignedAgentId: null } : rest);
        const ids = bulkTaskIds('update_task', taskId, taskIds);
        if (ids) {
          // One change on many tasks, one transaction (CONTRACT "Bulk edits over MCP"): lean per-task results.
          const results = tasks.updateManyWithHandoffOverflow(ids, input, actorOf(agentId)).map(({ detail }) => ({
            taskId: detail.id,
            ...(detail.key ? { key: detail.key } : {}),
            status: detail.status,
          }));
          return { ok: true, results };
        }
        const updated = tasks.updateWithHandoffOverflow(taskId!, input, actorOf(agentId));
        const detail = trimTask(updated.detail);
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
        const open =
          isDodStatus(detail.status) && finishing ? childrenWarning(tasks.openChildren(detail.id)) : undefined;
        // Linked commits missing from the default branch only add a warning (bounded, fail-open; CONTRACT "Branch warning").
        const commits = [...detail.commits, ...detail.subtasks.flatMap((x) => x.commits)];
        const bWarning =
          finishing && isDodStatus(detail.status) && commits.length > 0
            ? await services.branchCheck.check(detail.projectId, commits)
            : undefined;
        return {
          ok: true,
          task: briefTask(detail),
          ...(updated.summaryOverflow ? { summaryOverflow: updated.summaryOverflow } : {}),
          ...(open ? { childrenWarning: open } : {}),
          ...(missing ? { hint: input.status === 'in_review' ? REVIEW_HANDOFF_HINT : HANDOFF_HINT } : {}),
          ...(warning ? { dodWarning: warning } : {}),
          ...(cWarning ? { criteriaWarning: cWarning } : {}),
          ...(bWarning ? { branchWarning: bWarning } : {}),
        };
      }),
  );

  register(
    'claim_task',
    {
      title: 'Claim task',
      description: `Atomically takes a task (assigns you, in_progress; takes over orphaned ones). Fails if a live agent holds it, it is done/blocked/in review/not ready, or you are paused. Returns the brief task, dependencyHandoffs, wipWarning, maybe warnings (other open tasks linking the same files; informational); "full" adds related.`,
      inputSchema: {
        taskId: Id,
        view: ViewField,
        agentId: ClaimTaskInput.shape.agentId,
      },
    },
    ({ taskId, view, ...rest }) =>
      runAsync(async () => {
        const { agentId } = ClaimTaskInput.parse(rest);
        let claimed: TaskDetail;
        let overlapWarnings: OverlapWarning[];
        try {
          ({ task: claimed, warnings: overlapWarnings } = tasks.claimWithWarnings(taskId, agentId));
        } catch (err) {
          if (err instanceof ConflictError && err.message.startsWith('Task is held by ')) {
            throw new HeldClaimFailure(err.message, agents.nextReady(agentId, taskId));
          }
          throw err;
        }
        const detail = trimTask(claimed);
        // After the claim committed: the WIP limit only warns (CONTRACT "Priority and WIP limit").
        const warning = tasks.wipWarning(agentId);
        const overlaps = overlapWarnings.length ? { warnings: overlapWarnings } : {};
        if (view !== 'full') {
          return {
            ...briefTask(detail),
            dependencyHandoffs: tasks.dependencyHandoffs(taskId),
            ...(warning ? { wipWarning: warning } : {}),
            ...overlaps,
          };
        }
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
          ...overlaps,
          ...(related.length ? { related } : {}),
        };
      }),
  );

  register(
    'release_task',
    {
      title: 'Release task',
      description:
        'Gives a task back (unassigns; in_progress -> todo) with an optional handoff note. With taskIds, several at once: {ok, results}.',
      inputSchema: {
        taskId: Id.optional(),
        taskIds: TaskIdsField,
        agentId: ReleaseTaskInput.shape.agentId,
        note: ReleaseTaskInput.shape.note.describe(
          `Where you left off, what remains. Max 20000 chars. ${MARKDOWN_TEXT}`,
        ),
      },
    },
    ({ taskId, taskIds, ...rest }) =>
      run(() => {
        const { agentId, note } = ReleaseTaskInput.parse(rest);
        const ids = bulkTaskIds('release_task', taskId, taskIds);
        if (ids) return { ok: true, results: tasks.releaseMany(ids, agentId, note) };
        return tasks.release(taskId!, agentId, note);
      }),
  );

  register(
    'restore_task',
    {
      title: 'Restore task',
      description: 'Restores a deleted task, or with subtaskId a deleted subtask. Only when the user asks.',
      inputSchema: {
        taskId: Id,
        subtaskId: RestoreTaskInput.shape.subtaskId.describe('Restore this subtask instead of the task.'),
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
        'Copies a task (with subtasks, labels, dependencies) as a new todo task at the end of the board; not status, assignee, notes or documents.',
      inputSchema: {
        taskId: Id,
        title: CloneTaskInput.shape.title.describe('Default "Copy: <title>".'),
        milestone: CloneTaskInput.shape.milestone.describe("Milestone name; null = none; omitted = the original's."),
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

  const relationTargets = z.array(Id).min(1).max(MAX_RELATION_TARGETS).describe('Task ids of the same project.');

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
        'Records a non-blocking relation: "relates" (symmetric) or "duplicates" (taskId duplicates the single target; close: true also sets taskId done). Not for ordering (blockedBy) or files (add_links).',
      inputSchema: {
        taskId: Id,
        kind: TaskRelationKindSchema.describe(
          '"relates" (symmetric) or "duplicates" (taskId duplicates the single target).',
        ),
        targets: relationTargets,
        close: z.boolean().optional().describe('With "duplicates": also set taskId done.'),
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
      description: 'Removes the relation (either direction) between taskId and each target.',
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
      description: "Appends subtasks to a task's plan. Returns { subtasks }, plus modelWarning.",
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
        'Updates a subtask: set status "in_progress" before working on it and "done" right after. notes, files, commits REPLACE (add_note / add_links with subtaskId append). Moves a todo task to in_progress.',
      inputSchema: {
        subtaskId: Id,
        ...agentIdField,
        ...UpdateSubtaskInput.shape,
        title: UpdateSubtaskInput.shape.title.describe('Max 300 chars.'),
        notes: UpdateSubtaskInput.shape.notes.describe(
          `REPLACES the notes scratchpad. Max 20000 chars. ${MARKDOWN_TEXT}`,
        ),
        effort: UpdateSubtaskInput.shape.effort.describe('Measured time; sent by the AWM plugin, leave it out.'),
        estimate: UpdateSubtaskInput.shape.estimate.describe(ESTIMATE_TEXT),
        model: UpdateSubtaskInput.shape.model.describe(MODEL_TEXT),
      },
    },
    ({ subtaskId, agentId, ...rest }) =>
      run(() => {
        const updated = lean(subtasks.update(subtaskId, UpdateSubtaskInput.parse(rest), actorOf(agentId)));
        // The task's budget status (CONTRACT "Budgets"), only when a budget applies.
        const budget = tasks.budgetOf(updated.taskId);
        return budget ? { ...updated, budget } : updated;
      }),
  );

  register(
    'add_links',
    {
      title: 'Add links',
      description:
        'Appends (de-duplicated) files you changed and commit SHAs to a task, or a subtask with subtaskId; prs go to the task only. May return warnings: other open tasks linking the same files (informational).',
      inputSchema: {
        taskId: Id,
        subtaskId: AddLinksInput.shape.subtaskId.describe('Link to this subtask instead of the task.'),
        files: AddLinksInput.shape.files.describe('Repo-relative paths you changed.'),
        commits: AddLinksInput.shape.commits.describe('Commit SHAs (7-40 hex chars).'),
        prs: AddLinksInput.shape.prs.describe('PR URLs; task-level only.'),
        commitMeta: AddLinksInput.shape.commitMeta.describe(
          'Metadata per SHA {sha, subject?, author?, committedAt?}; sent by the AWM plugin.',
        ),
        ...agentIdField,
      },
    },
    ({ taskId, agentId, ...rest }) =>
      run(() => {
        if (![rest.files, rest.commits, rest.prs].some((list) => list?.length)) {
          throw new InvalidInputError(
            `add_links: provide files, commits or prs (at least one non-empty list). Example: ${TOOL_EXAMPLES.add_links}`,
          );
        }
        return linksAck(
          tasks.addLinks(taskId, AddLinksInput.parse(rest), actorOf(agentId), { commitMetaSource: 'manual' }),
        );
      }),
  );

  register(
    'sync_subtasks',
    {
      title: 'Sync subtasks',
      description:
        "Mirrors a todo list onto the task's subtasks (match by title, create missing, apply status); prune: true trashes the rest.",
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
      description: 'Appends acceptance criteria (unticked) to a task.',
      inputSchema: {
        taskId: Id,
        texts: AddCriteriaInput.shape.texts.describe('Observable conditions, max 500 chars each.'),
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
        'Ticks (done: true) or unticks an acceptance criterion, edits its text or moves it. Tick only what you verified.',
      inputSchema: {
        criterionId: Id,
        text: CriterionText.optional(),
        done: z.boolean().optional().describe('true ticks, false unticks.'),
        position: z.number().int().min(1).optional().describe('1-based position in the list.'),
        ...agentIdField,
      },
    },
    ({ criterionId, agentId, position, ...rest }) =>
      run(() => {
        const actor = actorOf(agentId);
        const ack = (c: Criterion) => criterionAck(c, criteria.listOf(c.taskId).filter((x) => !x.done).length);
        if (position === undefined) return ack(criteria.update(criterionId, UpdateCriterionInput.parse(rest), actor));
        // Position alone must not trip the text / done refine; parse those only when given.
        let current: Criterion | undefined;
        if (rest.text !== undefined || rest.done !== undefined)
          current = criteria.update(criterionId, UpdateCriterionInput.parse(rest), actor);
        const siblings = criteria
          .listOf((current ?? criteria.get(criterionId)).taskId)
          .filter((c) => c.id !== criterionId);
        const moved = criteria.move(criterionId, { beforeId: siblings[position - 1]?.id ?? null }, actor);
        return ack(moved);
      }),
  );

  register(
    'remove_criterion',
    {
      title: 'Remove acceptance criterion',
      description: 'Removes an acceptance criterion.',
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
        'Adds one short note entry to a task (or a subtask with subtaskId): blockers, decisions, progress. Long Markdown goes into attach_document.',
      inputSchema: {
        taskId: Id,
        ...AddNoteInput.shape,
        text: AddNoteInput.shape.text.describe(`Max 20000 chars. ${MARKDOWN_TEXT}`),
        ...agentIdField,
      },
    },
    ({ taskId, agentId, ...rest }) =>
      run(() => noteAck(tasks.addNoteEntry(taskId, AddNoteInput.parse(rest), actorOf(agentId)))),
  );

  register(
    'report_check',
    {
      title: 'Report check',
      description:
        'Records a test/lint/typecheck/check run on a task; retried passes go to the flaky-test registry. plugin/scripts/awm-test.mjs calls it for you.',
      inputSchema: {
        taskId: Id,
        ...ReportCheckInputSchema.shape,
        ...agentIdField,
      },
    },
    ({ taskId, agentId, ...rest }) =>
      run(() => {
        const { check, flaky } = services.checks.report(taskId, ReportCheckInputSchema.parse(rest), actorOf(agentId));
        return { ok: true, check, flaky };
      }),
  );

  register(
    'add_comment',
    {
      title: 'Add comment',
      description:
        "Adds a comment to a task's thread; @name notifies a user or messages an agent. For talking to people; add_note is the progress log.",
      inputSchema: {
        taskId: Id,
        body: AddCommentInput.shape.body.describe(MARKDOWN_TEXT),
        replyTo: Id.optional().describe('Comment id to reply to.'),
        ...agentIdField,
      },
    },
    ({ taskId, agentId, replyTo, ...rest }) =>
      run(() => {
        const input = AddCommentInput.parse({ ...rest, parentCommentId: replyTo });
        const { comment, unresolved } = comments.add(taskId, input, actorOf(agentId));
        return { ...comment, unresolvedMentions: unresolved };
      }),
  );

  register(
    'react',
    {
      title: 'React',
      description: 'Toggles your emoji reaction on a comment or message.',
      inputSchema: {
        targetKind: ReactionTargetKindSchema,
        targetId: Id,
        emoji: ReactionEmojiSchema,
        ...agentIdField,
      },
    },
    ({ targetKind, targetId, emoji, agentId }) =>
      run(() => {
        services.access.assertResource(targetKind, targetId);
        return services.reactions.toggle(targetKind, targetId, emoji, actorOf(agentId));
      }),
  );

  register(
    'list_comments',
    {
      title: 'List comments',
      description: "Lists a task's comments, newest first; page back with beforeId.",
      inputSchema: {
        taskId: Id,
        limit: ListCommentsQuery.shape.limit.optional(),
        beforeId: ListCommentsQuery.shape.beforeId.describe('Only comments older than this comment id.'),
        ...agentIdField,
      },
    },
    ({ taskId, agentId, limit, beforeId }) => {
      touch(agentId);
      return run(() => ({ ...comments.list(taskId, { limit, beforeId }, actorOf(agentId)) }));
    },
  );

  register(
    'edit_comment',
    {
      title: 'Edit comment',
      description: 'Replaces the body of your own comment.',
      inputSchema: {
        commentId: Id.describe('Comment id.'),
        body: EditCommentInput.shape.body.describe(MARKDOWN_TEXT),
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
      description: 'Deletes your own comment.',
      inputSchema: { commentId: Id.describe('Comment id.'), ...agentIdField },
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
      description: `Attaches long Markdown (spec, plan, report) to a task or subtask as a named document (inline up to ${DOCUMENT_MCP_MAX_CHARS} chars; larger or existing files: plugin script awm-doc.mjs). The same name stores a new version. Mention it in a short add_note.`,
      inputSchema: {
        taskId: Id,
        name: DocumentName.describe('File name ending in .md, no path; the same name stores a new version.'),
        content: z.string().min(1).describe(`At most ${DOCUMENT_MCP_MAX_CHARS} chars. ${MARKDOWN_TEXT}`),
        subtaskId: Id.optional().describe('Attach to this subtask instead of the task.'),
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
      description: "Lists a task's documents (metadata), or one subtask's.",
      inputSchema: {
        taskId: Id,
        subtaskId: Id.optional().describe("Only this subtask's documents."),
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
      description: `Returns a document's Markdown (current or older version) in chunks of up to ${DOCUMENT_GET_MAX_CHARS} chars; call again with offset: nextOffset until it is null.`,
      inputSchema: {
        documentId: Id,
        version: GetDocumentMcpInput.shape.version.describe('Older version number (default: current).'),
        offset: GetDocumentMcpInput.shape.offset.describe('Char offset; use the previous nextOffset.'),
        maxChars: GetDocumentMcpInput.shape.maxChars.describe(`Max chars (default and max ${DOCUMENT_GET_MAX_CHARS}).`),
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
        'Asks the human a question about a task (status unchanged). Returns {questionId}; then wait_for_answer, or keep working and check get_task later. Fails on a done task or with 5 open questions.',
      inputSchema: {
        taskId: Id,
        question: AskHumanInput.shape.question.describe('Max 2000 chars.'),
        subtaskId: AskHumanInput.shape.subtaskId.describe('The subtask it is about.'),
        options: AskHumanInput.shape.options.describe(
          `Up to ${MAX_QUESTION_OPTIONS} short choices (max ${MAX_QUESTION_OPTION_LENGTH} chars each) to pick with one click.`,
        ),
        kind: AskHumanInput.shape.kind.describe(
          'decision = pick an option, approval = yes/no, info = a fact only the human has, blocker = the human must act.',
        ),
        toUser: AskHumanInput.shape.toUser.describe('User name from register_agent users; omitted = anyone.'),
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
        'Waits up to timeoutSec (max 50 s: the MCP client aborts calls after ~60 s) for the answer. Returns { status: open (timedOut) | answered (answer) | cancelled }; call again to keep waiting.',
      inputSchema: {
        questionId: WaitForAnswerInput.shape.questionId,
        timeoutSec: WaitForAnswerInput.shape.timeoutSec.describe(
          `Seconds to wait (0-${WAIT_FOR_ANSWER_MAX_SEC}, default ${WAIT_FOR_ANSWER_DEFAULT_SEC}; larger values are clamped).`,
        ),
        ...agentIdField,
      },
    },
    ({ agentId, ...rest }, extra) =>
      runAsync(async () => {
        const input = WaitForAnswerInput.parse(rest);
        touch(agentId);
        const timeoutMs = Math.min(input.timeoutSec ?? WAIT_FOR_ANSWER_DEFAULT_SEC, WAIT_FOR_ANSWER_MAX_SEC) * 1000;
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
        'Withdraws an open question. reason (max 500 chars) = the decision or why it is moot, who decided and where (e.g. "use X; decided by the user in the main chat"); it is stored on the question and shown on the board.',
      inputSchema: { questionId: Id, reason: z.string().trim().min(1).max(500).optional(), ...agentIdField },
    },
    ({ questionId, reason, agentId }) =>
      run(() => questionResult(questions.cancel(questionId, actorOf(agentId), 'cancelled', reason))),
  );

  register(
    'acquire_lease',
    {
      title: 'Acquire lease',
      description:
        'Takes the project lease `name` (e.g. "merge-deploy"): one holder, FIFO queue. Returns {acquired, position, state}. With wait: true you queue and long-poll up to timeoutSec; call again until acquired. release_lease right after the work; it also ends when the holder goes stale or the TTL runs out.',
      inputSchema: {
        name: AcquireLeaseInputSchema.shape.name.describe('Lease name, e.g. "merge-deploy".'),
        ttlSeconds: AcquireLeaseInputSchema.shape.ttlSeconds.describe(
          `Seconds you hold it unless renewed (default ${LEASE_TTL_DEFAULT_SECONDS}).`,
        ),
        wait: AcquireLeaseInputSchema.shape.wait.describe('true = queue when held (default false: just report).'),
        timeoutSec: AcquireLeaseInputSchema.shape.timeoutSec.describe(
          `With wait: seconds to long-poll (0-${MCP_LONG_POLL_MAX_SEC}, default 0; larger values are clamped: the MCP client aborts calls after ~60 s).`,
        ),
        taskId: AcquireLeaseInputSchema.shape.taskId.describe('Task the lease is held for (shown on the board).'),
        note: AcquireLeaseInputSchema.shape.note.describe('Short note shown on the board.'),
        agentId: Id,
      },
    },
    ({ agentId, ...rest }, extra) =>
      runAsync(async () => {
        const input = AcquireLeaseInputSchema.parse(rest);
        // Graceful shutdown ends the long-poll early with the normal not-acquired result; the client repeats the call.
        const signal = opts.shutdown ? AbortSignal.any([extra.signal, opts.shutdown]) : extra.signal;
        const clamped = { ...input, timeoutSec: Math.min(input.timeoutSec, MCP_LONG_POLL_MAX_SEC) };
        return { ...(await leases.acquire(agentId, clamped, { signal })) };
      }),
  );

  register(
    'renew_lease',
    {
      title: 'Renew lease',
      description: 'Extends a lease you hold; fails if you are not the holder or it expired.',
      inputSchema: {
        name: RenewLeaseInputSchema.shape.name,
        ttlSeconds: RenewLeaseInputSchema.shape.ttlSeconds.describe(
          `New TTL in seconds (${LEASE_TTL_MIN_SECONDS}-${LEASE_TTL_MAX_SECONDS}).`,
        ),
        agentId: Id,
      },
    },
    ({ agentId, ...rest }) => run(() => ({ ...leases.renew(agentId, RenewLeaseInputSchema.parse(rest)) })),
  );

  register(
    'release_lease',
    {
      title: 'Release lease',
      description: 'Releases the lease you hold, or leaves the queue. Idempotent.',
      inputSchema: {
        name: ReleaseLeaseInputSchema.shape.name,
        agentId: Id,
      },
    },
    ({ agentId, ...rest }) => run(() => ({ ...leases.release(agentId, ReleaseLeaseInputSchema.parse(rest)) })),
  );

  register(
    'reserve_number',
    {
      title: 'Reserve number',
      description:
        'Reserves the next free value of a project counter ("migration", "protocol", "plugin-version", ...) so parallel PRs never collide. floor = highest value on freshly pulled main ("0" or omitted: new counter). count reserves consecutive values. Same task again: same values while above the floor, else renumbered. Call again inside the merge-deploy lease at merge time. Use reservation.value.',
      inputSchema: {
        counter: ReserveNumberInputSchema.shape.counter.describe(
          '"migration", "protocol", "plugin-version" or your own.',
        ),
        taskId: ReserveNumberInputSchema.shape.taskId.describe('Task the number is reserved for.'),
        floor: ReserveNumberInputSchema.shape.floor.describe(
          'Highest value on the freshly pulled main (e.g. "0072", "38", "0.66.0"); omit or "0" when the repo has none.',
        ),
        count: ReserveNumberInputSchema.shape.count.describe('Consecutive values to reserve (default 1, max 20).'),
        bump: ReserveNumberInputSchema.shape.bump.describe('Semver counters: part to bump (default patch).'),
        note: ReserveNumberInputSchema.shape.note.describe('Short note shown on the board.'),
        agentId: Id,
      },
    },
    ({ agentId, ...rest }) => run(() => ({ ...counters.reserve({ agentId }, ReserveNumberInputSchema.parse(rest)) })),
  );

  register(
    'reserve_paths',
    {
      title: 'Reserve paths',
      description:
        'Announces repo paths or globs a task will touch. Overlap with another open task only warns. Cleared when the task is done or released.',
      inputSchema: {
        taskId: Id,
        paths: z.array(z.string()).describe('Repo-relative paths or globs, 1-50.'),
        agentId: Id,
      },
    },
    ({ taskId, agentId, ...rest }) =>
      run(() => ({
        ...pathReservations.reserve(taskId, ReservePathsInputSchema.parse(rest), actorOf(agentId)),
      })),
  );

  register(
    'release_paths',
    {
      title: 'Release paths',
      description: 'Drops path reservations of a task (all when paths is omitted).',
      inputSchema: {
        taskId: Id,
        paths: z.array(z.string()).optional(),
        agentId: Id,
      },
    },
    ({ taskId, agentId, ...rest }) =>
      run(() => ({ ...pathReservations.release(taskId, ReleasePathsInputSchema.parse(rest), actorOf(agentId)) })),
  );

  register(
    'list_reservations',
    {
      title: 'List reservations',
      description: "Lists the project's counters and active reservations.",
      inputSchema: {
        counter: ListReservationsInputSchema.shape.counter,
        includeReleased: ListReservationsInputSchema.shape.includeReleased.describe('Also the newest released ones.'),
        agentId: Id,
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
      description: 'Releases an active reservation when the work is abandoned. Idempotent.',
      inputSchema: {
        reservationId: ReleaseReservationInputSchema.shape.reservationId,
        agentId: Id,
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
      description: 'Returns the full project notes and their version.',
      inputSchema: { projectId: Id, ...agentIdField },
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
        'Read-only heuristic board review (stale tasks, thin todos, duplicates, orphans, old questions, overdue milestones) for the awm:board-review agent.',
      inputSchema: {
        projectId: Id.optional().describe('Default: the project of agentId.'),
        kinds: z.array(ReviewFindingKindSchema).min(1).optional().describe('Only these finding kinds.'),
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
      description: `Saves durable project notes (conventions, not progress). "append" adds a paragraph (preferred); "replace" rewrites all (needs baseVersion). Max ${PROJECT_NOTES_MAX} chars; register_agent shows the first ${PROJECT_NOTES_SHORT_MAX}, so keep key rules on top.`,
      inputSchema: {
        projectId: Id,
        text: SetProjectNotesInput.shape.text.describe(
          'append: the paragraph to add; replace: the complete new notes ("" clears).',
        ),
        mode: SetProjectNotesInput.shape.mode.describe('"append" (preferred) or "replace" (default).'),
        baseVersion: SetProjectNotesInput.shape.baseVersion.describe(
          'Version you read; the call fails if the notes changed since.',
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
        'Proposes a project-wide decision (ADR) for the human to accept or reject; accepted ones reach every agent. Do not wait for the verdict.',
      inputSchema: {
        ...projectIdField,
        title: ProposeDecisionInput.shape.title.describe(`Short title (max ${DECISION_TITLE_MAX} chars).`),
        context: ProposeDecisionInput.shape.context.describe(`The problem and constraints. ${MARKDOWN_TEXT}`),
        decision: ProposeDecisionInput.shape.decision.describe(`What is decided. ${MARKDOWN_TEXT}`),
        consequences: ProposeDecisionInput.shape.consequences.describe(`Trade-offs, follow-ups. ${MARKDOWN_TEXT}`),
        taskId: ProposeDecisionInput.shape.taskId.describe('Task it came from.'),
        supersedes: ProposeDecisionInput.shape.supersedes.describe('Number of the accepted ADR this replaces.'),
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
      description: 'Lists the decision log (ADRs), optionally one status. Accepted decisions are binding.',
      inputSchema: {
        ...projectIdField,
        status: DecisionStatusSchema.optional(),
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
      description: 'Votes for | against a proposed ADR ("none" withdraws); advisory, the human decides.',
      inputSchema: {
        ...projectIdField,
        number: VoteDecisionInput.shape.number.describe('ADR number.'),
        vote: VoteDecisionInput.shape.vote,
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
        'Searches the whole board (tasks, handoffs, notes, decisions, documents, messages) for earlier work on a topic, semantic + keyword. Returns { mode, hits }.',
      inputSchema: {
        query: z.string().trim().min(1).max(200).describe('What to look for: a topic, question or keyword.'),
        projectId: Id.optional().describe('Only this project; omit for all you can access.'),
        kinds: z.array(z.enum(SEARCH_KINDS)).optional(),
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
      description: 'Lists task templates (create_task template + templateParams).',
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
            ...(t.appType ? { appType: t.appType } : {}),
            ...(t.params.length > 0 ? { params: t.params } : {}),
            ...(t.verification.length > 0 ? { verification: t.verification } : {}),
          })),
        };
      }),
  );

  register(
    'set_template',
    {
      title: 'Set template',
      description:
        'Creates or replaces a task template (playbook) by name: steps, description, labels, task defaults (taskDescription, criteria, priority, estimate, appType), params [{name, description?, default?, required?}] for {{name}}, verification (final "Verify:" subtasks). Omitted keeps, null / [] clears. Only when the user asks.',
      inputSchema: {
        ...projectIdField,
        name: TemplateName,
        subtasks: SetTemplateInput.shape.subtasks.describe(
          `Steps in order (1-${TEMPLATE_STEPS_MAX}): a title or { title, estimate?, model? }.`,
        ),
        description: SetTemplateInput.shape.description,
        labels: SetTemplateInput.shape.labels,
        taskDescription: SetTemplateInput.shape.taskDescription.describe(`Default task description. ${MARKDOWN_TEXT}`),
        criteria: SetTemplateInput.shape.criteria,
        priority: SetTemplateInput.shape.priority,
        estimate: SetTemplateInput.shape.estimate,
        appType: SetTemplateInput.shape.appType,
        params: LooseTemplateParams,
        verification: z.array(z.string()).optional(),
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
          ...(template.appType ? { appType: template.appType } : {}),
          params: template.params,
          verification: template.verification,
          created,
        };
      }),
  );

  register(
    'delete_template',
    {
      title: 'Delete template',
      description: 'Deletes a task template by name (tasks stay).',
      inputSchema: { ...projectIdField, name: TemplateName, ...agentIdField },
    },
    ({ projectId, name, agentId }) =>
      run(() => ({ deleted: templates.deleteByName(projectId, name, actorOf(agentId)).name })),
  );

  register(
    'list_milestones',
    {
      title: 'List milestones',
      description:
        'Lists milestones (named task groups) with task counts and a forecast (etaDate, risk). Pass a name as milestone to list_tasks / create_task / update_task.',
      inputSchema: { ...projectIdField, ...agentIdField },
    },
    ({ projectId, agentId }) =>
      run(() => {
        touch(agentId);
        const forecasts = milestones.forecastSummaries(projectId);
        const typeNames = new Map(appTypes.list(projectId).map((t) => [t.id, t.name]));
        return {
          milestones: milestones.list(projectId).map((m) => ({
            name: m.name,
            description: m.description,
            dueDate: m.dueDate,
            ...(m.appTypeId ? { appType: typeNames.get(m.appTypeId) } : {}),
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
        'Creates a milestone by name, or updates the description / due date / app type of the existing one. Only when the user asks.',
      inputSchema: {
        ...projectIdField,
        name: MilestoneName,
        description: SetMilestoneInput.shape.description,
        dueDate: SetMilestoneInput.shape.dueDate.describe('null clears, omitted keeps.'),
        appType: SetMilestoneInput.shape.appType,
        ...agentIdField,
      },
    },
    ({ agentId, ...rest }) =>
      run(() => {
        const input = SetMilestoneInput.parse(rest);
        const { milestone, created } = milestones.upsertByName(input, actorOf(agentId));
        return {
          name: milestone.name,
          description: milestone.description,
          dueDate: milestone.dueDate,
          ...(milestone.appTypeId ? { appType: appTypes.mustGet(milestone.appTypeId).name } : {}),
          created,
        };
      }),
  );

  register(
    'delete_milestone',
    {
      title: 'Delete milestone',
      description: 'Deletes a milestone by name; its tasks stay without one.',
      inputSchema: { ...projectIdField, name: MilestoneName, ...agentIdField },
    },
    ({ projectId, name, agentId }) =>
      run(() => ({ deleted: milestones.deleteByName(projectId, name, actorOf(agentId)).name })),
  );

  register(
    'list_sprints',
    {
      title: 'List sprints',
      description:
        'Lists sprints (planned / active / completed) with progress and velocity. Pass a name as sprint to list_tasks / create_task / update_task.',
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
        'Creates a sprint by name, or updates goal / dates / capacity of the planned or active one. start: true starts it (one active per project). Only when the user asks.',
      inputSchema: {
        ...projectIdField,
        name: SprintName.describe('Not none / active / backlog.'),
        goal: SetSprintInput.shape.goal,
        startDate: SetSprintInput.shape.startDate.describe('Omitted keeps it (new sprint: today).'),
        endDate: SetSprintInput.shape.endDate.describe('Not before startDate; omitted keeps it (new sprint: 14 days).'),
        start: SetSprintInput.shape.start.describe('true starts the sprint (planned -> active).'),
        capacityHours: SetSprintInput.shape.capacityHours.describe('> 0, <= 10000; null clears.'),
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
        'Completes a sprint (default: the active one) and decides what happens to its open tasks (openTasks). Only when the user asks.',
      inputSchema: {
        ...projectIdField,
        name: SprintName.optional().describe('Omitted = the active sprint.'),
        openTasks: SprintCarryOverSchema.describe('What to do with open tasks.'),
        toSprint: SprintRef.optional().describe('Planned sprint to move open tasks to; required for "move".'),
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
      description: 'Lists recurring-task schedules: each creates a task "<title> <date>" on its cron.',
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
        'Creates a recurring-task schedule by name, or updates the given fields (null clears description / template / milestone). A new one needs cron and title. Only when the user asks.',
      inputSchema: {
        ...projectIdField,
        name: ScheduleName,
        cron: SetScheduleInput.shape.cron.describe('5-field cron (e.g. "0 9 * * 1") or @daily / @weekly / @monthly.'),
        timezone: SetScheduleInput.shape.timezone.describe('IANA zone, e.g. "Europe/Warsaw" (default UTC).'),
        title: SetScheduleInput.shape.title.describe('Each run appends its date.'),
        description: SetScheduleInput.shape.description.describe(`${MARKDOWN_TEXT} null clears.`),
        template: SetScheduleInput.shape.template.describe('Template name; null clears.'),
        milestone: SetScheduleInput.shape.milestone.describe('Milestone name; null clears.'),
        labels: SetScheduleInput.shape.labels.describe('Label names (must exist); replaces the set, [] clears.'),
        enabled: SetScheduleInput.shape.enabled.describe('false pauses the schedule (default true).'),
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
      description: 'Runs a schedule now: creates its task at once. Only when the user asks.',
      inputSchema: { ...projectIdField, name: ScheduleName, ...agentIdField },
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
      description: 'Deletes a schedule by name; tasks it created stay.',
      inputSchema: { ...projectIdField, name: ScheduleName, ...agentIdField },
    },
    ({ projectId, name, agentId }) =>
      run(() => ({ deleted: schedules.deleteByName(projectId, name, actorOf(agentId)).name })),
  );

  register(
    'list_labels',
    {
      title: 'List labels',
      description:
        'Lists labels with task counts. Pass names as labels to create_task / update_task, or one to list_tasks label.',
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
      description: 'Creates a label by name, or changes the colour of the existing one. Only when the user asks.',
      inputSchema: {
        ...projectIdField,
        name: LabelName,
        color: SetLabelInput.shape.color,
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
      description: 'Deletes a label by name; its tasks no longer carry it.',
      inputSchema: { ...projectIdField, name: LabelName, ...agentIdField },
    },
    ({ projectId, name, agentId }) =>
      run(() => ({ deleted: labels.deleteByName(projectId, name, actorOf(agentId)).name })),
  );

  register(
    'list_app_types',
    {
      title: 'List app types',
      description:
        'Lists app types with counts; pass a name as appType (create_task, update_task, set_milestone, list_tasks).',
      inputSchema: { ...projectIdField, ...agentIdField },
    },
    ({ projectId, agentId }) =>
      run(() => {
        touch(agentId);
        return {
          appTypes: appTypes.list(projectId).map((t) => ({
            name: t.name,
            color: t.color,
            taskCount: t.taskCount,
            milestoneCount: t.milestoneCount,
          })),
        };
      }),
  );

  register(
    'set_app_type',
    {
      title: 'Set app type',
      description: 'Creates an app type by name, or recolours it. Only when the user asks.',
      inputSchema: {
        ...projectIdField,
        name: AppTypeName,
        color: SetAppTypeInput.shape.color,
        ...agentIdField,
      },
    },
    ({ agentId, ...rest }) =>
      run(() => {
        const input = SetAppTypeInput.parse(rest);
        const { appType, created } = appTypes.upsertByName(input, actorOf(agentId));
        return { name: appType.name, color: appType.color, created };
      }),
  );

  register(
    'delete_app_type',
    {
      title: 'Delete app type',
      description: 'Deletes an app type by name.',
      inputSchema: { ...projectIdField, name: AppTypeName, ...agentIdField },
    },
    ({ projectId, name, agentId }) =>
      run(() => ({ deleted: appTypes.deleteByName(projectId, name, actorOf(agentId)).name })),
  );

  register(
    'list_fields',
    {
      title: 'List fields',
      description:
        "Lists the project's custom fields. Set values with the fields parameter of create_task / update_task, or set_field.",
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
        'Creates a custom field by name, or changes flags of an existing one (type fixed; options only added). A new field needs type and, for choice types, options. Only when the user asks.',
      inputSchema: {
        ...projectIdField,
        name: DefineFieldInput.shape.name,
        type: DefineFieldInput.shape.type.describe('Required for a new field.'),
        options: DefineFieldInput.shape.options.describe('Option names to add (choice types).'),
        required: DefineFieldInput.shape.required.describe('true: create_task must give a value.'),
        onCard: DefineFieldInput.shape.onCard.describe('Show on board cards.'),
        inList: DefineFieldInput.shape.inList.describe('Show in list rows.'),
        filterable: DefineFieldInput.shape.filterable.describe('Offer a filter in the UI.'),
        archived: DefineFieldInput.shape.archived.describe('true archives (values kept), false restores.'),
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
      description: 'Sets one custom field value on a task by field name (same as update_task fields).',
      inputSchema: {
        taskId: Id,
        name: SetFieldValueInput.shape.name,
        value: SetFieldValueInput.shape.value.describe('null clears.'),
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
      description: 'Posts a short message to all agents of the project (omit toAgentId) or to one, for coordination.',
      inputSchema: {
        projectId: PostMessageInput.shape.projectId,
        text: PostMessageInput.shape.text.describe(`Max ${MESSAGE_TEXT_MAX} chars.`),
        toAgentId: PostMessageInput.shape.toAgentId.describe('Omit to reach everyone.'),
        agentId: Id.describe('Your agentId (the sender).'),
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
        'One page of your unread project messages, oldest first (fromName null = the human). since (ISO) re-reads history unmarked. Page with cursor while nextCursor is set; they are marked read once you reach the oldest (or with markRead).',
      inputSchema: {
        agentId: ReadMessagesInput.shape.agentId,
        since: ReadMessagesInput.shape.since.describe('ISO timestamp: re-read newer messages (marks nothing read).'),
        limit: ReadMessagesInput.shape.limit.describe(
          `1-${READ_MESSAGES_MAX_LIMIT}, default ${READ_MESSAGES_DEFAULT_LIMIT}; older ones are counted in skipped.`,
        ),
        cursor: ReadMessagesInput.shape.cursor.describe('nextCursor of the previous page.'),
        markRead: ReadMessagesInput.shape.markRead.describe(
          'Unread mode: "page" marks the inbox up to this page read and keeps nextCursor; "all" marks all.',
        ),
        kind: ReadMessagesInput.shape.kind.describe('direct = to you or from a human; default all.'),
      },
    },
    (args) => run(() => ({ ...messages.read(ReadMessagesInput.parse(args)) })),
  );

  register(
    'set_agent_description',
    {
      title: 'Describe what you do',
      description: 'What you are doing, shown on the agents map; null clears.',
      inputSchema: { agentId: z.string(), description: AgentDescriptionSchema.nullable() },
    },
    ({ agentId, description }) => run(() => agents.updateDescription(agentId, description, agentId)),
  );
  register(
    'mark_messages_read',
    {
      title: 'Mark messages read',
      description: 'Marks unread project messages read without returning them (up to upTo, else all).',
      inputSchema: {
        agentId: MarkMessagesReadInput.shape.agentId,
        upTo: MarkMessagesReadInput.shape.upTo.describe('Message id: it and older are marked read; omit for all.'),
      },
    },
    (args) => run(() => ({ ...messages.markRead(MarkMessagesReadInput.parse(args)) })),
  );
}
