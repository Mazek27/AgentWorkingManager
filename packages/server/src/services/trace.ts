import {
  type Effort,
  effortCostUsd,
  formatTaskKey,
  type ModelPrices,
  priceForModel,
  type TaskTrace,
  type TraceEffort,
  type TraceNode,
} from '@awm/shared';
import { and, asc, eq, inArray, isNull, sql } from 'drizzle-orm';
import { activity, agents, projects, subtasks, tasks } from '../db/schema.js';
import { NotFoundError } from '../errors.js';
import type { ServiceContext } from './context.js';
import { getModelPrices } from './model-prices.js';

/** A status change as `buildTrace` needs it (ordered by `createdAt`, then insertion). */
export interface TraceStatusRow {
  /** Subtask id for `subtask.status_changed`, null for a (child) task row. */
  subtaskId: string | null;
  taskId: string;
  to: string;
  agentName: string | null;
  createdAt: string;
}

export interface TraceStep {
  id: string;
  title: string;
  status: string;
  effort: Effort | null;
}

export interface TraceChild {
  id: string;
  key: string;
  title: string;
  status: string;
  /** Efforts of the child's live subtasks. */
  efforts: readonly Effort[];
}

const SUB_AGENT = /^(.+)\/sub-[^/]+$/;
const TERMINAL = new Set(['done', 'blocked']);

const round4 = (n: number) => Math.round(n * 10_000) / 10_000;

/** Sums efforts (token counts of the entries that have them); cost over the priced ones, null when none. */
export function sumEfforts(efforts: readonly Effort[], prices: Readonly<ModelPrices>): TraceEffort | null {
  if (efforts.length === 0) return null;
  const byModel = new Map<string, number>();
  let costUsd = 0;
  let priced = 0;
  const sum = { seconds: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0 };
  for (const e of efforts) {
    sum.seconds += e.seconds;
    sum.inputTokens += e.inputTokens ?? 0;
    sum.outputTokens += e.outputTokens ?? 0;
    sum.cacheReadTokens += e.cacheReadTokens ?? 0;
    if (e.model) byModel.set(e.model, (byModel.get(e.model) ?? 0) + (e.outputTokens ?? 0));
    const p = priceForModel(prices, e.model);
    if (p) {
      costUsd += effortCostUsd(e, p.price);
      priced++;
    }
  }
  let model: string | null = null;
  let best = -1;
  for (const [m, out] of byModel) {
    if (out > best) {
      model = m;
      best = out;
    }
  }
  return { ...sum, model, costUsd: priced > 0 ? round4(costUsd) : null };
}

/** First `in_progress` change and the end of the span (null = open) from one row's status changes (oldest first). */
function span(
  rows: readonly TraceStatusRow[],
  status: string,
): { start: string; end: string | null; agent: string | null } | null {
  const first = rows.findIndex((r) => r.to === 'in_progress');
  if (first < 0) return null;
  const start = rows[first]!;
  if (status === 'in_progress') return { start: start.createdAt, end: null, agent: start.agentName };
  const after = rows.slice(first + 1);
  const last = [...after].reverse().find((r) => TERMINAL.has(r.to)) ?? after[after.length - 1];
  return { start: start.createdAt, end: last ? last.createdAt : null, agent: start.agentName };
}

/** The trace of one task (CONTRACT "Task trace"): pure over the loaded rows. */
export function buildTrace(
  taskId: string,
  input: {
    steps: readonly TraceStep[];
    children: readonly TraceChild[];
    rows: readonly TraceStatusRow[];
    agentNames: ReadonlyMap<string, string>;
    prices: Readonly<ModelPrices>;
    now: string;
  },
): TaskTrace {
  const { prices } = input;
  const stepRows = new Map<string, TraceStatusRow[]>();
  const taskRows = new Map<string, TraceStatusRow[]>();
  for (const r of input.rows) {
    const map = r.subtaskId ? stepRows : taskRows;
    const key = r.subtaskId ?? r.taskId;
    const list = map.get(key) ?? [];
    list.push(r);
    map.set(key, list);
  }

  const steps: TraceNode[] = [];
  for (const st of input.steps) {
    const sp = span(stepRows.get(st.id) ?? [], st.status);
    if (!sp) continue;
    steps.push({
      id: st.id,
      kind: 'step',
      title: st.title,
      status: st.status,
      taskKey: null,
      agentName: sp.agent ?? (st.effort?.agentId ? (input.agentNames.get(st.effort.agentId) ?? null) : null),
      start: sp.start,
      end: sp.end,
      effort: st.effort ? sumEfforts([st.effort], prices) : null,
      children: [],
    });
  }
  steps.sort((a, b) => Date.parse(a.start) - Date.parse(b.start));

  // Subagent steps (agent `<parent>/sub-x`) nest under the parent step run by `<parent>` that was open at their start.
  const top: TraceNode[] = [];
  for (const s of steps) {
    const parentName = s.agentName ? SUB_AGENT.exec(s.agentName)?.[1] : undefined;
    let parent: TraceNode | undefined;
    if (parentName) {
      const at = Date.parse(s.start);
      for (const c of steps) {
        if (c === s || c.agentName !== parentName || Date.parse(c.start) > at) continue;
        if (c.end !== null && Date.parse(c.end) < at) continue;
        if (!parent || Date.parse(c.start) >= Date.parse(parent.start)) parent = c;
      }
    }
    if (parent) parent.children.push(s);
    else top.push(s);
  }

  for (const ch of input.children) {
    const sp = span(taskRows.get(ch.id) ?? [], ch.status);
    if (!sp) continue;
    top.push({
      id: ch.id,
      kind: 'task',
      title: ch.title,
      status: ch.status,
      taskKey: ch.key,
      agentName: sp.agent,
      start: sp.start,
      end: sp.end,
      effort: sumEfforts(ch.efforts, prices),
      children: [],
    });
  }
  top.sort((a, b) => Date.parse(a.start) - Date.parse(b.start));
  return { taskId, now: input.now, nodes: top };
}

