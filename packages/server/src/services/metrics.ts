import {
  type ActivityType,
  type AgentEffort,
  type AgentMetrics,
  type AgentOpenDone,
  type Effort,
  ESTIMATE_RATIO_BUCKETS,
  type Estimate,
  type EstimateErrorGroup,
  effortCostUsd,
  estimateMinutes,
  estimateRatioBucket,
  METRICS_EFFORT_STEPS_MAX,
  METRICS_TASKS_MAX,
  METRICS_THROUGHPUT_WEEKS_DEFAULT,
  METRICS_UI_AGENT_NAME,
  type ModelEffort,
  type ProjectMetrics,
  priceForModel,
  SESSION_GAP_MS,
  type Status,
  type StatusMs,
  StatusSchema,
  type StepEffort,
  type SubtaskMetrics,
  type TaskMetrics,
} from '@awm/shared';
import { and, asc, eq, isNull, sql } from 'drizzle-orm';
import { activity, agents, subtasks, tasks } from '../db/schema.js';
import type { ServiceContext } from './context.js';
import { handoffFeedbackStats } from './handoff-feedback.js';
import { type EffectiveModelPrices, getModelPrices } from './model-prices.js';
import type { ProjectsService } from './projects.js';
import { actorKey, buildSessions } from './sessions.js';
import { computeThroughput, throughputSpanStart } from './throughput.js';

/** One activity row as `computeMetrics` needs it (rows must be ordered by `createdAt`, then insertion). */
export interface MetricsRow {
  type: ActivityType;
  taskId: string | null;
  subtaskId: string | null;
  agentId: string | null;
  agentName: string | null;
  payload: Record<string, unknown>;
  createdAt: string;
}

export interface MetricsInput {
  projectId: string;
  rows: MetricsRow[];
  /** Current rows of the project's tasks / subtasks / agents. */
  tasks: Array<{
    id: string;
    title: string;
    /** `AWM-12`, for the cost block's task list (absent / null = none). */
    taskKey?: string | null;
    status: Status;
    createdAt: string;
    archivedAt: string | null;
    estimate?: Estimate | null;
    /** Assignee, for `byAgent.open` (absent = unassigned). */
    assignedAgentId?: string | null;
    /** Effective budget in USD (task's own, else the project default; absent / null = none), for the cost block. */
    budgetUsd?: number | null;
  }>;
  subtasks: Array<{
    id: string;
    taskId: string;
    title: string;
    status: Status;
    position: number;
    createdAt: string;
    effort?: Effort | null;
  }>;
  agents: Array<{ id: string; name: string; lastSeenAt: string }>;
  /** Window (ISO); `now` (ms) caps open intervals and is reported as `generatedAt`. */
  from: string;
  to: string;
  now: number;
  includeSubtasks?: boolean;
  includeArchived?: boolean;
  /** Weekly throughput buckets ending with the week of `now` (default METRICS_THROUGHPUT_WEEKS_DEFAULT). */
  weeks?: number;
}

interface Actor {
  agentId: string | null;
  agentName: string | null;
}

/** Status replay of one task or subtask. */
interface Track {
  id: string;
  /** The task itself, or the subtask's parent. */
  taskId: string;
  title: string;
  status: Status;
  since: number;
  ms: StatusMs;
  closed: boolean;
  deleted: boolean;
  /** A subtask closed because its task was deleted (reopened when the task is restored). */
  closedWithTask: boolean;
  /** A real transition happened inside the window. */
  touched: boolean;
  /** Latest transition to done (creation in `done` counts) and who made it. */
  doneAt: number | null;
  doneBy: Actor | null;
  /** Who made the latest transition to `in_review` (review gate). */
  reviewBy: Actor | null;
  firstInProgressAt: number | null;
}

const zeroMs = (): StatusMs => ({ todo: 0, in_progress: 0, in_review: 0, done: 0, blocked: 0 });
const sumMs = (ms: StatusMs) => ms.todo + ms.in_progress + ms.in_review + ms.done + ms.blocked;
const statusOf = (v: unknown): Status | null => {
  const r = StatusSchema.safeParse(v);
  return r.success ? r.data : null;
};

const TASK_TRANSITIONS = new Set<ActivityType>(['task.status_changed', 'task.claimed', 'task.released']);

/** Median of a non-empty list (mean of the middle pair for even counts), rounded to an integer. */
export function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return Math.round(sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2);
}

interface ReplayInput {
  rows: MetricsRow[];
  tasks: MetricsInput['tasks'];
  subtasks: MetricsInput['subtasks'];
  /** Window (ms): intervals are clipped to `[fromMs, endMs]`; `touched` / lastActivity use `[fromMs, toMs]`. */
  fromMs: number;
  toMs: number;
  endMs: number;
}

/**
 * Status replay of a project's tasks and subtasks (CONTRACT "Metrics", Status replay): the shared basis of
 * `computeMetrics` and `taskCompletions`. Pure.
 */
