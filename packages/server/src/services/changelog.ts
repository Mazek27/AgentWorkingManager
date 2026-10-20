import {
  type ActivityType,
  type ChangelogEntry,
  type ChangelogSummarySource,
  type CustomField,
  type Effort,
  EXPORT_SUMMARY_MAX_CHARS,
  type ProjectChangelog,
  resolveChangelogRange,
} from '@awm/shared';
import { and, asc, eq, gte, inArray, isNotNull, isNull, lte, or, type SQL, type SQLWrapper, sql } from 'drizzle-orm';
import { activity, customFields, noteEntries, subtasks, tasks } from '../db/schema.js';
import type { ServiceContext } from './context.js';
import { taskCompletions } from './metrics.js';
import type { ProjectsService } from './projects.js';
import { fieldValuesByTask, namedFieldValues } from './task-fields.js';
import { effortTotals, liveTask, parseSummary, queryTasks } from './task-queries.js';

/** Truncates to `max` chars, ending in "…". */
export function truncateSummary(text: string, max: number = EXPORT_SUMMARY_MAX_CHARS): string {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

/** Start of a paragraph appended to notes by add_note before protocol 15: `[2026-10-07T20:15:00Z] `. */
const NOTE_ENTRY_RE = /(?:^|\n\n)\[\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z](?: |$)/g;

/**
 * Fallback summary from the notes: the last timestamped paragraph without its `[ts] ` prefix; the whole trimmed
 * notes when there is no timestamped paragraph (notes replaced via `update_task`); null when empty. Capped.
 */
export function pickSummary(notes: string | null | undefined): string | null {
  const text = notes?.trim();
  if (!text) return null;
  let last: RegExpMatchArray | undefined;
  for (const m of text.matchAll(NOTE_ENTRY_RE)) last = m;
  const body = last ? text.slice(last.index! + last[0].length).trim() : text;
  return body ? truncateSummary(body) : null;
}

/**
 * Summary when a task has no handoff: its newest task-level note entry, else (boards from before note entries) the
 * last timestamped paragraph of `notes` (`pickSummary`). Capped; null when there is neither.
 */
export function noteSummary(lastEntryBody: string | null | undefined, notes: string | null | undefined): string | null {
  const body = lastEntryBody?.trim();
  return body ? truncateSummary(body) : pickSummary(notes);
}

/** Activity types the status replay needs for task completions (task-level rows only). */
const REPLAY_TYPES: ActivityType[] = [
  'task.created',
  'task.status_changed',
  'task.claimed',
  'task.released',
  'task.deleted',
];

export interface ChangelogOptions {
  /** `YYYY-MM-DD` or ISO-8601 (see `resolveChangelogRange`); validated at the boundary. */
  since?: string;
  until?: string;
  includeSubtasks?: boolean;
  /** Default true. */
  includeArchived?: boolean;
}

export type ChangelogService = ReturnType<typeof createChangelogService>;

/** Read-only changelog export (CONTRACT "Changelog export"): no activity rows, no events. */
export function createChangelogService(ctx: ServiceContext, deps: { projects: ProjectsService }) {
  const { db } = ctx;

  function build(projectId: string, opts: ChangelogOptions = {}, nowMs: number = Date.now()): ProjectChangelog {
    const range = resolveChangelogRange(opts.since, opts.until);
    // Only done tasks that can have completed in the window are read (CONTRACT "Changelog export"): a completion is
    // an activity row of the task (or, for legacy tasks without one, its creation), so with a bound only tasks with a
    // replay row or their creation in the window are candidates; their whole history is replayed.
    const within = (col: SQLWrapper): SQL | undefined =>
      and(
        range.since !== null ? gte(col, range.since) : undefined,
        range.until !== null ? lte(col, range.until) : undefined,
      );
    const touched =
      range.since === null && range.until === null
        ? undefined
        : or(
            within(tasks.createdAt),
            inArray(
              tasks.id,
              db
                .select({ id: sql<string>`${activity.taskId}` })
                .from(activity)
                .where(
                  and(
                    eq(activity.projectId, projectId),
                    within(activity.createdAt),
                    isNull(activity.subtaskId),
                    inArray(activity.type, REPLAY_TYPES),
                  ),
                ),
            ),
          );
    const candidates = and(eq(tasks.projectId, projectId), eq(tasks.status, 'done'), liveTask, touched);
    const candidateIds = db.select({ id: tasks.id }).from(tasks).where(candidates);
    // One read transaction: tasks, summaries, activity and subtasks come from the same snapshot.
    const data = db.$client.transaction(() => {
      const project = deps.projects.mustGet(projectId);
      const done = queryTasks(
        db,
        and(candidates, (opts.includeArchived ?? true) ? undefined : isNull(tasks.archivedAt)),
      );
      const extras = db
        .select({
          id: tasks.id,
          summary: tasks.summary,
          notes: tasks.notes,
          files: tasks.files,
          commits: tasks.commits,
        })
        .from(tasks)
        .where(candidates)
        .all();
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
        .where(
          and(inArray(activity.taskId, candidateIds), isNull(activity.subtaskId), inArray(activity.type, REPLAY_TYPES)),
        )
        .orderBy(asc(activity.createdAt), asc(sql`rowid`))
        .all();
      const effortRows = db
        .select({ taskId: subtasks.taskId, effort: subtasks.effort })
        .from(subtasks)
        .innerJoin(tasks, eq(subtasks.taskId, tasks.id))
        .where(and(candidates, isNull(subtasks.deletedAt), isNotNull(subtasks.effort)))
        .all();
      const doneSubtasks = opts.includeSubtasks
        ? db
            .select({ taskId: subtasks.taskId, title: subtasks.title, status: subtasks.status })
            .from(subtasks)
            .innerJoin(tasks, eq(subtasks.taskId, tasks.id))
            .where(and(candidates, eq(subtasks.status, 'done'), isNull(subtasks.deletedAt)))
            .orderBy(asc(subtasks.position), asc(subtasks.createdAt), asc(subtasks.id))
            .all()
        : [];
      // Task-level entries of the done tasks, oldest first: the Map below keeps the newest per task.
      const lastEntries = db
        .select({ taskId: noteEntries.taskId, body: noteEntries.body })
        .from(noteEntries)
        .innerJoin(tasks, eq(tasks.id, noteEntries.taskId))
        .where(and(candidates, isNull(noteEntries.subtaskId)))
        .orderBy(asc(noteEntries.createdAt), asc(sql`${noteEntries}.rowid`))
        .all();
      // Custom field values (live fields, every one, not only the card / row ones) for the portable `fields`.
      const liveFields = db
        .select()
        .from(customFields)
        .where(and(eq(customFields.projectId, projectId), isNull(customFields.archivedAt)))
        .orderBy(asc(customFields.position), asc(customFields.id))
        .all()
        .map((f) => ({ ...f, options: f.options ?? [] }) as CustomField);
      const fieldValues = liveFields.length > 0 ? fieldValuesByTask(db, candidates!, 'all') : new Map();
      return { project, done, extras, rows, effortRows, doneSubtasks, lastEntries, liveFields, fieldValues };
    })();

    const completions = taskCompletions({ rows: data.rows, tasks: data.done });
    const extras = new Map(data.extras.map((e) => [e.id, e]));
    const lastEntry = new Map(data.lastEntries.map((e) => [e.taskId, e.body]));
    const subsByTask = new Map<string, Array<{ title: string; status: 'done' }>>();
    for (const s of data.doneSubtasks) {
      const list = subsByTask.get(s.taskId) ?? [];
      list.push({ title: s.title, status: 'done' });
      subsByTask.set(s.taskId, list);
    }

    const effortByTask = new Map<string, Array<{ effort: Effort | null }>>();
    for (const r of data.effortRows) {
      const list = effortByTask.get(r.taskId) ?? [];
      list.push({ effort: r.effort });
      effortByTask.set(r.taskId, list);
    }

    const entries: ChangelogEntry[] = [];
    for (const t of data.done) {
      const completion = completions.get(t.id);
      const completedAt = completion?.at ?? t.createdAt;
      if (range.since !== null && completedAt < range.since) continue;
      if (range.until !== null && completedAt > range.until) continue;
      const extra = extras.get(t.id);
      const fields = namedFieldValues(data.liveFields, data.fieldValues.get(t.id));
      const handoff = parseSummary(extra?.summary);
      let summary: string | null = null;
      let summarySource: ChangelogSummarySource | null = null;
      if (handoff?.changed.trim()) {
        summary = truncateSummary(handoff.changed.trim());
        summarySource = 'handoff';
      } else {
        summary = noteSummary(lastEntry.get(t.id), extra?.notes);
        summarySource = summary === null ? null : 'notes';
      }
      entries.push({
        taskId: t.id,
        title: t.title,
        completedAt,
        completedBy: completion?.agentName ?? null,
        summary,
        summarySource,
        remaining: handoff?.remaining ?? '',
        commits: extra?.commits ?? [],
        files: extra?.files ?? [],
        openSubtasks: t.subtaskCounts.total - t.subtaskCounts.done,
        archived: t.archivedAt !== null,
        dueDate: t.dueDate,
        costUsd: effortTotals(effortByTask.get(t.id) ?? [])?.costUsd ?? null,
        ...(Object.keys(fields).length > 0 ? { fields } : {}),
        ...(opts.includeSubtasks ? { subtasks: subsByTask.get(t.id) ?? [] } : {}),
      });
    }
    entries.sort((a, b) =>
      a.completedAt < b.completedAt ? 1 : a.completedAt > b.completedAt ? -1 : a.taskId < b.taskId ? -1 : 1,
    );

    const priced = entries.filter((e) => e.costUsd != null);
    return {
      project: { id: data.project.id, name: data.project.name },
      since: range.since,
      until: range.until,
      generatedAt: new Date(nowMs).toISOString(),
      total: entries.length,
      entries,
      costUsd:
        priced.length > 0 ? Math.round(priced.reduce((n, e) => n + (e.costUsd ?? 0), 0) * 10_000) / 10_000 : null,
    };
  }

  return { build };
}
