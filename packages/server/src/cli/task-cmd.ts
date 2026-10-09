import type { ClaimTaskResult, ProjectWithCounts, Status, TaskDetail, TaskWithCounts } from '@awm/shared';
import { type Api, type CliContext, CliError, type CommonOptions, createApi } from './client.js';
import { DEFAULT_COLUMNS, agentLabel, shortId, taskDetailText, taskLine } from './format.js';
import { resolveProject, resolveTask } from './resolve.js';

/**
 * `awm task list|show|claim|release|done|note`: a pure REST client. Handlers write through `ctx` and throw
 * `CliError` on failure; they never call `process.exit` (see `runCliCommand`).
 */

const OPEN_STATUSES: Status[] = ['todo', 'in_progress', 'blocked'];

interface Session {
  api: Api;
  project: () => Promise<ProjectWithCounts>;
}

function session(ctx: CliContext, opts: CommonOptions): Session {
  const api = createApi(ctx, opts);
  let cached: Promise<ProjectWithCounts> | undefined;
  return { api, project: () => (cached ??= resolveProject(ctx, api, opts.project)) };
}

const quoted = (task: { id: string; title: string }) => `${shortId(task.id)} "${task.title}"`;

export interface ListOptions extends CommonOptions {
  status?: string;
  all?: boolean;
  json?: boolean;
}

/** Open tasks by default; `--status` passes through (comma list allowed); `--all` = every status (not archived). */
export async function taskList(ctx: CliContext, opts: ListOptions): Promise<void> {
  const { api, project } = session(ctx, opts);
  const p = await project();
  const status = opts.status ?? (opts.all ? undefined : OPEN_STATUSES.join(','));
  const query = status ? `?status=${encodeURIComponent(status)}` : '';
  const tasks = await api.call<TaskWithCounts[]>({ path: `/api/projects/${p.id}/tasks${query}` });
  if (opts.json) {
    ctx.stdout(`${JSON.stringify(tasks, null, 2)}\n`);
    return;
  }
  if (tasks.length === 0) {
    ctx.stdout(opts.status || opts.all ? `No tasks in ${p.name}.\n` : 'No open tasks.\n');
    return;
  }
  const columns = ctx.columns ?? DEFAULT_COLUMNS;
  const agentWidth = Math.min(24, Math.max(...tasks.map((t) => agentLabel(t).length)));
  const lines = [
    `project ${p.name} (${tasks.length} task${tasks.length === 1 ? '' : 's'})`,
    ...tasks.map((t) => taskLine(t, columns, agentWidth)),
  ];
  ctx.stdout(`${lines.join('\n')}\n`);
}

export async function taskShow(ctx: CliContext, ref: string, opts: CommonOptions & { json?: boolean }): Promise<void> {
  const { api, project } = session(ctx, opts);
  const found = await resolveTask(api, ref, project);
  const task = 'subtasks' in found ? found : await api.call<TaskDetail>({ path: `/api/tasks/${found.id}` });
  ctx.stdout(opts.json ? `${JSON.stringify(task, null, 2)}\n` : taskDetailText(task));
}

/**
 * With an agent id: `POST /api/tasks/:id/claim` (assigns, atomic, claim rules apply). Without one (a human):
 * a plain status change to `in_progress` that leaves the assignee alone; refuses `done` / `blocked` / `in_review` like the
 * server (a task in review is approved with `awm task done` or sent back in the UI).
 */