function replayStatus(input: ReplayInput) {
  const { fromMs, toMs, endMs } = input;
  const inWindow = (t: number) => t >= fromMs && t <= toMs;
  const rows = [...input.rows].sort((a, b) => (a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : 0));

  const dbTasks = new Map(input.tasks.map((t) => [t.id, t]));
  const dbSubtasks = new Map(input.subtasks.map((s) => [s.id, s]));
  const taskTracks = new Map<string, Track>();
  const subTracks = new Map<string, Track>();

  const addInterval = (tr: Track, until: number) => {
    const lo = Math.max(tr.since, fromMs);
    const hi = Math.min(until, endMs);
    if (hi > lo) tr.ms[tr.status] += hi - lo;
  };

  const newTrack = (id: string, taskId: string, title: string, status: Status, since: number, actor: Actor): Track => ({
    id,
    taskId,
    title,
    status,
    since,
    ms: zeroMs(),
    closed: false,
    deleted: false,
    closedWithTask: false,
    touched: false,
    doneAt: status === 'done' ? since : null,
    doneBy: status === 'done' ? actor : null,
    reviewBy: status === 'in_review' ? actor : null,
    firstInProgressAt: status === 'in_progress' ? since : null,
  });

  /** Track of an entity first seen in a transition row (created before activity existed). */
  const implicit = (map: Map<string, Track>, row: MetricsRow, id: string, taskId: string, t: number): Track => {
    let tr = map.get(id);
    if (tr) return tr;
    const cur = map === taskTracks ? dbTasks.get(id) : dbSubtasks.get(id);
    const created = cur ? Date.parse(cur.createdAt) : t;
    const title = cur?.title ?? (typeof row.payload.title === 'string' ? row.payload.title : '');
    tr = newTrack(id, taskId, title, statusOf(row.payload.from) ?? 'todo', Math.min(created, t), {
      agentId: null,
      agentName: null,
    });
    tr.doneAt = null;
    tr.doneBy = null;
    map.set(id, tr);
    return tr;
  };

  const transition = (tr: Track, to: Status, t: number, actor: Actor) => {
    if (tr.closed || to === tr.status) return;
    addInterval(tr, t);
    const from = tr.status;
    tr.status = to;
    tr.since = Math.max(tr.since, t);
    if (inWindow(t)) tr.touched = true;
    if (to === 'in_review') tr.reviewBy = actor;
    if (to === 'done') {
      tr.doneAt = t;
      // Review gate: an approval (in_review -> done) credits the work to whoever submitted it for review.
      tr.doneBy = from === 'in_review' && tr.reviewBy ? tr.reviewBy : actor;
    }
    if (to === 'in_progress' && tr.firstInProgressAt === null) tr.firstInProgressAt = t;
  };

  const close = (tr: Track, t: number, deleted: boolean) => {
    if (tr.closed) return;
    addInterval(tr, t);
    tr.closed = true;
    tr.deleted = deleted;
    if (deleted && inWindow(t)) tr.touched = true;
  };

  /** Reopens a track closed by a delete (soft delete: `task.restored` / `subtask.restored`). */
  const reopen = (tr: Track, t: number) => {
    if (!tr.closed || !tr.deleted) return;
    tr.closed = false;
    tr.deleted = false;
    tr.closedWithTask = false;
    tr.since = Math.max(tr.since, t);
    if (inWindow(t)) tr.touched = true;
  };

  /** Newest row per task up to `to`, for ordering the task list. */
  const lastActivity = new Map<string, number>();

  for (const row of rows) {
    const t = Date.parse(row.createdAt);
    const actor: Actor = { agentId: row.agentId, agentName: row.agentName };
    if (row.taskId && t <= toMs) lastActivity.set(row.taskId, Math.max(lastActivity.get(row.taskId) ?? 0, t));

    if (row.taskId && !row.subtaskId) {
      const taskId = row.taskId;
      if (row.type === 'task.created') {
        if (taskTracks.has(taskId)) continue;
        const title = typeof row.payload.title === 'string' ? row.payload.title : (dbTasks.get(taskId)?.title ?? '');
        taskTracks.set(taskId, newTrack(taskId, taskId, title, statusOf(row.payload.status) ?? 'todo', t, actor));
      } else if (TASK_TRANSITIONS.has(row.type)) {
        const to =
          row.type === 'task.claimed'
            ? 'in_progress'
            : row.type === 'task.released'
              ? statusOf(row.payload.statusTo)
              : statusOf(row.payload.to);
        if (to) transition(implicit(taskTracks, row, taskId, taskId, t), to, t, actor);
      } else if (row.type === 'task.deleted') {
        const tr = implicit(taskTracks, row, taskId, taskId, t);
        close(tr, t, true);
        // Deleting a task writes no subtask.deleted rows; its subtasks disappear with it.
        for (const sub of subTracks.values()) {
          if (sub.taskId !== taskId || sub.closed) continue;
          close(sub, t, true);
          sub.closedWithTask = true;
        }
      } else if (row.type === 'task.restored') {
        const tr = taskTracks.get(taskId);
        if (tr) reopen(tr, t);
        for (const sub of subTracks.values()) if (sub.taskId === taskId && sub.closedWithTask) reopen(sub, t);
      }
    } else if (row.taskId && row.subtaskId) {
      const id = row.subtaskId;
      if (row.type === 'subtask.created') {
        if (subTracks.has(id)) continue;
        const title = typeof row.payload.title === 'string' ? row.payload.title : (dbSubtasks.get(id)?.title ?? '');
        subTracks.set(id, newTrack(id, row.taskId, title, statusOf(row.payload.status) ?? 'todo', t, actor));
      } else if (row.type === 'subtask.status_changed') {
        const to = statusOf(row.payload.to);
        if (to) transition(implicit(subTracks, row, id, row.taskId, t), to, t, actor);
      } else if (row.type === 'subtask.deleted') {
        close(implicit(subTracks, row, id, row.taskId, t), t, true);
      } else if (row.type === 'subtask.restored') {
        const tr = subTracks.get(id);
        if (tr) reopen(tr, t);
      }
    }
  }

  // Open intervals run to min(to, now) in the row's current status (authoritative: heals missing / legacy rows).
  const finish = (
    map: Map<string, Track>,
    current: Map<string, { status: Status; title: string; createdAt: string; taskId?: string }>,
  ) => {
    for (const [id, cur] of current) {
      let tr = map.get(id);
      if (!tr) {
        const taskId = cur.taskId ?? id;
        tr = newTrack(id, taskId, cur.title, cur.status, Date.parse(cur.createdAt), { agentId: null, agentName: null });
        tr.doneAt = null;
        tr.doneBy = null;
        map.set(id, tr);
      }
      if (tr.closed) continue;
      tr.title = cur.title;
      if (tr.status !== cur.status) {
        tr.status = cur.status;
        if (cur.status !== 'done') tr.doneAt = null;
      }
      addInterval(tr, endMs);
      tr.closed = true;
    }
    // Seen in activity but gone without a delete row: closed at their last state change, treated as deleted.
    for (const tr of map.values()) if (!tr.closed) close(tr, tr.since, true);
  };
  finish(taskTracks, dbTasks);
  finish(subTracks, dbSubtasks);

  return { rows, dbTasks, dbSubtasks, taskTracks, subTracks, lastActivity };
}

