import type { CheckKind, FlakyTest, ReportCheckInput, RetriedPass, TaskCheck } from '@awm/shared';
import { and, desc, eq, sql } from 'drizzle-orm';
import type { Db } from '../db/index.js';
import { flakyTests, taskChecks } from '../db/schema.js';
import { newId, now } from '../util.js';
import type { ActivityService } from './activity.js';
import type { AgentsService } from './agents.js';
import type { Actor, ServiceContext } from './context.js';
import type { ProjectsService } from './projects.js';
import { emitTaskChanged } from './task-events.js';
import { assertLiveSubtaskOf, mustGetLiveTaskRef } from './task-queries.js';

export type ChecksService = ReturnType<typeof createChecksService>;

/** How many checks the task detail carries (newest first). */
export const TASK_DETAIL_CHECKS_LIMIT = 20;
/** Default / max page of `listFlaky`. */
export const FLAKY_LIST_DEFAULT = 50;
export const FLAKY_LIST_MAX = 200;

export interface ReportCheckResult {
  check: TaskCheck;
  /** The flaky_tests rows this report touched (one per distinct retried pass), after the update. */
  flaky: FlakyTest[];
}

const newestFirst = [desc(taskChecks.createdAt), desc(sql`${taskChecks}.rowid`)];

/** The task's checks, newest first (at most `limit`). */
export function checksOf(db: Db, taskId: string, limit?: number): TaskCheck[] {
  const q = db
    .select()
    .from(taskChecks)
    .where(eq(taskChecks.taskId, taskId))
    .orderBy(...newestFirst);
  return limit === undefined ? q.all() : q.limit(limit).all();
}

/** The status of the task's newest check of `kind`; null when none was reported. */
export function latestCheckStatus(db: Db, taskId: string, kind: CheckKind): TaskCheck['status'] | null {
  return (
    db
      .select({ status: taskChecks.status })
      .from(taskChecks)
      .where(and(eq(taskChecks.taskId, taskId), eq(taskChecks.kind, kind)))
      .orderBy(...newestFirst)
      .limit(1)
      .get()?.status ?? null
  );
}

/**
 * Text of the Definition-of-Done item a green test + typecheck run confirms ("Typecheck and related tests green", ...).
 * See `autoConfirmableDodIds`.
 */
export const TESTS_GREEN_DOD_RE = /typecheck.*tests?.*green|tests?.*typecheck.*green/i;

/**
 * DoD item ids the reported checks confirm on their own: the items matching TESTS_GREEN_DOD_RE, when the task's newest
 * `test` check AND newest `typecheck` check both exist and passed. [] otherwise (never on a missing or failed check).
 */
export function autoConfirmableDodIds(
  db: Db,
  taskId: string,
  items: readonly { id: string; text: string }[],
): string[] {
  const matching = items.filter((i) => TESTS_GREEN_DOD_RE.test(i.text));
  if (matching.length === 0) return [];
  if (latestCheckStatus(db, taskId, 'test') !== 'passed') return [];
  if (latestCheckStatus(db, taskId, 'typecheck') !== 'passed') return [];
  return matching.map((i) => i.id);
}

/** Distinct retried passes (same file + name once). */
const distinctPasses = (passes: readonly RetriedPass[]): RetriedPass[] => {
  const seen = new Set<string>();
  return passes.filter((p) => {
    const key = `${p.file}\u0000${p.name}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
};

/**
 * Reported checks (test / lint / typecheck runs, AWM-582): one `task_checks` row per run; a test that passed only on a
 * retry counts into the project's flaky-test registry (`flaky_tests`). Recording a check never bumps the task's
 * `updatedAt` (an observation, like a gate check) but emits `task.changed` so the UI refreshes.
 */
export function createChecksService(
  ctx: ServiceContext,
  deps: { activity: ActivityService; agents: AgentsService; projects: ProjectsService },
) {
  const { db } = ctx;

  return {
    /**
     * Stores the check (NotFoundError for an unknown / deleted task or a `subtaskId` that is not a live subtask of
     * it; nothing written), upserts every distinct retried pass into flaky_tests (count + 1, lastSeen now, taskId
     * appended once), records `task.check_reported` and emits `task.changed`, all in one transaction.
     */
    report(taskId: string, input: ReportCheckInput, actor?: Actor): ReportCheckResult {
      const result = ctx.mutate(() => {
        const ref = mustGetLiveTaskRef(db, taskId);
        if (input.subtaskId) assertLiveSubtaskOf(db, taskId, input.subtaskId);
        const ts = now();
        const agentId = actor?.agentId && deps.agents.get(actor.agentId) ? actor.agentId : null;
        const check = db
          .insert(taskChecks)
          .values({
            id: newId(),
            taskId,
            subtaskId: input.subtaskId ?? null,
            agentId,
            kind: input.kind,
            status: input.status,
            command: input.command,
            durationMs: input.durationMs ?? null,
            total: input.total ?? null,
            failures: input.failures ?? [],
            retriedPass: input.retriedPass ?? [],
            createdAt: ts,
          })
          .returning()
          .get();
        const flaky: FlakyTest[] = distinctPasses(input.retriedPass ?? []).map((p) => {
          const where = and(
            eq(flakyTests.projectId, ref.projectId),
            eq(flakyTests.file, p.file),
            eq(flakyTests.name, p.name),
          );
          const existing = db.select().from(flakyTests).where(where).get();
          if (!existing) {
            return db
              .insert(flakyTests)
              .values({
                id: newId(),
                projectId: ref.projectId,
                file: p.file,
                name: p.name,
                count: 1,
                firstSeen: ts,
                lastSeen: ts,
                taskIds: [taskId],
              })
              .returning()
              .get();
          }
          const taskIds = existing.taskIds.includes(taskId) ? existing.taskIds : [...existing.taskIds, taskId];
          return db
            .update(flakyTests)
            .set({ count: existing.count + 1, lastSeen: ts, taskIds })
            .where(eq(flakyTests.id, existing.id))
            .returning()
            .get();
        });
        deps.activity.record({
          projectId: ref.projectId,
          taskId,
          subtaskId: check.subtaskId,
          agentId: actor?.agentId,
          type: 'task.check_reported',
          payload: {
            checkId: check.id,
            kind: check.kind,
            status: check.status,
            failures: check.failures.length,
            retriedPass: check.retriedPass.length,
            ...(check.subtaskId ? { subtaskId: check.subtaskId } : {}),
          },
        });
        emitTaskChanged(ctx, ref.projectId, taskId);
        return { check, flaky };
      });
      // A replayed hook write must not make its agent look live.
      if (actor?.agentId && !actor.replayed) deps.agents.touch(actor.agentId);
      return result;
    },

    /** The live task's checks, newest first (NotFoundError for an unknown / deleted task). */
    list(taskId: string): TaskCheck[] {
      mustGetLiveTaskRef(db, taskId);
      return checksOf(db, taskId);
    },

    /** The project's flaky tests, most retried first (then most recently seen); NotFoundError for an unknown project. */
    listFlaky(projectId: string, opts: { limit?: number } = {}): FlakyTest[] {
      deps.projects.mustGet(projectId);
      const limit = Math.min(Math.max(opts.limit ?? FLAKY_LIST_DEFAULT, 1), FLAKY_LIST_MAX);
      return db
        .select()
        .from(flakyTests)
        .where(eq(flakyTests.projectId, projectId))
        .orderBy(desc(flakyTests.count), desc(flakyTests.lastSeen))
        .limit(limit)
        .all();
    },
  };
}
