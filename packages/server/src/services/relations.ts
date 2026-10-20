import {
  type LinkTasksInput,
  type LinkTasksResult,
  MAX_RELATIONS_PER_TASK,
  type RelationChange,
  type TaskRelationEdge,
  type TaskRelationKind,
  type TaskRelationSide,
  type TaskRelationsChangedPayload,
  type UnlinkTasksInput,
} from '@awm/shared';
import { and, eq, inArray, or } from 'drizzle-orm';
import { taskRelations, tasks } from '../db/schema.js';
import { ConflictError, DELETED_TASK_HINT, NotFoundError } from '../errors.js';
import { now } from '../util.js';
import type { ActivityService } from './activity.js';
import type { AgentsService } from './agents.js';
import type { Actor, ServiceContext } from './context.js';
import type { ProjectsService } from './projects.js';
import { emitTaskChanged } from './task-events.js';
import { projectRelations, relationRefs } from './task-queries.js';
import type { TasksService } from './tasks.js';

type TaskRow = typeof tasks.$inferSelect;
type RelationRow = typeof taskRelations.$inferSelect;

/** The side of a stored relation seen from `taskId` (one of its two ends). */
export function sideFrom(row: Pick<RelationRow, 'taskId' | 'kind'>, taskId: string): TaskRelationSide {
  if (row.taskId === taskId) return row.kind;
  return row.kind === 'duplicates' ? 'duplicatedBy' : 'relates';
}

/** The same relation seen from the other end. */
const mirrorSide = (side: TaskRelationSide): TaskRelationSide =>
  side === 'duplicates' ? 'duplicatedBy' : side === 'duplicatedBy' ? 'duplicates' : 'relates';

/** `#A relates to #B` / `#A duplicates #B` / `#A is duplicated by #B` (error texts). */
const describeSide = (a: string, side: TaskRelationSide, b: string): string =>
  side === 'relates'
    ? `#${a} relates to #${b}`
    : side === 'duplicates'
      ? `#${a} duplicates #${b}`
      : `#${a} is duplicated by #${b}`;

/**
 * Non-blocking relations between two tasks of one project (CONTRACT "Task relations"): `relates` (symmetric) and
 * `duplicates` (the task is a duplicate of the target, the original). One relation per pair of tasks; a task has at
 * most one original and the duplicates chain has no cycle. Relations never affect readiness (`blockedBy` does).
 */
