import {
  type Agent,
  formatTaskKey,
  type RegisterWorkerInput,
  type RegisterWorkerResult,
  type StartWorkerRunInput,
  type UpdateWorkerRunInput,
  WORKER_COUNTED_OUTCOMES,
  WORKER_RECENT_RUNS,
  type Worker,
  type WorkerRun,
  type WorkersQuery,
} from '@awm/shared';
import { and, asc, count, desc, eq, gt, inArray, isNotNull, isNull, type SQL } from 'drizzle-orm';
import { activity, agents, labels, projects, tasks, workerRuns, workers } from '../db/schema.js';
import { ConflictError, NotFoundError } from '../errors.js';
import { newId, now } from '../util.js';
import type { ActivityService } from './activity.js';
import type { AgentsService } from './agents.js';
import type { ServiceContext } from './context.js';
import type { LabelsService } from './labels.js';
import type { ProjectsService } from './projects.js';
import { credentialFields } from './protocol.js';
import { emitTaskChanged } from './task-events.js';

export type WorkersService = ReturnType<typeof createWorkersService>;

/** A `lastOutputAt`-only run update emits `worker.changed` at most once per this many ms per run (no activity row). */
export const WORKER_OUTPUT_EVENT_THROTTLE_MS = 60_000;

/** Error stored on a run the stale sweep abandons (the lease, CONTRACT "Workers"). */
export const ABANDONED_ERROR = 'The worker agent went stale (lease expired)';

/** `host` as an agent-name segment: lower case, runs of other characters become `-`. */
export function hostSlug(host: string): string {
  const slug = host
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9.]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return slug || 'host';
}

/** The slot agent's name: `worker-<host>-<slot>`. */
export const workerAgentName = (host: string, slot: number): string => `worker-${hostSlug(host)}-${slot}`;

/**
 * `awm worker` slots and their runs (CONTRACT "Workers"). A worker is a normal agent (`worker-<host>-<slot>`, role
 * implementer) plus a `workers` row; each attempt on a task is a `worker_runs` row. Every write runs in `ctx.mutate`,
 * records `worker.*` activity and emits `worker.changed` (plus `task.changed` for run changes) after commit. The
 * agents' stale sweep abandons a stale agent's open runs through `abandonRunsOf` (registered as an `onStale` hook).
 */
