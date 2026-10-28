import {
  AGENT_ANSWERS_LIMIT,
  type AnswerQuestionInput,
  type AskHumanInput,
  MAX_OPEN_QUESTIONS_PER_TASK,
  type Question,
  type QuestionStatus,
  type QuestionWithProject,
  type Task,
} from '@awm/shared';
import { and, count, eq, gt, inArray, sql } from 'drizzle-orm';
import { projects, questions, subtasks, tasks } from '../db/schema.js';
import { ConflictError, DELETED_SUBTASK_HINT, DELETED_TASK_HINT, NotFoundError } from '../errors.js';
import { newId, now } from '../util.js';
import type { VisibleProjects } from './access.js';
import type { ActivityService } from './activity.js';
import type { AgentsService } from './agents.js';
import type { Actor, ServiceContext } from './context.js';
import type { ProjectsService } from './projects.js';
import { currentUser } from './request-user.js';
import { emitTaskChanged } from './task-events.js';
import { queryQuestions, questionsOf, taskKeySql } from './task-queries.js';
import type { UsersService } from './users.js';

/** Max rows returned by `listForProject`. */
export const PROJECT_QUESTIONS_LIMIT = 100;

/** Why a question was cancelled: withdrawn by an agent/the human, or closed because its task became done. */
export type CancelReason = 'cancelled' | 'task_done';

/**
 * How often `waitForAnswer` re-reads the row besides the bus wake-up: catches answers written by another process on the
 * same DB file (the other instance during a blue/green deploy, an `awm` CLI), which never reach this process's bus.
 */
export const WAIT_FOR_ANSWER_POLL_MS = 2_000;

export interface WaitResult {
  question: Question;
  /** True when the wait ended (timeout or abort) while the question was still open. */
  timedOut: boolean;
}

export type QuestionsService = ReturnType<typeof createQuestionsService>;

/**
 * Human-in-the-loop questions (CONTRACT "Questions"). Asking never changes the task's status; a task with
 * `openQuestions > 0` needs human input. Writes record `question.*` activity and emit `question.changed`
 * (with `questionId`) plus `task.changed` (the task's openQuestions count changed).
 */