/** Read-only task trace (CONTRACT "Task trace"): no activity rows, no events. */
export function createTraceService(ctx: ServiceContext) {
  const { db } = ctx;

  function get(taskId: string, nowMs: number = Date.now()): TaskTrace {
    return db.$client.transaction(() => {
      const task = db
        .select({ id: tasks.id, projectId: tasks.projectId, deletedAt: tasks.deletedAt })
        .from(tasks)
        .where(eq(tasks.id, taskId))
        .get();
      if (!task || task.deletedAt) throw new NotFoundError('Task', taskId);
      const projectKey = db
        .select({ key: projects.key })
        .from(projects)
        .where(eq(projects.id, task.projectId))
        .get()?.key;
      const childRows = db
        .select({ id: tasks.id, number: tasks.number, title: tasks.title, status: tasks.status })
        .from(tasks)
        .where(and(eq(tasks.parentId, taskId), isNull(tasks.deletedAt)))
        .all();
      const ids = [taskId, ...childRows.map((c) => c.id)];
      const subRows = db
        .select()
        .from(subtasks)
        .where(and(inArray(subtasks.taskId, ids), isNull(subtasks.deletedAt)))
        .orderBy(asc(subtasks.position))
        .all();
      const rows = db
        .select({
          type: activity.type,
          taskId: activity.taskId,
          subtaskId: activity.subtaskId,
          agentName: activity.agentName,
          payload: activity.payload,
          createdAt: activity.createdAt,
        })
        .from(activity)
        .where(
          and(inArray(activity.taskId, ids), inArray(activity.type, ['subtask.status_changed', 'task.status_changed'])),
        )
        .orderBy(asc(activity.createdAt), asc(sql`rowid`))
        .all();
      const statusRows: TraceStatusRow[] = [];
      for (const r of rows) {
        const p = r.payload as { to?: unknown; status?: unknown };
        const to = p.to ?? p.status;
        if (!r.taskId || typeof to !== 'string') continue;
        if (r.type === 'subtask.status_changed' && !r.subtaskId) continue;
        // The task's own status rows are not rendered; a child task's rows give its span.
        if (r.type === 'task.status_changed' && r.taskId === taskId) continue;
        statusRows.push({
          subtaskId: r.type === 'subtask.status_changed' ? r.subtaskId : null,
          taskId: r.taskId,
          to,
          agentName: r.agentName,
          createdAt: r.createdAt,
        });
      }
      const agentIds = new Set<string>();
      for (const s of subRows) if (s.effort?.agentId) agentIds.add(s.effort.agentId);
      const agentNames = new Map<string, string>();
      if (agentIds.size > 0) {
        for (const a of db
          .select({ id: agents.id, name: agents.name })
          .from(agents)
          .where(inArray(agents.id, [...agentIds]))
          .all())
          agentNames.set(a.id, a.name);
      }
      return buildTrace(taskId, {
        steps: subRows
          .filter((s) => s.taskId === taskId)
          .map((s) => ({ id: s.id, title: s.title, status: s.status, effort: s.effort ?? null })),
        children: childRows.map((c) => ({
          id: c.id,
          key: projectKey && c.number !== null ? formatTaskKey(projectKey, c.number) : `#${c.number ?? c.id}`,
          title: c.title,
          status: c.status,
          efforts: subRows.filter((s) => s.taskId === c.id && s.effort).map((s) => s.effort as Effort),
        })),
        rows: statusRows,
        agentNames,
        prices: getModelPrices().prices,
        now: new Date(nowMs).toISOString(),
      });
    })();
  }

  return { get };
}

export type TraceService = ReturnType<typeof createTraceService>;