/** Who finished a task and when (the latest transition to `done`; creation in `done` counts). */
export interface TaskCompletion {
  at: string;
  agentId: string | null;
  agentName: string | null;
}

/**
 * Completion of every task that is `done` now, from the same replay as the metrics completion credit (no window).
 * Tasks whose transition to `done` is not in the activity log (legacy rows) are absent: callers fall back.
 */
export function taskCompletions(input: Pick<MetricsInput, 'rows' | 'tasks'> & { subtasks?: MetricsInput['subtasks'] }) {
  const { taskTracks } = replayStatus({
    rows: input.rows,
    tasks: input.tasks,
    subtasks: input.subtasks ?? [],
    fromMs: -Infinity,
    toMs: Infinity,
    endMs: Infinity,
  });
  const out = new Map<string, TaskCompletion>();
  for (const tr of taskTracks.values()) {
    if (tr.deleted || tr.status !== 'done' || tr.doneAt === null) continue;
    out.set(tr.id, {
      at: new Date(tr.doneAt).toISOString(),
      agentId: tr.doneBy?.agentId ?? null,
      agentName: tr.doneBy?.agentName ?? null,
    });
  }
  return out;
}

/**
 * Time spent `in_progress` (ms, open intervals up to `now`) per task and subtask, from an unwindowed status replay
 * (CONTRACT "Estimates and actual time"). Entities with no such time are absent. Pure.
 */
export function inProgressTimes(input: Pick<MetricsInput, 'rows' | 'tasks' | 'subtasks' | 'now'>): {
  tasks: Map<string, number>;
  subtasks: Map<string, number>;
} {
  const { taskTracks, subTracks } = replayStatus({
    rows: input.rows,
    tasks: input.tasks,
    subtasks: input.subtasks,
    fromMs: -Infinity,
    toMs: Infinity,
    endMs: input.now,
  });
  const collect = (map: Map<string, Track>) => {
    const out = new Map<string, number>();
    for (const tr of map.values()) if (tr.ms.in_progress > 0) out.set(tr.id, tr.ms.in_progress);
    return out;
  };
  return { tasks: collect(taskTracks), subtasks: collect(subTracks) };
}

/** A task's actual time: its time `in_progress` (ms), else its subtasks' summed effort (seconds, null = none measured). */
export function taskActual(inProgressMs: number | undefined, effortSeconds: number | null) {
  if (inProgressMs !== undefined && inProgressMs > 0)
    return { minutes: Math.round(inProgressMs / 60_000), source: 'activity' as const };
  if (effortSeconds !== null) return { minutes: Math.round(effortSeconds / 60), source: 'effort' as const };
  return null;
}

/** A subtask's actual minutes: its measured effort, else its time `in_progress`; null when neither exists. */
export function subtaskActualMinutes(
  effort: Pick<Effort, 'seconds'> | null | undefined,
  inProgressMs: number | undefined,
): number | null {
  if (effort) return Math.round(effort.seconds / 60);
  if (inProgressMs !== undefined && inProgressMs > 0) return Math.round(inProgressMs / 60_000);
  return null;
}

