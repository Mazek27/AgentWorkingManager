import { resolveAutoResume } from '@awm/shared';
import { and, asc, count, desc, eq, gt, isNotNull, isNull } from 'drizzle-orm';
import { activity, agents, labels, projects, taskLabels, tasks, workers } from '../db/schema.js';
import type { ActivityService } from './activity.js';
import type { ServiceContext } from './context.js';
import type { NoteEntriesService } from './note-entries.js';
import { emitTaskChanged } from './task-events.js';
import type { TasksService } from './tasks.js';

export type AutoResumeService = ReturnType<typeof createAutoResumeService>;

/** What one `runDue` round did (task ids). */
export interface AutoResumeRunResult {
  /** Handed to the project's workers (`task.auto_resumed`). */
  resumed: string[];
  /** Out of attempts (`task.auto_resume_gave_up`). */
  gaveUp: string[];
  /** Due, but no live worker with a marker label in the project: nothing written, nothing counted. */
  skipped: string[];
}

/**
 * Orphan auto-resume (leader-only scheduler job `orphan-resume`). The server never spawns agents: it hands an
 * orphaned task to the project's `awm worker` slots, which pick orphaned tasks carrying their marker label
 * (CONTRACT "Workers"). For every project with `autoResume.enabled`, a live `in_progress` task held by a stale agent
 * whose `staleAt` is at least `delayMin` minutes old and that was not handed over since that `staleAt`:
 * - attempts (= its `task.auto_resumed` rows) < `maxAttempts`: adds the marker label of a live worker of the project
 *   (when missing), a note entry and `task.auto_resumed {attempt, maxAttempts, labelId, labelAdded, staleAgentId}`;
 *   no live labelled worker = skipped (nothing written, the attempt is not counted);
 * - out of attempts: once per staleness, a note entry, removes the marker labels auto-resume itself added and records
 *   `task.auto_resume_gave_up {attempts, maxAttempts, removedLabelIds}`; the task stays orphaned.
 * Never changes a task's status or assignee and never asks a human. Rows have no agent and no user (shown as "AWM").
 */
export function createAutoResumeService(
  ctx: ServiceContext,
  deps: { activity: ActivityService; noteEntries: NoteEntriesService; tasks: TasksService },
) {
  const { db } = ctx;

  /** Live in_progress tasks of the project whose assignee is stale since `<= cutoff` (oldest staleness first). */
  const dueTasks = (projectId: string, cutoff: string) =>
    db
      .select({ taskId: tasks.id, staleAgentId: agents.id, staleAt: agents.staleAt })
      .from(tasks)
      .innerJoin(agents, eq(agents.id, tasks.assignedAgentId))
      .where(
        and(
          eq(tasks.projectId, projectId),
          isNull(tasks.deletedAt),
          isNull(tasks.archivedAt),
          eq(tasks.status, 'in_progress'),
          isNotNull(agents.staleAt),
        ),
      )
      .orderBy(asc(agents.staleAt), asc(tasks.id))
      .all()
      .filter((r): r is typeof r & { staleAt: string } => r.staleAt !== null && r.staleAt <= cutoff);

  /** The marker label of the project's first live worker (by host, slot), or null when none runs. */
  const workerLabel = (projectId: string): string | null =>
    db
      .select({ labelId: workers.labelId })
      .from(workers)
      .innerJoin(agents, eq(agents.id, workers.agentId))
      .innerJoin(labels, eq(labels.id, workers.labelId))
      .where(
        and(
          eq(workers.projectId, projectId),
          isNull(workers.stoppedAt),
          isNotNull(workers.labelId),
          isNull(agents.staleAt),
          isNull(agents.removedAt),
        ),
      )
      .orderBy(asc(workers.host), asc(workers.slot))
      .get()?.labelId ?? null;

  const hasActivityAfter = (taskId: string, type: 'task.auto_resumed' | 'task.auto_resume_gave_up', after: string) =>
    !!db
      .select({ id: activity.id })
      .from(activity)
      .where(and(eq(activity.taskId, taskId), eq(activity.type, type), gt(activity.createdAt, after)))
      .get();

  const resumedRows = (taskId: string) =>
    db
      .select({ payload: activity.payload })
      .from(activity)
      .where(and(eq(activity.taskId, taskId), eq(activity.type, 'task.auto_resumed')))
      .orderBy(desc(activity.createdAt))
      .all();

  const attemptsOf = (taskId: string): number =>
    db
      .select({ n: count() })
      .from(activity)
      .where(and(eq(activity.taskId, taskId), eq(activity.type, 'task.auto_resumed')))
      .get()?.n ?? 0;

  const labelIdsOf = (taskId: string): string[] =>
    db
      .select({ labelId: taskLabels.labelId })
      .from(taskLabels)
      .where(eq(taskLabels.taskId, taskId))
      .all()
      .map((r) => r.labelId);

  return {
    runDue(now: Date): AutoResumeRunResult {
      const result: AutoResumeRunResult = { resumed: [], gaveUp: [], skipped: [] };
      const enabled = db
        .select({ id: projects.id, autoResume: projects.autoResume })
        .from(projects)
        .all()
        .map((p) => ({ id: p.id, settings: resolveAutoResume(p.autoResume) }))
        .filter((p) => p.settings.enabled);
      for (const { id: projectId, settings } of enabled) {
        const { delayMin, maxAttempts } = settings;
        const cutoff = new Date(now.getTime() - delayMin * 60_000).toISOString();
        for (const due of dueTasks(projectId, cutoff)) {
          const { taskId, staleAgentId, staleAt } = due;
          if (hasActivityAfter(taskId, 'task.auto_resumed', staleAt)) continue; // handed over, waiting for a worker
          const attempts = attemptsOf(taskId);
          if (attempts < maxAttempts) {
            const labelId = workerLabel(projectId);
            if (!labelId) {
              result.skipped.push(taskId);
              continue;
            }
            const attempt = attempts + 1;
            ctx.mutate(() => {
              const current = labelIdsOf(taskId);
              const labelAdded = !current.includes(labelId);
              if (labelAdded) deps.tasks.update(taskId, { labelIds: [...current, labelId] });
              deps.noteEntries.add(taskId, { text: `auto-resumed by AWM (attempt ${attempt}/${maxAttempts})` });
              deps.activity.record({
                projectId,
                taskId,
                type: 'task.auto_resumed',
                payload: { attempt, maxAttempts, labelId, labelAdded, staleAgentId },
              });
              emitTaskChanged(ctx, projectId, taskId);
            });
            result.resumed.push(taskId);
            continue;
          }
          if (hasActivityAfter(taskId, 'task.auto_resume_gave_up', staleAt)) continue;
          ctx.mutate(() => {
            const added = new Set(
              resumedRows(taskId)
                .filter((r) => r.payload.labelAdded === true && typeof r.payload.labelId === 'string')
                .map((r) => r.payload.labelId as string),
            );
            const current = labelIdsOf(taskId);
            const removedLabelIds = current.filter((id) => added.has(id));
            if (removedLabelIds.length > 0)
              deps.tasks.update(taskId, { labelIds: current.filter((id) => !added.has(id)) });
            deps.noteEntries.add(taskId, {
              text: `auto-resume gave up after ${attempts}/${maxAttempts} attempts; the task stays orphaned`,
            });
            deps.activity.record({
              projectId,
              taskId,
              type: 'task.auto_resume_gave_up',
              payload: { attempts, maxAttempts, removedLabelIds },
            });
            emitTaskChanged(ctx, projectId, taskId);
          });
          result.gaveUp.push(taskId);
        }
      }
      return result;
    },
  };
}
