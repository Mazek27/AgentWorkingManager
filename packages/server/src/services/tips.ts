import {
  type ActivityType,
  BOARD_EVENT_PROJECT_ID,
  type TipsItem,
  type TipsReport,
  type TipsReportData,
  type TipsSection,
  type TipsSectionId,
} from '@awm/shared';
import { and, desc, eq, gte, inArray, isNull, lt, type SQL } from 'drizzle-orm';
import { activity, flakyTests, taskChecks, tasks, tipsReports } from '../db/schema.js';
import { InvalidInputError } from '../errors.js';
import { now as isoNow, newId } from '../util.js';
import type { ServiceContext } from './context.js';
import type { ProjectsService } from './projects.js';
import { taskKeySql } from './task-queries.js';
import { renderTipsMarkdown } from './tips-markdown.js';

export type TipsService = ReturnType<typeof createTipsService>;

export interface TipsConfig {
  /** Clock (default `new Date()`); injectable for tests. */
  clock?: () => Date;
}

/** Items per section at most (the most significant first). */
export const TIPS_SECTION_MAX = 10;
/** The report window `generate` covers: the 24 h ending at `now`. */
export const TIPS_WINDOW_MS = 86_400_000;
/** `list` default / max number of reports (one per day). */
export const TIPS_LIST_DEFAULT_DAYS = 14;
export const TIPS_LIST_MAX_DAYS = 90;

/** `task.path_conflict` is matched by name only (it may not be written by this server version). */
const PATH_CONFLICT = 'task.path_conflict';
const WARNING_TYPES = [
  'task.overlap_warned',
  PATH_CONFLICT,
  'task.budget_warned',
  'task.auto_resumed',
  'task.auto_resume_gave_up',
] as const;

const SECTION_TITLES: Record<TipsSectionId, string> = {
  friction: 'Recurring friction',
  checks: 'Failing checks',
  flaky: 'Flaky tests',
  budget: 'Tasks over budget',
  overlaps: 'Repeated file overlaps',
  path_conflicts: 'Path conflicts',
  auto_resume: 'Auto-resumed tasks',
};

/** Friction grouping key: case-folded, whitespace collapsed, trailing punctuation dropped. */
export const normalizeFriction = (text: string): string =>
  text
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[\s.,;:!]+$/, '');

const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
const str = (v: unknown): string | undefined => (typeof v === 'string' && v ? v : undefined);
const num = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);
const strings = (v: unknown): string[] =>
  Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string' && x.trim() !== '') : [];

/** A group of occurrences that becomes one TipsItem. */
interface Group {
  label: string;
  count: number;
  /** Secondary rank (higher first) after `count`. */
  weight: number;
  taskIds: Set<string>;
  projectIds: Set<string>;
  detail?: string;
  /** Free-form extra data the section uses to build `detail`. */
  extra: Record<string, unknown>;
}

const group = (map: Map<string, Group>, key: string, label: string): Group => {
  let g = map.get(key);
  if (!g) {
    g = { label, count: 0, weight: 0, taskIds: new Set(), projectIds: new Set(), extra: {} };
    map.set(key, g);
  }
  return g;
};

/**
 * Ranked, capped items: count desc, then weight desc (`by: 'weight'`: weight first, then count), then label (stable,
 * deterministic).
 */
function rank(groups: Iterable<Group>, global: boolean, by: 'count' | 'weight' = 'count'): TipsItem[] {
  const primary = (a: Group, b: Group) =>
    by === 'count' ? b.count - a.count || b.weight - a.weight : b.weight - a.weight || b.count - a.count;
  return [...groups]
    .sort((a, b) => primary(a, b) || a.label.localeCompare(b.label))
    .slice(0, TIPS_SECTION_MAX)
    .map((g) => {
      const item: TipsItem = { label: g.label, count: g.count };
      if (g.detail) item.detail = g.detail;
      if (g.taskIds.size > 0) item.taskIds = [...g.taskIds];
      // The all-projects report names the item's project when it comes from exactly one.
      if (global && g.projectIds.size === 1) item.projectId = [...g.projectIds][0];
      return item;
    });
}