/**
 * Pure metrics computation (CONTRACT "Metrics"): replays status transitions from the activity rows, clips every
 * interval to `[from, min(to, now)]`, derives agent sessions and completion credit. No DB, no clock.
 */
export function computeMetrics(input: MetricsInput): ProjectMetrics {
  const fromMs = Date.parse(input.from);
  const toMs = Date.parse(input.to);
  const endMs = Math.min(toMs, input.now);
  const inWindow = (t: number) => t >= fromMs && t <= toMs;
  const { rows, dbTasks, dbSubtasks, taskTracks, subTracks, lastActivity } = replayStatus({
    rows: input.rows,
    tasks: input.tasks,
    subtasks: input.subtasks,
    fromMs,
    toMs,
    endMs,
  });

  const visible = (tr: Track) => sumMs(tr.ms) > 0 || tr.touched;
  const completedInWindow = (tr: Track) =>
    tr.status === 'done' && tr.doneAt !== null && inWindow(tr.doneAt) && tr.doneAt <= input.now;

  // ---- totals + completion credit ----
  const statusMs = zeroMs();
  const cycles: number[] = [];
  const leads: number[] = [];
  const credit = new Map<string, { actor: Actor; tasks: number; subtasks: number }>();
  const keyOf = actorKey;
  const creditFor = (actor: Actor) => {
    const key = keyOf(actor.agentId);
    let c = credit.get(key);
    if (!c) credit.set(key, (c = { actor, tasks: 0, subtasks: 0 }));
    return c;
  };
  let tasksCompleted = 0;
  let subtasksCompleted = 0;
  for (const tr of taskTracks.values()) {
    for (const s of Object.keys(statusMs) as Status[]) statusMs[s] += tr.ms[s];
    if (!completedInWindow(tr)) continue;
    tasksCompleted++;
    creditFor(tr.doneBy!).tasks++;
    if (tr.firstInProgressAt !== null && tr.firstInProgressAt <= tr.doneAt!)
      cycles.push(tr.doneAt! - tr.firstInProgressAt);
    const createdAt = dbTasks.get(tr.id)?.createdAt;
    if (createdAt !== undefined && Date.parse(createdAt) <= tr.doneAt!) leads.push(tr.doneAt! - Date.parse(createdAt));
  }
  for (const tr of subTracks.values()) {
    if (!completedInWindow(tr)) continue;
    subtasksCompleted++;
    creditFor(tr.doneBy!).subtasks++;
  }

  // ---- per-task list ----
  const subsByTask = new Map<string, Track[]>();
  for (const tr of subTracks.values()) {
    if (!visible(tr)) continue;
    const list = subsByTask.get(tr.taskId) ?? [];
    list.push(tr);
    subsByTask.set(tr.taskId, list);
  }
  const subtaskOrder = (a: Track, b: Track) => {
    const pa = dbSubtasks.get(a.id)?.position;
    const pb = dbSubtasks.get(b.id)?.position;
    if (pa !== undefined && pb !== undefined) return pa - pb;
    if (pa !== undefined) return -1;
    if (pb !== undefined) return 1;
    return a.since - b.since;
  };
  // Subtask tracks only ever hold subtask statuses (never `in_review`).
  const toSubtask = (tr: Track): SubtaskMetrics => ({
    id: tr.id,
    title: tr.title,
    status: tr.status as SubtaskMetrics['status'],
    deleted: tr.deleted,
    statusMs: tr.ms,
  });

  const visibleTasks = [...taskTracks.values()].filter(visible);
  const listed = visibleTasks
    .filter((tr) => input.includeArchived || !dbTasks.get(tr.id)?.archivedAt)
    .map((tr) => ({
      tr,
      last: lastActivity.get(tr.id) ?? Date.parse(dbTasks.get(tr.id)?.createdAt ?? new Date(tr.since).toISOString()),
    }))
    .sort((a, b) => b.last - a.last || (a.tr.id < b.tr.id ? -1 : 1))
    .slice(0, METRICS_TASKS_MAX)
    .map(
      ({ tr, last }): TaskMetrics => ({
        id: tr.id,
        title: tr.title,
        status: tr.status,
        deleted: tr.deleted,
        archived: !!dbTasks.get(tr.id)?.archivedAt,
        statusMs: tr.ms,
        lastActivityAt: new Date(last).toISOString(),
        ...(input.includeSubtasks ? { subtasks: (subsByTask.get(tr.id) ?? []).sort(subtaskOrder).map(toSubtask) } : {}),
      }),
    );

  // ---- agents: sessions (shared rule, services/sessions.ts) ----
  const agentRows = new Map(input.agents.map((a) => [a.id, a]));
  const states = buildSessions(rows, {
    gapMs: SESSION_GAP_MS,
    now: input.now,
    lastSeenAt: (id) => {
      const seen = agentRows.get(id)?.lastSeenAt;
      return seen ? Date.parse(seen) : undefined;
    },
  });

  const agentKeys = new Set([...states.keys(), ...credit.keys()]);
  const agentList: AgentMetrics[] = [];
  for (const key of agentKeys) {
    const s = states.get(key);
    let sessions = 0;
    let total = 0;
    let longest = 0;
    for (const { start, end } of s?.sessions ?? []) {
      if (end < fromMs || start > endMs) continue;
      const d = Math.max(0, Math.min(end, endMs) - Math.max(start, fromMs));
      sessions++;
      total += d;
      longest = Math.max(longest, d);
    }
    const c = credit.get(key);
    if (sessions === 0 && !c) continue;
    const agentId = key || null;
    const row = agentId ? agentRows.get(agentId) : undefined;
    const lastSeen = row ? Date.parse(row.lastSeenAt) : null;
    const lastActive = Math.max(s?.lastRowAt ?? -Infinity, lastSeen ?? -Infinity);
    agentList.push({
      agentId,
      name: agentId ? (row?.name ?? s?.name ?? c?.actor.agentName ?? agentId) : METRICS_UI_AGENT_NAME,
      sessions,
      totalSessionMs: total,
      longestSessionMs: longest,
      tasksCompleted: c?.tasks ?? 0,
      subtasksCompleted: c?.subtasks ?? 0,
      lastActiveAt: Number.isFinite(lastActive) ? new Date(lastActive).toISOString() : null,
    });
  }
  agentList.sort(
    (a, b) =>
      b.totalSessionMs - a.totalSessionMs ||
      b.tasksCompleted + b.subtasksCompleted - (a.tasksCompleted + a.subtasksCompleted) ||
      a.name.localeCompare(b.name),
  );

  return {
    projectId: input.projectId,
    from: new Date(fromMs).toISOString(),
    to: new Date(toMs).toISOString(),
    generatedAt: new Date(input.now).toISOString(),
    totals: {
      statusMs,
      tasksCompleted,
      subtasksCompleted,
      cycleMs: {
        count: cycles.length,
        medianMs: cycles.length > 0 ? median(cycles) : null,
        avgMs: cycles.length > 0 ? Math.round(cycles.reduce((a, b) => a + b, 0) / cycles.length) : null,
      },
      leadMs: {
        count: leads.length,
        medianMs: leads.length > 0 ? median(leads) : null,
        avgMs: leads.length > 0 ? Math.round(leads.reduce((a, b) => a + b, 0) / leads.length) : null,
      },
      // Current count (not replayed to `to`): live, non-archived tasks in progress.
      wip: input.tasks.filter((t) => t.status === 'in_progress' && !t.archivedAt).length,
      taskCount: visibleTasks.length,
    },
    tasks: listed,
    agents: agentList,
    effort: computeEffort(input.subtasks, input.agents, fromMs, toMs, input.tasks),
    estimates: computeEstimates(input, [...taskTracks.values()].filter(completedInWindow)),
    ...computeThroughputAndAgents(input, taskTracks),
  };
}