export function createQuestionsService(
  ctx: ServiceContext,
  deps: { activity: ActivityService; agents: AgentsService; projects: ProjectsService; users: UsersService },
) {
  const { db } = ctx;

  const touch = (actor: Actor) => {
    if (actor?.agentId) deps.agents.touch(actor.agentId);
  };

  const get = (id: string): Question | null => queryQuestions(db, eq(questions.id, id))[0] ?? null;

  const mustGet = (id: string): Question => {
    const q = get(id);
    if (!q) throw new NotFoundError('Question', id);
    return q;
  };

  /**
   * Questions of a deleted task keep their rows (status unchanged) but are hidden: answering, cancelling and waiting
   * fail with the task's NotFoundError until the task is restored (CONTRACT "Soft delete").
   */
  const assertTaskLive = (q: Pick<Question, 'taskId'>) => {
    const t = db.select({ deletedAt: tasks.deletedAt }).from(tasks).where(eq(tasks.id, q.taskId)).get();
    if (t?.deletedAt) throw new NotFoundError('Task', q.taskId, DELETED_TASK_HINT);
  };

  const emitChanged = (q: Pick<Question, 'id' | 'projectId' | 'taskId'>) => {
    ctx.emit({ type: 'question.changed', projectId: q.projectId, taskId: q.taskId, questionId: q.id });
    emitTaskChanged(ctx, q.projectId, q.taskId);
  };

  /**
   * Moves an open question to `answered` / `cancelled` (must run inside `ctx.mutate`).
   * ConflictError when it is not open.
   */
  const resolve = (
    cur: Question,
    patch: {
      status: QuestionStatus;
      answer?: string;
      answeredByAgentId?: string | null;
      answeredByUserId?: string | null;
      cancelReason?: string | null;
    },
    actor: Actor,
    activity: { type: 'question.answered' | 'question.cancelled'; payload: Record<string, unknown> },
  ) => {
    if (cur.status !== 'open') throw new ConflictError(`Question already ${cur.status}`);
    const ts = now();
    db.update(questions)
      .set({ ...patch, answeredAt: ts, updatedAt: ts })
      .where(eq(questions.id, cur.id))
      .run();
    db.update(tasks).set({ updatedAt: ts }).where(eq(tasks.id, cur.taskId)).run();
    deps.activity.record({
      projectId: cur.projectId,
      taskId: cur.taskId,
      subtaskId: cur.subtaskId,
      agentId: actor?.agentId,
      ...activity,
    });
    emitChanged(cur);
  };

  const cancelInTx = (cur: Question, actor: Actor, reason: CancelReason, text?: string) =>
    resolve(cur, { status: 'cancelled', ...(text ? { cancelReason: text } : {}) }, actor, {
      type: 'question.cancelled',
      payload: { questionId: cur.id, reason, ...(text ? { cancelReason: text } : {}) },
    });

  return {
    get,
    mustGet,

    /**
     * Asks the human a question about a task. Task must exist and not be done; `subtaskId` must belong to
     * it; at most MAX_OPEN_QUESTIONS_PER_TASK open questions per task; `toUser` must name an active user
     * (NotFoundError listing the names). The task status is not changed.
     */
    ask(taskId: string, input: AskHumanInput, actor?: Actor): Question {
      const id = ctx.mutate(() => {
        const task = db.select().from(tasks).where(eq(tasks.id, taskId)).get();
        if (!task) throw new NotFoundError('Task', taskId);
        if (task.deletedAt) throw new NotFoundError('Task', taskId, DELETED_TASK_HINT);
        if (input.subtaskId) {
          const sub = db.select().from(subtasks).where(eq(subtasks.id, input.subtaskId)).get();
          if (!sub || sub.taskId !== taskId) throw new NotFoundError('Subtask', input.subtaskId);
          if (sub.deletedAt) throw new NotFoundError('Subtask', input.subtaskId, DELETED_SUBTASK_HINT);
        }
        if (task.status === 'done') throw new ConflictError('Task is done');
        const open =
          db
            .select({ n: count() })
            .from(questions)
            .where(and(eq(questions.taskId, taskId), eq(questions.status, 'open')))
            .get()?.n ?? 0;
        if (open >= MAX_OPEN_QUESTIONS_PER_TASK) {
          throw new ConflictError(
            `Task already has ${MAX_OPEN_QUESTIONS_PER_TASK} open questions; wait for answers or cancel one`,
          );
        }
        const toUser = input.toUser === undefined ? null : deps.users.resolveActive(input.toUser);
        const askedBy = actor?.agentId && deps.agents.get(actor.agentId) ? actor.agentId : null;
        const ts = now();
        const row = db
          .insert(questions)
          .values({
            id: newId(),
            projectId: task.projectId,
            taskId,
            subtaskId: input.subtaskId ?? null,
            askedByAgentId: askedBy,
            question: input.question,
            options: input.options ?? null,
            kind: input.kind ?? null,
            status: 'open',
            answer: null,
            answeredByAgentId: null,
            toUserId: toUser?.id ?? null,
            answeredByUserId: null,
            answeredAt: null,
            createdAt: ts,
            updatedAt: ts,
          })
          .returning()
          .get();
        db.update(tasks).set({ updatedAt: ts }).where(eq(tasks.id, taskId)).run();
        deps.activity.record({
          projectId: task.projectId,
          taskId,
          subtaskId: row.subtaskId,
          agentId: askedBy,
          type: 'question.asked',
          payload: {
            questionId: row.id,
            question: row.question,
            options: row.options,
            ...(row.kind ? { kind: row.kind } : {}),
            ...(toUser ? { toUserId: toUser.id, toUserName: toUser.name } : {}),
          },
        });
        emitChanged(row);
        return row.id;
      });
      touch(actor);
      return mustGet(id);
    },

    /**
     * Answers an open question (`answeredByAgentId` = the agent actor, null for the UI; `answeredByUserId` = the
     * request's named user when no agent answers). 409 when not open.
     */
    answer(id: string, input: AnswerQuestionInput, actor?: Actor): Question {
      ctx.mutate(() => {
        const cur = mustGet(id);
        assertTaskLive(cur);
        const answeredByUserId = actor?.agentId ? null : (currentUser()?.id ?? null);
        resolve(
          cur,
          { status: 'answered', answer: input.answer, answeredByAgentId: actor?.agentId ?? null, answeredByUserId },
          actor,
          {
            type: 'question.answered',
            payload: { questionId: id, answer: input.answer },
          },
        );
      });
      touch(actor);
      return mustGet(id);
    },

    /** Withdraws an open question, optionally with a reason text (who decided, where). 409 when not open. */
    cancel(id: string, actor?: Actor, reason: CancelReason = 'cancelled', text?: string): Question {
      ctx.mutate(() => {
        const cur = mustGet(id);
        assertTaskLive(cur);
        cancelInTx(cur, actor, reason, text);
      });
      touch(actor);
      return mustGet(id);
    },

    /**
     * Cancels every open question of the task with `reason` (used when the task becomes done).
     * Must run inside the caller's `ctx.mutate`.
     */
    cancelOpenForTask(task: Pick<Task, 'id'>, actor: Actor, reason: CancelReason): void {
      for (const q of questionsOf(db, task.id, 'open')) cancelInTx(q, actor, reason);
    },

    /**
     * Queues `question.changed` for every open question of the task (wakes waiters when the task is moved to the
     * trash or restored; the rows stay). Must run inside the caller's `ctx.mutate`.
     */
    emitOpenForTask(task: Pick<Task, 'id' | 'projectId'>): void {
      for (const q of questionsOf(db, task.id, 'open')) {
        ctx.emit({ type: 'question.changed', projectId: task.projectId, taskId: task.id, questionId: q.id });
      }
    },

    /** Newest first. */
    listForTask(taskId: string): Question[] {
      return questionsOf(db, taskId);
    },

    /**
     * Newest first, at most PROJECT_QUESTIONS_LIMIT; questions of deleted tasks are left out. Throws NotFoundError
     * for an unknown project.
     */
    listForProject(projectId: string, status?: QuestionStatus): Question[] {
      deps.projects.mustGet(projectId);
      return queryQuestions(
        db,
        and(
          eq(questions.projectId, projectId),
          status ? eq(questions.status, status) : undefined,
          sql`exists (select 1 from ${tasks} where ${tasks.id} = ${questions.taskId} and ${tasks.deletedAt} is null)`,
        ),
        PROJECT_QUESTIONS_LIMIT,
      );
    },

    /**
     * The questions `agentId` asked that were answered after `since` (ISO, exclusive; omitted = all), oldest answer
     * first, at most AGENT_ANSWERS_LIMIT; questions of deleted tasks are left out. Read-only: the plugin hooks
     * dedupe on their side (CONTRACT "Questions", answer delivery).
     */
    listAnsweredBy(agentId: string, since?: string): Question[] {
      return queryQuestions(
        db,
        and(
          eq(questions.askedByAgentId, agentId),
          eq(questions.status, 'answered'),
          since ? gt(questions.answeredAt, since) : undefined,
          sql`exists (select 1 from ${tasks} where ${tasks.id} = ${questions.taskId} and ${tasks.deletedAt} is null)`,
        ),
      )
        .sort((a, b) =>
          (a.answeredAt ?? '') < (b.answeredAt ?? '') ? -1 : (a.answeredAt ?? '') > (b.answeredAt ?? '') ? 1 : 0,
        )
        .slice(0, AGENT_ANSWERS_LIMIT);
    },

    /**
     * The questions of every project in `visible` (default all) with `projectName`, `taskKey` and `taskTitle`: one SQL
     * query for the rows plus one for the project names and one for the task refs: `createdAt` desc, then id (the Inbox order), at most `limit`; questions of deleted tasks are left out.
     */
    listAcross(status: 'open' | 'answered', limit: number, visible: VisibleProjects = '*'): QuestionWithProject[] {
      if (visible !== '*' && visible.size === 0) return [];
      const rows = queryQuestions(
        db,
        and(
          eq(questions.status, status),
          visible === '*' ? undefined : inArray(questions.projectId, [...visible]),
          sql`exists (select 1 from ${tasks} where ${tasks.id} = ${questions.taskId} and ${tasks.deletedAt} is null)`,
        ),
        limit,
      );
      const ids = [...new Set(rows.map((q) => q.projectId))];
      const names = new Map(
        ids.length
          ? db
              .select({ id: projects.id, name: projects.name })
              .from(projects)
              .where(inArray(projects.id, ids))
              .all()
              .map((p) => [p.id, p.name] as const)
          : [],
      );
      // The Inbox's task id -> key / title index, so it needs no task list of its own.
      const taskIds = [...new Set(rows.map((q) => q.taskId))];
      const refs = new Map(
        taskIds.length
          ? db
              .select({ id: tasks.id, key: taskKeySql, title: tasks.title })
              .from(tasks)
              .where(inArray(tasks.id, taskIds))
              .all()
              .map((t) => [t.id, t] as const)
          : [],
      );
      return rows
        .map((q) => ({
          ...q,
          projectName: names.get(q.projectId) ?? '',
          taskKey: refs.get(q.taskId)?.key ?? null,
          taskTitle: refs.get(q.taskId)?.title ?? '',
        }))
        .sort((a, b) => (a.createdAt < b.createdAt ? 1 : a.createdAt > b.createdAt ? -1 : a.id.localeCompare(b.id)));
    },

    /**
     * Waits until the question is no longer open, `timeoutMs` passes or `signal` aborts. Never holds a
     * transaction: the first read and the bus subscription happen in the same tick (no event can be
     * missed), then it sleeps until a committed `question.changed` for this question arrives and re-reads
     * the row. Resolves `{question, timedOut}`; rejects NotFoundError if the question (or its task) is gone or the
     * task is moved to the trash.
     */
    waitForAnswer(
      id: string,
      timeoutMs: number,
      signal?: AbortSignal,
      pollMs = WAIT_FOR_ANSWER_POLL_MS,
    ): Promise<WaitResult> {
      let first: Question;
      try {
        first = mustGet(id);
        assertTaskLive(first);
      } catch (err) {
        return Promise.reject(err);
      }
      if (first.status !== 'open' || timeoutMs <= 0 || signal?.aborted) {
        return Promise.resolve({ question: first, timedOut: first.status === 'open' });
      }
      return new Promise<WaitResult>((resolvePromise, reject) => {
        let settled = false;
        const finish = (outcome: { result: WaitResult } | { error: unknown }) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          clearInterval(poll);
          unsubscribe();
          signal?.removeEventListener('abort', onAbort);
          if ('error' in outcome) reject(outcome.error);
          else resolvePromise(outcome.result);
        };
        // Re-reads the row; `final` settles even when it is still open (timeout / abort).
        const check = (final: boolean) => {
          const q = get(id);
          if (!q) return finish({ error: new NotFoundError('Question', id) });
          try {
            assertTaskLive(q);
          } catch (err) {
            return finish({ error: err });
          }

          if (q.status !== 'open') return finish({ result: { question: q, timedOut: false } });
          if (final) finish({ result: { question: q, timedOut: true } });
        };
        const onAbort = () => check(true);
        const unsubscribe = ctx.subscribe((e) => {
          if (e.type === 'question.changed' && e.questionId === id) check(false);
        });
        const timer = setTimeout(() => check(true), timeoutMs);
        timer.unref?.();
        const poll = setInterval(() => check(false), pollMs);
        poll.unref?.();
        signal?.addEventListener('abort', onAbort, { once: true });
      });
    },
  };
}