export async function taskClaim(ctx: CliContext, ref: string, opts: CommonOptions): Promise<void> {
  const { api, project } = session(ctx, opts);
  const task = await resolveTask(api, ref, project);
  if (api.agentId) {
    const claimed = await api.call<ClaimTaskResult>({ method: 'POST', path: `/api/tasks/${task.id}/claim` });
    ctx.stdout(`claimed ${quoted(claimed)}\n`);
    if (claimed.wipWarning) ctx.stdout(`${claimed.wipWarning}\n`);
    return;
  }
  if (task.status === 'done') throw new CliError('Task is done');
  if (task.status === 'blocked') throw new CliError('Task is blocked; set it to todo or in_progress first');
  if (task.status === 'in_review') {
    throw new CliError('Task is in review: approve it with "awm task done" or send it back in the AWM UI');
  }
  const started = await api.call<TaskDetail>({ method: 'PATCH', path: `/api/tasks/${task.id}`, body: { status: 'in_progress' } });
  const who = started.assignedAgent ? `assigned to ${started.assignedAgent.name}` : 'unassigned';
  ctx.stdout(`started ${quoted(started)} (${who}; set AWM_AGENT_ID to claim as an agent)\n`);
}

export async function taskRelease(ctx: CliContext, ref: string, opts: CommonOptions & { note?: string }): Promise<void> {
  const { api, project } = session(ctx, opts);
  if (!api.agentId) {
    throw new CliError('release needs an agent id (--agent / AWM_AGENT_ID); to unassign as a human use the web UI', 2);
  }
  const task = await resolveTask(api, ref, project);
  const body = opts.note ? { note: opts.note } : {};
  const released = await api.call<TaskDetail>({ method: 'POST', path: `/api/tasks/${task.id}/release`, body });
  ctx.stdout(`released ${shortId(released.id)} (${released.status})\n`);
}

/**
 * Note first (so a failed status change does not lose it), then `status: done`. Already done -> no writes.
 * Open subtasks only warn (CONTRACT "Status rules": done is allowed with open subtasks).
 */
export async function taskDone(ctx: CliContext, ref: string, opts: CommonOptions & { note?: string }): Promise<void> {
  const { api, project } = session(ctx, opts);
  const task = await resolveTask(api, ref, project);
  if (task.status === 'done') {
    ctx.stdout(`already done ${shortId(task.id)}\n`);
    return;
  }
  if (opts.note) await api.call({ method: 'POST', path: `/api/tasks/${task.id}/notes`, body: { text: opts.note } });
  const done = await api.call<TaskDetail>({ method: 'PATCH', path: `/api/tasks/${task.id}`, body: { status: 'done' } });
  ctx.stdout(`done ${quoted(done)}\n`);
  const open = done.subtaskCounts.total - done.subtaskCounts.done;
  if (open > 0) ctx.stderr(`warning: ${open} subtask${open === 1 ? '' : 's'} still open\n`);
}

/** Adds a note entry to the task (or with `--subtask` to one of its subtasks); `-` reads the text from stdin. */
export async function taskNote(ctx: CliContext, ref: string, text: string, opts: CommonOptions & { subtask?: string }): Promise<void> {
  const body = text === '-' ? await ctx.readStdin() : text;
  const trimmed = body.replace(/\s+$/, '');
  if (!trimmed.trim()) throw new CliError('Note text is empty', 2);
  const { api, project } = session(ctx, opts);
  const task = await resolveTask(api, ref, project);
  await api.call({
    method: 'POST',
    path: `/api/tasks/${task.id}/notes`,
    body: { text: trimmed, ...(opts.subtask ? { subtaskId: opts.subtask } : {}) },
  });
  ctx.stdout(`noted ${shortId(task.id)}${opts.subtask ? ` (subtask ${shortId(opts.subtask)})` : ''}\n`);
}

/** Runs a handler and maps the outcome to an exit code (0 ok, CliError's code, 1 for anything unexpected). */
export async function runCliCommand(ctx: CliContext, fn: () => Promise<void>): Promise<number> {
  try {
    await fn();
    return 0;
  } catch (err) {
    if (err instanceof CliError) {
      ctx.stderr(`${err.message}\n`);
      return err.exitCode;
    }
    ctx.stderr(`${err instanceof Error ? err.message : String(err)}\n`);
    return 1;
  }
}