/**
 * `ProjectMetrics.throughput` and `.byAgent` (CONTRACT "Metrics"), independent of the window: created = live tasks'
 * `createdAt` (archived included); completed = the latest transition to `done` of tasks that are `done` now and not
 * deleted (the `taskCompletions` rule, read from the already computed replay), credited like the tiles.
 */
function computeThroughputAndAgents(
  input: MetricsInput,
  taskTracks: Map<string, Track>,
): Pick<ProjectMetrics, 'throughput' | 'byAgent'> {
  const weeks = input.weeks ?? METRICS_THROUGHPUT_WEEKS_DEFAULT;
  const spanStart = throughputSpanStart(weeks, input.now);
  const completions = [...taskTracks.values()].filter(
    (tr) => !tr.deleted && tr.status === 'done' && tr.doneAt !== null,
  );
  const buckets = computeThroughput(
    input.tasks.map((t) => t.createdAt),
    completions.map((tr) => new Date(tr.doneAt!).toISOString()),
    weeks,
    input.now,
  );

  const names = new Map(input.agents.map((a) => [a.id, a.name]));
  const rows = new Map<string, AgentOpenDone>();
  const rowFor = (agentId: string | null, fallbackName: string | null) => {
    const key = actorKey(agentId);
    let r = rows.get(key);
    if (!r) {
      const name = agentId ? (names.get(agentId) ?? fallbackName ?? agentId) : METRICS_UI_AGENT_NAME;
      rows.set(key, (r = { agentId, name, open: 0, done: 0 }));
    }
    return r;
  };
  for (const tr of completions) {
    if (tr.doneAt! < spanStart || tr.doneAt! > input.now) continue;
    rowFor(tr.doneBy?.agentId ?? null, tr.doneBy?.agentName ?? null).done++;
  }
  // Unassigned open tasks have no row.
  for (const t of input.tasks) {
    if (t.status === 'done' || t.archivedAt || !t.assignedAgentId) continue;
    rowFor(t.assignedAgentId, null).open++;
  }
  const byAgent = [...rows.values()]
    .filter((r) => r.open > 0 || r.done > 0)
    .sort((a, b) => b.done - a.done || b.open - a.open || a.name.localeCompare(b.name));
  return { throughput: { weeks, buckets }, byAgent };
}

/**
 * `ProjectMetrics.estimates` (CONTRACT "Estimates and actual time"): the given completed tasks that have an estimate and
 * an actual time, as a whole, per template (from their `task.created` row) and per completing agent.
 */