export function createRelationsService(
  ctx: ServiceContext,
  deps: { activity: ActivityService; agents: AgentsService; tasks: TasksService; projects: ProjectsService },
) {
  const { db } = ctx;

  const touch = (actor: Actor) => {
    if (actor?.agentId && !actor.replayed) deps.agents.touch(actor.agentId);
  };

  /** The live task and the deduped live targets (404 unknown / deleted; 409 self / another project for `strict`). */
  const lookup = (taskId: string, targets: string[], strict: boolean): { task: TaskRow; others: TaskRow[] } => {
    const wanted = [...new Set(targets)];
    const rows = db
      .select()
      .from(tasks)
      .where(inArray(tasks.id, [taskId, ...wanted]))
      .all();
    const byId = new Map(rows.map((r) => [r.id, r]));
    const live = (id: string): TaskRow => {
      const row = byId.get(id);
      if (!row) throw new NotFoundError('Task', id);
      if (row.deletedAt) throw new NotFoundError('Task', id, DELETED_TASK_HINT);
      return row;
    };
    const task = live(taskId);
    const others: TaskRow[] = [];
    for (const id of wanted) {
      if (id === taskId) {
        if (strict) throw new ConflictError(`Task #${id} cannot be related to itself`);
        continue;
      }
      const other = live(id);
      if (other.projectId !== task.projectId) {
        if (strict) throw new ConflictError(`Task #${id} belongs to another project`);
        continue;
      }
      others.push(other);
    }
    return { task, others };
  };

  /** The stored relation between `a` and `b` in either direction (hidden ones included), or undefined. */
  const pairRow = (a: string, b: string): RelationRow | undefined =>
    db
      .select()
      .from(taskRelations)
      .where(
        or(
          and(eq(taskRelations.taskId, a), eq(taskRelations.relatedTaskId, b)),
          and(eq(taskRelations.taskId, b), eq(taskRelations.relatedTaskId, a)),
        ),
      )
      .get();

  /** The task's original (`duplicates` row it owns), hidden ones included. */
  const originalOf = (taskId: string): string | undefined =>
    db
      .select({ id: taskRelations.relatedTaskId })
      .from(taskRelations)
      .where(and(eq(taskRelations.taskId, taskId), eq(taskRelations.kind, 'duplicates')))
      .get()?.id;

  /**
   * The cycle `task -> target -> ... -> task` that a new `task duplicates target` would close along the duplicates
   * chain (each task has at most one original, so the walk is a path), or null. Hidden rows count, so a restore can
   * never close a cycle.
   */
  const duplicateCycle = (taskId: string, target: string): string[] | null => {
    const path = [taskId, target];
    const seen = new Set(path);
    let cur = originalOf(target);
    while (cur !== undefined) {
      path.push(cur);
      if (cur === taskId) return path;
      if (seen.has(cur)) return null;
      seen.add(cur);
      cur = originalOf(cur);
    }
    return null;
  };

  /**
   * Records `task.relations_changed` on the task, a `mirror: true` copy on each other affected task (seen from that
   * task), bumps `updatedAt` on all of them and queues `task.changed` for each. Must run inside `ctx.mutate`.
   */
  const recordChange = (
    task: TaskRow,
    changes: { other: TaskRow; side: TaskRelationSide }[],
    field: 'added' | 'removed',
    actor: Actor,
  ): void => {
    const ts = now();
    const ids = [task.id, ...changes.map((c) => c.other.id)];
    db.update(tasks).set({ updatedAt: ts }).where(inArray(tasks.id, ids)).run();
    const base = { projectId: task.projectId, agentId: actor?.agentId };
    const own: RelationChange[] = changes.map((c) => ({ taskId: c.other.id, title: c.other.title, relation: c.side }));
    const payload = (list: RelationChange[], mirror: boolean): TaskRelationsChangedPayload => ({
      added: field === 'added' ? list : [],
      removed: field === 'removed' ? list : [],
      ...(mirror ? { mirror: true as const } : {}),
    });
    deps.activity.record({ ...base, taskId: task.id, type: 'task.relations_changed', payload: payload(own, false) });
    for (const c of changes) {
      const seen: RelationChange = { taskId: task.id, title: task.title, relation: mirrorSide(c.side) };
      deps.activity.record({
        ...base,
        taskId: c.other.id,
        type: 'task.relations_changed',
        payload: payload([seen], true),
      });
    }
    for (const id of ids) emitTaskChanged(ctx, task.projectId, id);
  };

  /** Live relations of a task (both directions; hidden ones do not count toward the limit). */
  const liveCount = (taskId: string): number => relationRefs(db, taskId).length;

  return {
    /**
     * Relates the task to each target (deduped) with `kind`, in one transaction (CONTRACT "Task relations").
     * Unknown / deleted task -> NotFoundError (restore hint); self, another project, a pair already related with
     * another kind or direction, a second original, a duplicates cycle or more than MAX_RELATIONS_PER_TASK on an
     * end -> ConflictError (nothing written). An existing identical relation is a no-op. `close: true` (duplicates)
     * sets a task that is not done to done through `tasks.update` (review gate, DoD snapshot, question cancelling);
     * when that fails the link rolls back too.
     */
    link(taskId: string, input: LinkTasksInput, actor?: Actor): LinkTasksResult {
      touch(actor);
      const kind: TaskRelationKind = input.kind;
      const result = ctx.mutate(() => {
        const { task, others } = lookup(taskId, input.targets, true);
        const toAdd: TaskRow[] = [];
        for (const other of others) {
          const existing = pairRow(task.id, other.id);
          if (existing) {
            const side = sideFrom(existing, task.id);
            if (side === kind) continue;
            throw new ConflictError(
              `#${task.id} and #${other.id} are already related (${describeSide(task.id, side, other.id)}); unlink_tasks first`,
            );
          }
          toAdd.push(other);
        }
        if (kind === 'duplicates' && toAdd.length > 0) {
          const target = toAdd[0]!;
          const original = originalOf(task.id);
          if (original !== undefined && original !== target.id) {
            throw new ConflictError(`Task #${task.id} is already a duplicate of #${original}`);
          }
          const cycle = duplicateCycle(task.id, target.id);
          if (cycle) throw new ConflictError(`Duplicate cycle: ${cycle.map((id) => `#${id}`).join(' -> ')}`);
        }
        if (toAdd.length > 0) {
          const limited = [
            { id: task.id, n: liveCount(task.id) + toAdd.length },
            ...toAdd.map((o) => ({ id: o.id, n: liveCount(o.id) + 1 })),
          ].find((e) => e.n > MAX_RELATIONS_PER_TASK);
          if (limited)
            throw new ConflictError(`Task #${limited.id} can have at most ${MAX_RELATIONS_PER_TASK} relations`);
          const ts = now();
          for (const other of toAdd) {
            db.insert(taskRelations).values({ taskId: task.id, relatedTaskId: other.id, kind, createdAt: ts }).run();
          }
          recordChange(
            task,
            toAdd.map((other) => ({ other, side: kind })),
            'added',
            actor,
          );
        }
        let closed = false;
        if (input.close === true && kind === 'duplicates' && task.status !== 'done') {
          deps.tasks.update(task.id, { status: 'done' }, actor);
          closed = true;
        }
        return { added: toAdd.length, closed };
      });
      return { taskId, relations: relationRefs(db, taskId), added: result.added, removed: 0, closed: result.closed };
    },

    /**
     * Removes the relation (any kind, either direction) between the task and each target. Unknown / deleted ids ->
     * NotFoundError; targets without a relation (the task itself, another project's task) are skipped; nothing changed
     * -> nothing written. Records the same activity rows and events as `link`, with `removed` set.
     */
    unlink(taskId: string, input: UnlinkTasksInput, actor?: Actor): LinkTasksResult {
      touch(actor);
      const removed = ctx.mutate(() => {
        const { task, others } = lookup(taskId, input.targets, false);
        const changes: { other: TaskRow; side: TaskRelationSide }[] = [];
        for (const other of others) {
          const existing = pairRow(task.id, other.id);
          if (!existing) continue;
          db.delete(taskRelations)
            .where(
              and(eq(taskRelations.taskId, existing.taskId), eq(taskRelations.relatedTaskId, existing.relatedTaskId)),
            )
            .run();
          changes.push({ other, side: sideFrom(existing, task.id) });
        }
        if (changes.length > 0) recordChange(task, changes, 'removed', actor);
        return changes.length;
      });
      return { taskId, relations: relationRefs(db, taskId), added: 0, removed, closed: false };
    },

    /** Relations between live tasks of the project (the Graph tab); NotFoundError for an unknown project. */
    forProject(projectId: string): TaskRelationEdge[] {
      deps.projects.mustGet(projectId);
      return projectRelations(db, projectId);
    },
  };
}

export type RelationsService = ReturnType<typeof createRelationsService>;