/**
 * Daily Features tips (task #9bF3WoDcLofX): `collect` aggregates reported checks, flaky retries, handoff retros and the
 * warning activity (overlaps, path conflicts, budget, auto-resume) of a window into ranked sections; `generate`
 * stores one report per project (null = all projects) and day, replacing a rerun of the same day.
 */
export function createTipsService(ctx: ServiceContext, deps: { projects: ProjectsService }, config: TipsConfig = {}) {
  const { db } = ctx;
  const clock = config.clock ?? (() => new Date());

  const activityIn = (projectId: string | null, windowStart: string, windowEnd: string, extra?: SQL) =>
    and(
      projectId === null ? undefined : eq(activity.projectId, projectId),
      gte(activity.createdAt, windowStart),
      lt(activity.createdAt, windowEnd),
      extra,
    );

  /** Key + title of the tasks (deleted ones too: the report names what happened). */
  function taskRefs(ids: Iterable<string>): Map<string, { key: string | null; title: string; projectId: string }> {
    const list = [...new Set(ids)];
    const out = new Map<string, { key: string | null; title: string; projectId: string }>();
    for (let i = 0; i < list.length; i += 500) {
      const rows = db
        .select({ id: tasks.id, key: taskKeySql, title: tasks.title, projectId: tasks.projectId })
        .from(tasks)
        .where(inArray(tasks.id, list.slice(i, i + 500)))
        .all();
      for (const r of rows) out.set(r.id, { key: r.key, title: r.title, projectId: r.projectId });
    }
    return out;
  }

  function collect(projectId: string | null, windowStart: string, windowEnd: string): TipsReportData {
    if (projectId !== null) deps.projects.mustGet(projectId);
    if (windowStart > windowEnd) throw new InvalidInputError('windowStart must not be after windowEnd');
    const global = projectId === null;

    return db.$client.transaction(() => {
      // --- checks + flaky retries (task_checks rows of the window) ---
      const checkRows = db
        .select({
          taskId: taskChecks.taskId,
          projectId: tasks.projectId,
          kind: taskChecks.kind,
          status: taskChecks.status,
          failures: taskChecks.failures,
          retriedPass: taskChecks.retriedPass,
        })
        .from(taskChecks)
        .innerJoin(tasks, eq(tasks.id, taskChecks.taskId))
        .where(
          and(
            global ? undefined : eq(tasks.projectId, projectId),
            gte(taskChecks.createdAt, windowStart),
            lt(taskChecks.createdAt, windowEnd),
          ),
        )
        .all();

      // --- activity of the window: handoffs (retros) and warnings ---
      const actRows = db
        .select({
          projectId: activity.projectId,
          taskId: activity.taskId,
          type: activity.type,
          payload: activity.payload,
          createdAt: activity.createdAt,
        })
        .from(activity)
        .where(
          activityIn(
            projectId,
            windowStart,
            windowEnd,
            inArray(activity.type, ['task.handoff', ...WARNING_TYPES] as unknown as ActivityType[]),
          ),
        )
        .all();

      const taskIdsSeen = new Set<string>();
      for (const r of checkRows) taskIdsSeen.add(r.taskId);
      for (const r of actRows) {
        if (r.taskId) taskIdsSeen.add(r.taskId);
        const other = str(r.payload.otherTaskId);
        if (other) taskIdsSeen.add(other);
      }
      const refs = taskRefs(taskIdsSeen);
      const taskLabel = (id: string) => {
        const ref = refs.get(id);
        if (!ref) return id;
        return ref.key ? `${ref.key} ${ref.title}` : ref.title;
      };
      const taskKey = (id: string) => refs.get(id)?.key ?? id;

      const sections: TipsSection[] = [];
      const push = (id: TipsSectionId, items: TipsItem[]) => {
        if (items.length > 0) sections.push({ id, title: SECTION_TITLES[id], items });
      };

      // Friction: retro.friction strings of the window's handoffs, normalised and grouped, most frequent first.
      const friction = new Map<string, Group>();
      let retros = 0;
      for (const r of actRows) {
        if (r.type !== 'task.handoff') continue;
        const retro = r.payload.retro as { friction?: unknown } | undefined;
        const items = strings(retro?.friction);
        if (items.length === 0) continue;
        retros++;
        // One handoff counts each distinct friction point once.
        for (const key of new Set(items.map(normalizeFriction))) {
          if (!key) continue;
          const original = items.find((f) => normalizeFriction(f) === key) ?? key;
          const g = group(friction, key, original.replace(/\s+/g, ' ').trim());
          g.count++;
          if (r.taskId) g.taskIds.add(r.taskId);
          g.projectIds.add(r.projectId);
        }
      }
      push('friction', rank(friction.values(), global));

      // Checks: failed runs grouped by (project in the global report,) kind; detail = failed/total + top failures.
      const checks = new Map<string, Group>();
      let checkFailures = 0;
      const runsByKind = new Map<string, number>();
      for (const r of checkRows) {
        const key = `${global ? r.projectId : ''}\u0000${r.kind}`;
        runsByKind.set(key, (runsByKind.get(key) ?? 0) + 1);
        if (r.status !== 'failed') continue;
        checkFailures++;
        const g = group(checks, key, `${r.kind} runs failed`);
        g.count++;
        g.taskIds.add(r.taskId);
        g.projectIds.add(r.projectId);
        const byName = (g.extra.failures ??= new Map<string, number>()) as Map<string, number>;
        for (const f of r.failures) {
          const name = f.file ? `${f.file} > ${f.name}` : f.name;
          byName.set(name, (byName.get(name) ?? 0) + 1);
        }
      }
      for (const [key, g] of checks) {
        const total = runsByKind.get(key) ?? g.count;
        const top = [...((g.extra.failures as Map<string, number> | undefined) ?? new Map<string, number>())]
          .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
          .slice(0, 3)
          .map(([name, n]) => `${name} (${n})`);
        g.weight = total;
        g.detail = `${g.count} of ${total} runs failed${top.length ? `; most failing: ${top.join(', ')}` : ''}`;
      }
      push('checks', rank(checks.values(), global));

      // Flaky: tests that passed only on a retry in the window, most retried first; detail = all-time count.
      const flaky = new Map<string, Group>();
      for (const r of checkRows) {
        const seen = new Set<string>();
        for (const p of r.retriedPass) {
          const id = `${p.file}\u0000${p.name}`;
          if (seen.has(id)) continue;
          seen.add(id);
          const g = group(flaky, `${r.projectId}\u0000${id}`, `${p.file} > ${p.name}`);
          g.count++;
          g.taskIds.add(r.taskId);
          g.projectIds.add(r.projectId);
          g.extra.projectId = r.projectId;
          g.extra.file = p.file;
          g.extra.name = p.name;
        }
      }
      for (const g of flaky.values()) {
        const row = db
          .select({ count: flakyTests.count })
          .from(flakyTests)
          .where(
            and(
              eq(flakyTests.projectId, g.extra.projectId as string),
              eq(flakyTests.file, g.extra.file as string),
              eq(flakyTests.name, g.extra.name as string),
            ),
          )
          .get();
        if (row) {
          g.weight = row.count;
          g.detail = `${row.count} retried ${row.count === 1 ? 'pass' : 'passes'} in total`;
        }
      }
      push('flaky', rank(flaky.values(), global));

      // Budget: tasks with a budget warning in the window, highest threshold reached first.
      const budget = new Map<string, Group>();
      // Overlaps: unordered task pairs, most warnings first (each warning writes one row per side).
      const overlaps = new Map<string, Group>();
      const pathConflicts = new Map<string, Group>();
      const autoResume = new Map<string, Group>();
      let warnings = 0;
      for (const r of actRows) {
        if (r.type === 'task.handoff' || !r.taskId) continue;
        const taskId = r.taskId;
        const p = r.payload;
        if (r.type === 'task.budget_warned') {
          warnings++;
          const g = group(budget, taskId, taskLabel(taskId));
          g.count++;
          g.taskIds.add(taskId);
          g.projectIds.add(r.projectId);
          const pct = num(p.pct) ?? num(p.threshold) ?? 0;
          if (pct >= g.weight) {
            g.weight = pct;
            const spent = num(p.spentUsd);
            const limit = num(p.budgetUsd);
            g.detail =
              spent !== undefined && limit !== undefined
                ? `${pct}% of $${limit.toFixed(2)} used ($${spent.toFixed(2)} spent)`
                : `${pct}% of the budget used`;
          }
        } else if (r.type === 'task.overlap_warned') {
          const other = str(p.otherTaskId);
          if (!other) continue;
          const [a, b] = [taskId, other].sort() as [string, string];
          const g = group(overlaps, `${a}\u0000${b}`, `${taskKey(a)} ↔ ${taskKey(b)}`);
          // One warning writes a row on each side: count the rows of the pair's first task.
          g.extra.rows = ((g.extra.rows as number | undefined) ?? 0) + 1;
          if (taskId === a) g.count++;
          g.taskIds.add(a);
          g.taskIds.add(b);
          g.projectIds.add(r.projectId);
          const files = (g.extra.files ??= new Set<string>()) as Set<string>;
          for (const f of strings(p.files)) files.add(f);
        } else if ((r.type as string) === PATH_CONFLICT) {
          warnings++;
          const g = group(pathConflicts, taskId, taskLabel(taskId));
          g.count++;
          g.taskIds.add(taskId);
          const other = str(p.otherTaskId);
          if (other) g.taskIds.add(other);
          g.projectIds.add(r.projectId);
          const files = (g.extra.files ??= new Set<string>()) as Set<string>;
          for (const f of [...strings(p.files), ...strings(p.paths), ...strings([p.path, p.file])]) files.add(f);
        } else if (r.type === 'task.auto_resumed' || r.type === 'task.auto_resume_gave_up') {
          warnings++;
          const g = group(autoResume, taskId, taskLabel(taskId));
          g.count++;
          g.taskIds.add(taskId);
          g.projectIds.add(r.projectId);
          if (r.type === 'task.auto_resume_gave_up') {
            g.weight = 1;
            g.extra.gaveUp = true;
          }
        }
      }
      for (const g of overlaps.values()) {
        // A side whose sorted-first row is missing (e.g. the other task is in a project out of scope) still counts.
        g.count = Math.max(g.count, Math.ceil((g.extra.rows as number) / 2));
        warnings += g.count;
        const files = [...((g.extra.files as Set<string> | undefined) ?? [])];
        if (files.length > 0)
          g.detail = `${files.slice(0, 5).join(', ')}${files.length > 5 ? ` and ${files.length - 5} more` : ''}`;
      }
      for (const g of pathConflicts.values()) {
        const files = [...((g.extra.files as Set<string> | undefined) ?? [])];
        if (files.length > 0)
          g.detail = `${files.slice(0, 5).join(', ')}${files.length > 5 ? ` and ${files.length - 5} more` : ''}`;
      }
      for (const g of autoResume.values()) {
        g.detail = g.extra.gaveUp ? 'gave up: the task stays orphaned' : 'resumed by a worker';
      }
      // Budget ranks by the share used; auto-resume puts the tasks it gave up on first.
      push('budget', rank(budget.values(), global, 'weight'));
      push('overlaps', rank(overlaps.values(), global));
      push('path_conflicts', rank(pathConflicts.values(), global));
      push('auto_resume', rank(autoResume.values(), global, 'weight'));

      const flakyCount = flaky.size;
      return {
        windowStart,
        windowEnd,
        totals: { checks: checkRows.length, checkFailures, flakyTests: flakyCount, retros, warnings },
        sections,
      };
    })();
  }

  const scopeWhere = (projectId: string | null) =>
    projectId === null ? isNull(tipsReports.projectId) : eq(tipsReports.projectId, projectId);

  const toReport = (row: typeof tipsReports.$inferSelect): TipsReport => ({
    id: row.id,
    projectId: row.projectId,
    day: row.day,
    data: JSON.parse(row.json) as TipsReportData,
    markdown: row.markdown,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  });

  const reportTitle = (projectId: string | null, day: string) =>
    projectId === null ? `Tips for ${day}: all projects` : `Tips for ${day}: ${deps.projects.mustGet(projectId).name}`;

  return {
    collect,

    /** Markdown of a report's data (pure). */
    renderMarkdown: renderTipsMarkdown,

    /**
     * Whether the window has anything to report for the project (null = any project): any activity row in
     * `[windowStart, windowEnd)` (reported checks, handoffs and warnings all write one).
     */
    hasActivity(projectId: string | null, windowStart: string, windowEnd: string): boolean {
      return (
        db
          .select({ id: activity.id })
          .from(activity)
          .where(activityIn(projectId, windowStart, windowEnd))
          .limit(1)
          .get() !== undefined
      );
    },

    /** Ids of the projects with any activity row in `[windowStart, windowEnd)` (the projects the daily job reports on). */
    activeProjectIds(windowStart: string, windowEnd: string): string[] {
      return db
        .selectDistinct({ projectId: activity.projectId })
        .from(activity)
        .where(activityIn(null, windowStart, windowEnd))
        .all()
        .map((r) => r.projectId)
        .filter((id) => deps.projects.get(id) !== undefined && id !== BOARD_EVENT_PROJECT_ID);
    },

    /**
     * Builds the report of the 24 h ending at `now` and stores it as the project's (null = all projects) report of
     * `day` (`YYYY-MM-DD`, computed by the caller in the project's timezone). A rerun of the same day replaces data and
     * Markdown, keeps id and createdAt and bumps updatedAt. Emits `tips.changed {projectId | BOARD_EVENT_PROJECT_ID, day}`.
     */
    generate(projectId: string | null, day: string, now: Date = clock()): TipsReport {
      if (!DAY_RE.test(day)) throw new InvalidInputError(`day must be YYYY-MM-DD: ${day}`);
      const windowEnd = now.toISOString();
      const windowStart = new Date(now.getTime() - TIPS_WINDOW_MS).toISOString();
      return ctx.mutate(() => {
        const data = collect(projectId, windowStart, windowEnd);
        const markdown = renderTipsMarkdown(data, { title: reportTitle(projectId, day) });
        const json = JSON.stringify(data);
        const existing = db
          .select()
          .from(tipsReports)
          .where(and(scopeWhere(projectId), eq(tipsReports.day, day)))
          .get();
        let ts = isoNow();
        // A rerun always moves updatedAt forward, even within the same millisecond.
        if (existing && ts <= existing.updatedAt) ts = new Date(Date.parse(existing.updatedAt) + 1).toISOString();
        const row = existing
          ? db
              .update(tipsReports)
              .set({ json, markdown, updatedAt: ts })
              .where(eq(tipsReports.id, existing.id))
              .returning()
              .get()
          : db
              .insert(tipsReports)
              .values({ id: newId(), projectId, day, json, markdown, createdAt: ts, updatedAt: ts })
              .returning()
              .get();
        ctx.emit({ type: 'tips.changed', projectId: projectId ?? BOARD_EVENT_PROJECT_ID, day });
        return toReport(row);
      });
    },

    /** The project's (null = all projects) reports, newest day first; `days` reports at most (default 14, max 90). */
    list(projectId: string | null, opts: { days?: number } = {}): TipsReport[] {
      if (projectId !== null) deps.projects.mustGet(projectId);
      const limit = Math.min(Math.max(Math.floor(opts.days ?? TIPS_LIST_DEFAULT_DAYS), 1), TIPS_LIST_MAX_DAYS);
      return db
        .select()
        .from(tipsReports)
        .where(scopeWhere(projectId))
        .orderBy(desc(tipsReports.day))
        .limit(limit)
        .all()
        .map(toReport);
    },

    /** The newest report of the project (null = all projects); null when none was generated yet. */
    latest(projectId: string | null): TipsReport | null {
      if (projectId !== null) deps.projects.mustGet(projectId);
      const row = db
        .select()
        .from(tipsReports)
        .where(scopeWhere(projectId))
        .orderBy(desc(tipsReports.day))
        .limit(1)
        .get();
      return row ? toReport(row) : null;
    },
  };
}