function computeEstimates(input: MetricsInput, completed: Track[]): ProjectMetrics['estimates'] {
  const templateOf = new Map<string, string>();
  for (const r of input.rows) {
    if (r.type === 'task.created' && r.taskId && !r.subtaskId && typeof r.payload.template === 'string')
      templateOf.set(r.taskId, r.payload.template);
  }
  const estimateOf = new Map(input.tasks.map((t) => [t.id, t.estimate ?? null]));
  const effortOf = new Map<string, number>();
  for (const sub of input.subtasks)
    if (sub.effort) effortOf.set(sub.taskId, (effortOf.get(sub.taskId) ?? 0) + sub.effort.seconds);
  const inProgress = inProgressTimes(input).tasks;

  type Acc = { key: string | null; name: string; estimate: number; actual: number; ratios: number[] };
  const acc = (key: string | null, name: string): Acc => ({ key, name, estimate: 0, actual: 0, ratios: [] });
  const total = acc(null, 'All');
  const templates = new Map<string, Acc>();
  const agentGroups = new Map<string, Acc>();
  const names = new Map(input.agents.map((a) => [a.id, a.name]));
  const groupOf = (map: Map<string, Acc>, key: string, make: () => Acc): Acc => {
    let g = map.get(key);
    if (!g) map.set(key, (g = make()));
    return g;
  };
  for (const tr of completed) {
    const estimate = estimateOf.get(tr.id);
    const actual = taskActual(inProgress.get(tr.id), effortOf.get(tr.id) ?? null);
    if (!estimate || !actual) continue;
    const est = estimateMinutes(estimate);
    const template = templateOf.get(tr.id) ?? null;
    const agentId = tr.doneBy?.agentId ?? null;
    const agentName = agentId ? (names.get(agentId) ?? tr.doneBy?.agentName ?? agentId) : METRICS_UI_AGENT_NAME;
    const groups = [
      total,
      groupOf(templates, template ?? '', () => acc(template, template ?? 'No template')),
      groupOf(agentGroups, actorKey(agentId), () => acc(agentId, agentName)),
    ];
    for (const g of groups) {
      g.estimate += est;
      g.actual += actual.minutes;
      g.ratios.push(actual.minutes / est);
    }
  }
  const out = (g: Acc): EstimateErrorGroup => {
    const buckets: number[] = ESTIMATE_RATIO_BUCKETS.map(() => 0);
    for (const r of g.ratios) buckets[estimateRatioBucket(r)]!++;
    const sorted = [...g.ratios].sort((a, b) => a - b);
    const mid = Math.floor(sorted.length / 2);
    const medianRatio =
      sorted.length === 0 ? 0 : sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
    return {
      key: g.key,
      name: g.name,
      count: g.ratios.length,
      medianRatio: Math.round(medianRatio * 100) / 100,
      estimateMinutes: g.estimate,
      actualMinutes: g.actual,
      buckets,
    };
  };
  const byCount = (a: EstimateErrorGroup, b: EstimateErrorGroup) => b.count - a.count || a.name.localeCompare(b.name);
  return {
    total: out(total),
    templates: [...templates.values()].map(out).sort(byCount),
    agents: [...agentGroups.values()].map(out).sort(byCount),
  };
}

type EffortGroup = Omit<StepEffort, 'avgSeconds' | 'avgInputTokens' | 'avgOutputTokens' | 'model'> & {
  latestAt: string;
  /** Entries per model (key = model) with the latest measuredAt of each, for `StepEffort.model`. */
  models: Map<string, { n: number; at: string }>;
  inputTokens: number[];
  outputTokens: number[];
};

const avg = (values: number[]): number | null =>
  values.length > 0 ? Math.round(values.reduce((a, b) => a + b, 0) / values.length) : null;

/** Most used model of a group; ties go to the most recently measured; null when no entry has a model. */
function topModel(g: EffortGroup): string | null {
  let best: [string, { n: number; at: string }] | null = null;
  for (const entry of g.models) {
    if (!best || entry[1].n > best[1].n || (entry[1].n === best[1].n && entry[1].at > best[1].at)) best = entry;
  }
  return best ? best[0] : null;
}

/** Final averages of a group (seconds over every entry, tokens over the entries that have them). */
function averages(
  g: EffortGroup,
): Pick<StepEffort, 'count' | 'totalSeconds' | 'avgSeconds' | 'avgInputTokens' | 'avgOutputTokens'> {
  return {
    count: g.count,
    totalSeconds: g.totalSeconds,
    avgSeconds: Math.round(g.totalSeconds / g.count),
    avgInputTokens: avg(g.inputTokens),
    avgOutputTokens: avg(g.outputTokens),
  };
}

/**
 * `ProjectMetrics.effort` (CONTRACT "Subtask effort"): the given (live) subtasks whose `effort.measuredAt` lies in
 * `[fromMs, toMs]`, grouped per step (title trimmed + lower-cased; shown with the most recently measured original title;
 * most total seconds first, at most METRICS_EFFORT_STEPS_MAX), per measuring agent (null = METRICS_UI_AGENT_NAME) and
 * per model (`effort.model`, null = unknown, last; most output tokens first; token sums).
 */