export function createWorkersService(
  ctx: ServiceContext,
  deps: { activity: ActivityService; agents: AgentsService; projects: ProjectsService; labels: LabelsService },
) {
  const { db } = ctx;
  /** Last `worker.changed` per run (ms), for the lastOutputAt throttle. */
  const lastRunEmitAt = new Map<string, number>();

  const getWorker = (agentId: string) => db.select().from(workers).where(eq(workers.agentId, agentId)).get() ?? null;

  const mustGetWorker = (agentId: string) => {
    const w = getWorker(agentId);
    if (!w) throw new NotFoundError('Worker', agentId);
    return w;
  };

  const getRun = (id: string): WorkerRun | null =>
    db.select().from(workerRuns).where(eq(workerRuns.id, id)).get() ?? null;

  const openRunOf = (agentId: string): WorkerRun | null =>
    db
      .select()
      .from(workerRuns)
      .where(and(eq(workerRuns.agentId, agentId), isNull(workerRuns.outcome)))
      .get() ?? null;

  const liveTaskRow = (taskId: string) =>
    db
      .select({ id: tasks.id, projectId: tasks.projectId, assignedAgentId: tasks.assignedAgentId })
      .from(tasks)
      .where(and(eq(tasks.id, taskId), isNull(tasks.deletedAt)))
      .get() ?? null;

  /**
   * The attempt number of a new run on `taskId`: 1 + the task's runs with a counted outcome (WORKER_COUNTED_OUTCOMES)
   * started after the later of the last escalated run's start and the task's last `task.returned` activity.
   */
  const nextAttempt = (taskId: string): number => {
    const escalatedAt =
      db
        .select({ at: workerRuns.startedAt })
        .from(workerRuns)
        .where(and(eq(workerRuns.taskId, taskId), eq(workerRuns.escalated, true)))
        .orderBy(desc(workerRuns.startedAt))
        .limit(1)
        .get()?.at ?? null;
    const returnedAt =
      db
        .select({ at: activity.createdAt })
        .from(activity)
        .where(and(eq(activity.taskId, taskId), eq(activity.type, 'task.returned')))
        .orderBy(desc(activity.createdAt))
        .limit(1)
        .get()?.at ?? null;
    const cutoff =
      [escalatedAt, returnedAt]
        .filter((x): x is string => x !== null)
        .sort()
        .at(-1) ?? null;
    const { n } = db
      .select({ n: count() })
      .from(workerRuns)
      .where(
        and(
          eq(workerRuns.taskId, taskId),
          inArray(workerRuns.outcome, [...WORKER_COUNTED_OUTCOMES]),
          cutoff ? gt(workerRuns.startedAt, cutoff) : undefined,
        ),
      )
      .get()!;
    return n + 1;
  };

  const emitRun = (run: Pick<WorkerRun, 'id' | 'projectId' | 'taskId'>, withTask = true) => {
    lastRunEmitAt.set(run.id, Date.now());
    ctx.emit({ type: 'worker.changed', projectId: run.projectId, taskId: run.taskId });
    if (withTask) emitTaskChanged(ctx, run.projectId, run.taskId);
  };

  const recordFinished = (run: WorkerRun) =>
    deps.activity.record({
      projectId: run.projectId,
      taskId: run.taskId,
      agentId: run.agentId,
      type: 'worker.run_finished',
      payload: {
        runId: run.id,
        outcome: run.outcome,
        attempt: run.attempt,
        error: run.error,
        exitCode: run.exitCode,
        prUrl: run.prUrl,
        escalated: run.escalated,
      },
    });

  /** Finishes the agent's open runs as `abandoned` (inside the caller's transaction when there is one). */
  const abandonRunsOf = (agentId: string, at: string = now()): string[] =>
    ctx.mutate(() => {
      const open = db
        .select()
        .from(workerRuns)
        .where(and(eq(workerRuns.agentId, agentId), isNull(workerRuns.outcome)))
        .all();
      for (const cur of open) {
        const run = db
          .update(workerRuns)
          .set({ outcome: 'abandoned', finishedAt: at, error: cur.error ?? ABANDONED_ERROR })
          .where(eq(workerRuns.id, cur.id))
          .returning()
          .get();
        recordFinished(run);
        emitRun(run);
        lastRunEmitAt.delete(run.id);
      }
      return open.map((r) => r.id);
    });

  // The lease: a worker agent that goes stale loses its open runs in the same sweep transaction.
  deps.agents.onStale((agent, staleAt) => {
    abandonRunsOf(agent.id, staleAt);
  });

  return {
    /**
     * Registers (or re-registers) the slot agent `worker-<host>-<slot>` (role implementer) through `agents.register`
     * (a pending pause / stop survives), then upserts its `workers` row (`stoppedAt` cleared, `startedAt` now) and
     * records `worker.started`. `project` is a project id or name (a new name creates the project, like
     * register_agent). NotFoundError for an unknown `label` name (nothing is written then).
     */
    register(input: RegisterWorkerInput): RegisterWorkerResult {
      return ctx.mutate(() => {
        const byId = deps.projects.get(input.project);
        // A slot whose process reported its exit (`stoppedAt`) has no secret in memory any more: it gets a new one.
        const canRotate = (agent: Agent) => getWorker(agent.id)?.stoppedAt != null;
        const reg = deps.agents.register(
          {
            name: workerAgentName(input.host, input.slot),
            project: byId?.name ?? input.project,
            role: 'implementer',
            ...(input.rootPath !== undefined ? { rootPath: input.rootPath } : {}),
            ...(input.repoUrl !== undefined ? { repoUrl: input.repoUrl } : {}),
            ...(input.protocolVersion !== undefined ? { protocolVersion: input.protocolVersion } : {}),
          },
          { canRotate },
        );
        const { agent, project } = reg;
        const label = input.label !== undefined ? deps.labels.mustGetByName(project.id, input.label) : null;
        const row = {
          projectId: project.id,
          host: input.host,
          slot: input.slot,
          pid: input.pid ?? null,
          version: input.version,
          labelId: label?.id ?? null,
          config: input.config ?? {},
          startedAt: now(),
          stoppedAt: null,
        };
        db.insert(workers)
          .values({ agentId: agent.id, ...row })
          .onConflictDoUpdate({ target: workers.agentId, set: row })
          .run();
        deps.activity.record({
          projectId: project.id,
          agentId: agent.id,
          type: 'worker.started',
          payload: {
            agentId: agent.id,
            host: input.host,
            slot: input.slot,
            version: input.version,
            label: label?.name ?? null,
          },
        });
        ctx.emit({ type: 'worker.changed', projectId: project.id });
        ctx.emit({ type: 'agent.changed', projectId: project.id });
        return {
          agentId: agent.id,
          agentName: agent.name,
          projectId: project.id,
          reviewRequired: project.reviewRequired,
          labelId: label?.id ?? null,
          ...credentialFields(reg),
        };
      });
    },

    /**
     * The worker process exits: sets `stoppedAt` and records `worker.stopped {agentId, reason}`. Already stopped:
     * no-op. Open runs are left alone (the worker finishes them first; otherwise the stale sweep abandons them).
     * NotFoundError for an agent without a `workers` row.
     */
    stopped(agentId: string, reason: string): void {
      ctx.mutate(() => {
        const w = mustGetWorker(agentId);
        if (w.stoppedAt !== null) return;
        db.update(workers).set({ stoppedAt: now() }).where(eq(workers.agentId, agentId)).run();
        deps.activity.record({
          projectId: w.projectId,
          agentId,
          type: 'worker.stopped',
          payload: { agentId, reason },
        });
        ctx.emit({ type: 'worker.changed', projectId: w.projectId });
      });
    },

    /**
     * Workers ordered by host and slot, each with its agent, marker label name and open run (with the task title).
     * Stopped workers only with `includeStopped`. The caller filters by project visibility.
     */
    list(query: WorkersQuery = {}): Worker[] {
      const rows = db
        .select({ w: workers, agent: agents, labelName: labels.name })
        .from(workers)
        .innerJoin(agents, eq(agents.id, workers.agentId))
        .leftJoin(labels, eq(labels.id, workers.labelId))
        .where(
          and(
            query.projectId ? eq(workers.projectId, query.projectId) : undefined,
            query.includeStopped ? undefined : isNull(workers.stoppedAt),
          ),
        )
        .orderBy(asc(workers.host), asc(workers.slot), asc(workers.agentId))
        .all();
      const ids = rows.map((r) => r.w.agentId);
      const runRows = (where: SQL | undefined) =>
        db
          .select({ run: workerRuns, taskTitle: tasks.title, taskNumber: tasks.number, projectKey: projects.key })
          .from(workerRuns)
          .innerJoin(tasks, eq(tasks.id, workerRuns.taskId))
          .innerJoin(projects, eq(projects.id, tasks.projectId))
          .where(where);
      const withTask = (r: ReturnType<ReturnType<typeof runRows>['all']>[number]) => ({
        ...r.run,
        taskTitle: r.taskTitle,
        taskKey: r.projectKey && r.taskNumber !== null ? formatTaskKey(r.projectKey, r.taskNumber) : null,
      });
      const open = ids.length ? runRows(and(inArray(workerRuns.agentId, ids), isNull(workerRuns.outcome))).all() : [];
      const byAgent = new Map(open.map((r) => [r.run.agentId, withTask(r)]));
      // Finished runs, newest first, at most WORKER_RECENT_RUNS per slot agent: one bounded query per slot (a few per
      // host), so the history table can grow without the list reading all of it.
      const recentByAgent = new Map(
        ids.map((agentId) => [
          agentId,
          runRows(and(eq(workerRuns.agentId, agentId), isNotNull(workerRuns.outcome)))
            .orderBy(desc(workerRuns.finishedAt), desc(workerRuns.startedAt))
            .limit(WORKER_RECENT_RUNS)
            .all()
            .map(withTask),
        ]),
      );
      return rows.map(({ w, agent, labelName }) => ({
        agent,
        projectId: w.projectId,
        host: w.host,
        slot: w.slot,
        pid: w.pid,
        version: w.version,
        labelId: w.labelId,
        labelName: labelName ?? null,
        config: w.config,
        startedAt: w.startedAt,
        stoppedAt: w.stoppedAt,
        currentRun: byAgent.get(w.agentId) ?? null,
        recentRuns: recentByAgent.get(w.agentId) ?? [],
      }));
    },

    /**
     * Opens a run (phase `claim`) of the worker `agentId` on a task it holds; `attempt` follows the attempt rule
     * (`nextAttempt`). Records `worker.phase {runId, phase: 'claim', from: null, attempt}`. NotFoundError for an
     * unknown worker or task; ConflictError when the agent already has an open run or the task is not assigned to it.
     */
    startRun(agentId: string, input: StartWorkerRunInput): WorkerRun {
      const run = ctx.mutate(() => {
        mustGetWorker(agentId);
        const task = liveTaskRow(input.taskId);
        if (!task) throw new NotFoundError('Task', input.taskId);
        const open = openRunOf(agentId);
        if (open) throw new ConflictError(`Worker ${agentId} already has an open run: ${open.id}`);
        if (task.assignedAgentId !== agentId) {
          throw new ConflictError(`Task ${input.taskId} is not assigned to worker ${agentId}; claim it first`);
        }
        const ts = now();
        const run = db
          .insert(workerRuns)
          .values({
            id: newId(),
            agentId,
            projectId: task.projectId,
            taskId: task.id,
            attempt: nextAttempt(task.id),
            phase: 'claim',
            phaseAt: ts,
            branch: input.branch ?? null,
            worktree: input.worktree ?? null,
            startedAt: ts,
          })
          .returning()
          .get();
        deps.activity.record({
          projectId: run.projectId,
          taskId: run.taskId,
          agentId,
          type: 'worker.phase',
          payload: { runId: run.id, phase: run.phase, from: null, attempt: run.attempt },
        });
        emitRun(run);
        return run;
      });
      deps.agents.touch(agentId);
      return run;
    },

    /**
     * Updates an open run; only its own agent may (`actorAgentId`). A phase change sets `phaseAt` and records
     * `worker.phase`; an `outcome` finishes the run (`finishedAt`) and records `worker.run_finished`. A
     * `lastOutputAt`-only patch writes no activity and emits `worker.changed` at most once per
     * WORKER_OUTPUT_EVENT_THROTTLE_MS per run. NotFoundError for an unknown run; ConflictError for a finished run or
     * another actor.
     */
    updateRun(id: string, patch: UpdateWorkerRunInput, actorAgentId: string | undefined): WorkerRun {
      const run = ctx.mutate(() => {
        const cur = getRun(id);
        if (!cur) throw new NotFoundError('Worker run', id);
        if (!actorAgentId || actorAgentId !== cur.agentId) {
          throw new ConflictError(`Only the run's worker agent may update worker run ${id} (send x-awm-agent-id)`);
        }
        if (cur.outcome !== null) throw new ConflictError(`Worker run ${id} is finished (${cur.outcome})`);
        if (patch.exitCode !== undefined && patch.outcome === undefined) {
          throw new ConflictError(`exitCode may only be sent together with an outcome (worker run ${id})`);
        }
        const ts = now();
        const set: Partial<typeof workerRuns.$inferInsert> = {};
        for (const key of ['lastOutputAt', 'sessionId', 'branch', 'worktree', 'prUrl', 'error', 'escalated'] as const) {
          if (patch[key] !== undefined) Object.assign(set, { [key]: patch[key] });
        }
        const phaseChanged = patch.phase !== undefined && patch.phase !== cur.phase;
        if (phaseChanged) Object.assign(set, { phase: patch.phase, phaseAt: ts });
        if (patch.outcome !== undefined) {
          Object.assign(set, { outcome: patch.outcome, finishedAt: ts, exitCode: patch.exitCode ?? null });
        }
        const run = db.update(workerRuns).set(set).where(eq(workerRuns.id, id)).returning().get();
        if (phaseChanged) {
          deps.activity.record({
            projectId: run.projectId,
            taskId: run.taskId,
            agentId: run.agentId,
            type: 'worker.phase',
            payload: { runId: run.id, phase: run.phase, from: cur.phase, attempt: run.attempt },
          });
        }
        if (run.outcome !== null) recordFinished(run);
        const outputOnly = Object.entries(patch).every(([k, v]) => k === 'lastOutputAt' || v === undefined);
        if (!outputOnly) emitRun(run);
        else if (Date.now() - (lastRunEmitAt.get(run.id) ?? -Infinity) >= WORKER_OUTPUT_EVENT_THROTTLE_MS) {
          emitRun(run, false);
        }
        // A finished run is immutable: its throttle entry is no longer needed.
        if (run.outcome !== null) lastRunEmitAt.delete(run.id);
        return run;
      });
      deps.agents.touch(run.agentId);
      return run;
    },

    /** The task's runs, newest first. NotFoundError for an unknown (or deleted) task. */
    runsOf(taskId: string): WorkerRun[] {
      if (!liveTaskRow(taskId)) throw new NotFoundError('Task', taskId);
      return db
        .select()
        .from(workerRuns)
        .where(eq(workerRuns.taskId, taskId))
        .orderBy(desc(workerRuns.startedAt), desc(workerRuns.attempt))
        .all();
    },

    /** Finishes the agent's open runs as `abandoned` (the lease); returns their ids. Used by the stale sweep. */
    abandonRunsOf,

    getRun,
  };
}