export function computeEffort(
  subs: MetricsInput['subtasks'],
  agentRows: MetricsInput['agents'],
  fromMs: number,
  toMs: number,
  taskRows: MetricsInput['tasks'] = [],
  priceTable: EffectiveModelPrices = getModelPrices(),
): {
  steps: StepEffort[];
  agents: AgentEffort[];
  models: ModelEffort[];
  cost: NonNullable<ProjectMetrics['effort']['cost']>;
} {
  const round4 = (n: number) => Math.round(n * 10_000) / 10_000;
  const sums = new Map<string, { usd: number; n: number }>();
  const addCost = (key: string, usd: number) => {
    const c = sums.get(key) ?? { usd: 0, n: 0 };
    c.usd += usd;
    c.n++;
    sums.set(key, c);
  };
  const costOf = (key: string) => {
    const c = sums.get(key);
    return c ? round4(c.usd) : null;
  };
  let totalUsd = 0;
  let pricedEntries = 0;
  let unpricedEntries = 0;
  const taskUsd = new Map<string, number>();
  const taskById = new Map(taskRows.map((t) => [t.id, t]));
  const steps = new Map<string, EffortGroup>();
  const byModel = new Map<string | null, Omit<ModelEffort, 'avgSeconds'>>();
  const byAgent = new Map<string, EffortGroup & { agentId: string | null }>();
  const add = (g: EffortGroup, e: Effort) => {
    g.count++;
    g.totalSeconds += e.seconds;
    if (e.inputTokens !== undefined) g.inputTokens.push(e.inputTokens);
    if (e.outputTokens !== undefined) g.outputTokens.push(e.outputTokens);
    if (e.model) {
      const m = g.models.get(e.model);
      if (m) {
        m.n++;
        if (e.measuredAt > m.at) m.at = e.measuredAt;
      } else g.models.set(e.model, { n: 1, at: e.measuredAt });
    }
  };
  const empty = (title: string, latestAt: string): EffortGroup => ({
    title,
    latestAt,
    count: 0,
    totalSeconds: 0,
    inputTokens: [],
    outputTokens: [],
    models: new Map(),
  });
  for (const sub of subs) {
    const e = sub.effort;
    if (!e) continue;
    const at = Date.parse(e.measuredAt);
    if (!(at >= fromMs && at <= toMs)) continue;
    const key = sub.title.trim().toLowerCase();
    let step = steps.get(key);
    if (!step) steps.set(key, (step = empty(sub.title.trim(), e.measuredAt)));
    if (e.measuredAt > step.latestAt) Object.assign(step, { title: sub.title.trim(), latestAt: e.measuredAt });
    add(step, e);
    const agentKey = actorKey(e.agentId);
    let agent = byAgent.get(agentKey);
    if (!agent) byAgent.set(agentKey, (agent = { ...empty('', e.measuredAt), agentId: e.agentId }));
    add(agent, e);
    const modelKey = e.model ?? null;
    const hasTokens = e.inputTokens !== undefined || e.outputTokens !== undefined || e.cacheReadTokens !== undefined;
    if (hasTokens) {
      const p = priceForModel(priceTable.prices, e.model);
      if (p) {
        const usd = effortCostUsd(e, p.price);
        totalUsd += usd;
        pricedEntries++;
        addCost(`a:${agentKey}`, usd);
        addCost(`m:${modelKey ?? ''}`, usd);
        taskUsd.set(sub.taskId, (taskUsd.get(sub.taskId) ?? 0) + usd);
      } else unpricedEntries++;
    }
    let model = byModel.get(modelKey);
    if (!model) {
      model = {
        model: modelKey,
        count: 0,
        totalSeconds: 0,
        withTokens: 0,
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
      };
      byModel.set(modelKey, model);
    }
    model.count++;
    model.totalSeconds += e.seconds;
    if (e.inputTokens !== undefined || e.outputTokens !== undefined || e.cacheReadTokens !== undefined) {
      model.withTokens++;
      model.inputTokens += e.inputTokens ?? 0;
      model.outputTokens += e.outputTokens ?? 0;
      model.cacheReadTokens += e.cacheReadTokens ?? 0;
    }
  }
  const names = new Map(agentRows.map((a) => [a.id, a.name]));
  return {
    steps: [...steps.values()]
      .map((g): StepEffort => ({ title: g.title, ...averages(g), model: topModel(g) }))
      .sort((a, b) => b.totalSeconds - a.totalSeconds || a.title.localeCompare(b.title))
      .slice(0, METRICS_EFFORT_STEPS_MAX),
    agents: [...byAgent.values()]
      .map(
        (g): AgentEffort => ({
          agentId: g.agentId,
          name: g.agentId ? (names.get(g.agentId) ?? g.agentId) : METRICS_UI_AGENT_NAME,
          ...averages(g),
          costUsd: costOf(`a:${actorKey(g.agentId)}`),
        }),
      )
      .sort((a, b) => b.totalSeconds - a.totalSeconds || a.name.localeCompare(b.name)),
    models: [...byModel.values()]
      .map(
        (g): ModelEffort => ({
          ...g,
          avgSeconds: Math.round(g.totalSeconds / g.count),
          costUsd: costOf(`m:${g.model ?? ''}`),
        }),
      )
      .sort(
        (a, b) =>
          Number(a.model === null) - Number(b.model === null) ||
          b.outputTokens - a.outputTokens ||
          b.totalSeconds - a.totalSeconds ||
          (a.model ?? '').localeCompare(b.model ?? ''),
      ),
    cost: {
      totalUsd: round4(totalUsd),
      pricedEntries,
      unpricedEntries,
      tasks: [...taskUsd]
        .map(([taskId, usd]) => ({ taskId, usd, row: taskById.get(taskId) }))
        .sort((x, y) => y.usd - x.usd || x.taskId.localeCompare(y.taskId))
        .slice(0, 10)
        .map((t) => ({
          taskId: t.taskId,
          taskKey: t.row?.taskKey ?? null,
          title: t.row?.title ?? t.taskId,
          costUsd: round4(t.usd),
          budgetUsd: t.row?.budgetUsd ?? null,
        })),
      prices: Object.entries(priceTable.prices)
        .sort(([x], [y]) => x.localeCompare(y))
        .map(([model, p]) => ({ model, input: p.input, output: p.output, cacheRead: p.cacheRead ?? p.input * 0.1 })),
      source: priceTable.source,
    },
  };
}

export interface MetricsOptions {
  /** Resolved window (ISO; see `resolveMetricsWindow`). */
  from: string;
  to: string;
  includeSubtasks?: boolean;
  includeArchived?: boolean;
  /** Weekly throughput buckets (default METRICS_THROUGHPUT_WEEKS_DEFAULT). */
  weeks?: number;
}

export type MetricsService = ReturnType<typeof createMetricsService>;

/** Read-only metrics (CONTRACT "Metrics"): no activity rows, no events. */
export function createMetricsService(ctx: ServiceContext, deps: { projects: ProjectsService }) {
  const { db } = ctx;

  function forProject(projectId: string, opts: MetricsOptions, nowMs: number = Date.now()): ProjectMetrics {
    // One read transaction, so activity and current rows come from the same snapshot.
    const input = db.$client.transaction(() => {
      const project = deps.projects.mustGet(projectId);
      // The window never starts before the project existed (the UI's "all" asks for the maximum window).
      const from = opts.from < project.createdAt && project.createdAt < opts.to ? project.createdAt : opts.from;
      const rows = db
        .select({
          type: activity.type,
          taskId: activity.taskId,
          subtaskId: activity.subtaskId,
          agentId: activity.agentId,
          agentName: activity.agentName,
          payload: activity.payload,
          createdAt: activity.createdAt,
        })
        .from(activity)
        .where(eq(activity.projectId, projectId))
        .orderBy(asc(activity.createdAt), asc(sql`rowid`))
        .all();
      const taskRows = db
        .select({
          id: tasks.id,
          title: tasks.title,
          status: tasks.status,
          createdAt: tasks.createdAt,
          archivedAt: tasks.archivedAt,
          estimate: tasks.estimate,
          assignedAgentId: tasks.assignedAgentId,
          budgetUsd: sql<
            number | null
          >`COALESCE(${tasks.budgetUsd}, (SELECT p.budget_usd FROM projects p WHERE p.id = ${tasks.projectId}))`,
          taskKey: sql<
            string | null
          >`(SELECT p.key FROM projects p WHERE p.id = ${tasks.projectId}) || '-' || ${tasks.number}`,
        })
        .from(tasks)
        .where(and(eq(tasks.projectId, projectId), isNull(tasks.deletedAt)))
        .all();
      // Live rows only: trashed tasks / subtasks were closed by their delete row in the replay.
      const subtaskRows = db
        .select({
          id: subtasks.id,
          taskId: subtasks.taskId,
          title: subtasks.title,
          status: subtasks.status,
          position: subtasks.position,
          createdAt: subtasks.createdAt,
          effort: subtasks.effort,
        })
        .from(subtasks)
        .innerJoin(tasks, eq(subtasks.taskId, tasks.id))
        .where(and(eq(tasks.projectId, projectId), isNull(tasks.deletedAt), isNull(subtasks.deletedAt)))
        .all();
      const agentRows = db
        .select({ id: agents.id, name: agents.name, lastSeenAt: agents.lastSeenAt })
        .from(agents)
        .where(eq(agents.projectId, projectId))
        .all();
      return { rows, taskRows, subtaskRows, agentRows, from };
    })();

    const metrics = computeMetrics({
      projectId,
      rows: input.rows,
      tasks: input.taskRows,
      subtasks: input.subtaskRows,
      agents: input.agentRows,
      from: input.from,
      to: opts.to,
      now: nowMs,
      includeSubtasks: opts.includeSubtasks,
      includeArchived: opts.includeArchived,
      weeks: opts.weeks,
    });
    return {
      ...metrics,
      handoffFeedback: handoffFeedbackStats(db, projectId, metrics.from, metrics.to),
    };
  }

  return { forProject };
}
