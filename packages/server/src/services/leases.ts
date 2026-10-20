import {
  type AcquireLeaseInput,
  AcquireLeaseInputSchema,
  type AcquireLeaseResult,
  type Agent,
  LEASE_TTL_DEFAULT_SECONDS,
  LEASE_WAITER_TTL_SECONDS,
  type LeaseAgentRef,
  type LeaseReleaseReason,
  type LeaseState,
  type ListLeasesResult,
  parseTaskKey,
  type ReleaseLeaseInput,
  type ReleaseLeaseResult,
  type RenewLeaseInput,
  type RenewLeaseResult,
} from '@awm/shared';
import { and, asc, eq, inArray, isNull, lte, sql } from 'drizzle-orm';
import { agents, projectLeases, projectLeaseWaiters, projects, tasks } from '../db/schema.js';
import { ConflictError, NotFoundError } from '../errors.js';
import { newId } from '../util.js';
import type { ActivityService } from './activity.js';
import type { AgentsService } from './agents.js';
import type { Actor, ServiceContext } from './context.js';
import { taskKeySql } from './task-queries.js';

export type LeasesService = ReturnType<typeof createLeasesService>;

/**
 * How often a long-polling `acquire` re-checks besides the bus wake-ups and the expiry timer: catches changes written
 * by another process on the same DB file (the other colour during a blue/green deploy), which never reach this bus.
 */
export const LEASE_WAIT_POLL_MS = 2_000;

/** A long-poll re-check that cannot acquire refreshes the waiter's `seen_at` at most this often (no write per poll). */
export const LEASE_SEEN_REFRESH_MS = 15_000;

export interface LeasesConfig {
  /** Clock in ms (default Date.now); every TTL / expiry / waiter-liveness decision uses it. */
  now?: () => number;
  /** Long-poll re-check interval (default LEASE_WAIT_POLL_MS). */
  pollMs?: number;
}

export interface AcquireOptions {
  /** Ends a long-poll early with the normal not-acquired result (client disconnect, server draining). */
  signal?: AbortSignal;
}

/** What `sweepExpired` removed. */
export interface LeaseSweepResult {
  /** `projectId/name` of every lease released as expired. */
  released: string[];
  /** Number of dead waiter rows dropped (TTL passed, agent stale / removed / gone). */
  droppedWaiters: number;
}

type LeaseRow = typeof projectLeases.$inferSelect;
type WaiterRow = typeof projectLeaseWaiters.$inferSelect;

type Normalized = {
  name: string;
  ttlSeconds?: number;
  wait: boolean;
  timeoutSec: number;
  taskId: string | null;
  note?: string;
};

const iso = (ms: number) => new Date(ms).toISOString();
const secondsBetween = (fromIso: string, toMs: number) => Math.max(0, Math.round((toMs - Date.parse(fromIso)) / 1000));

/**
 * Project leases (CONTRACT "Project leases"): named, TTL-bound mutexes per project (e.g. `merge-deploy`) with a FIFO
 * waiter queue. Every write runs in one IMMEDIATE transaction (`ctx.mutate`): the purge of expired / dead rows, the
 * check and the insert happen under SQLite's write lock, so two agents (on any host, through any server process on the
 * same DB file) get a lease strictly one after the other; the primary key (project_id, name) is the last guard. A free
 * lease goes to the queue head only. Changes of the holder or of the queue membership record `lease.*` activity and
 * emit `lease.changed {projectId, name}` after commit; a waiter's `seen_at` refresh is silent (no event), so
 * long-polling waiters never wake each other in a loop.
 */
export function createLeasesService(
  ctx: ServiceContext,
  deps: { activity: ActivityService; agents: AgentsService },
  config: LeasesConfig = {},
) {
  const { db } = ctx;
  const clock = () => config.now?.() ?? Date.now();
  const pollMs = config.pollMs ?? LEASE_WAIT_POLL_MS;

  const leaseRow = (projectId: string, name: string): LeaseRow | null =>
    db
      .select()
      .from(projectLeases)
      .where(and(eq(projectLeases.projectId, projectId), eq(projectLeases.name, name)))
      .get() ?? null;

  /** Waiter rows in FIFO order (enqueued_at, ties: insertion order). */
  const waiterRows = (projectId: string, name: string): WaiterRow[] =>
    db
      .select()
      .from(projectLeaseWaiters)
      .where(and(eq(projectLeaseWaiters.projectId, projectId), eq(projectLeaseWaiters.name, name)))
      .orderBy(asc(projectLeaseWaiters.enqueuedAt), sql`rowid`)
      .all();

  const isExpired = (lease: Pick<LeaseRow, 'expiresAt'>, nowMs: number) => Date.parse(lease.expiresAt) <= nowMs;

  const agentsById = (ids: readonly string[]): Map<string, Agent> =>
    ids.length === 0
      ? new Map()
      : new Map(
          db
            .select()
            .from(agents)
            .where(inArray(agents.id, [...new Set(ids)]))
            .all()
            .map((a) => [a.id, a] as const),
        );

  /**
   * A waiter that must not stay in the queue: it has not called acquire for LEASE_WAITER_TTL_SECONDS, or its agent is
   * gone, removed or stale. `liveAgentId` (the caller) is live by definition.
   */
  const deadWaiter = (w: WaiterRow, byId: Map<string, Agent>, nowMs: number, liveAgentId?: string): boolean => {
    if (w.agentId === liveAgentId) return false;
    if (Date.parse(w.seenAt) <= nowMs - LEASE_WAITER_TTL_SECONDS * 1000) return true;
    const agent = byId.get(w.agentId);
    return !agent || agent.removedAt !== null || deps.agents.isStale(agent, nowMs);
  };

  const liveWaiters = (projectId: string, name: string, nowMs: number, liveAgentId?: string): WaiterRow[] => {
    const rows = waiterRows(projectId, name);
    const byId = agentsById(rows.map((w) => w.agentId));
    return rows.filter((w) => !deadWaiter(w, byId, nowMs, liveAgentId));
  };

  const emitChanged = (projectId: string, name: string) => ctx.emit({ type: 'lease.changed', projectId, name });

  /** Deletes `lease` and records `lease.released {name, reason, heldSeconds}` (attributed to the holder, or `actor`). */
  const releaseRow = (lease: LeaseRow, reason: LeaseReleaseReason, nowMs: number, actor?: Actor) => {
    db.delete(projectLeases)
      .where(and(eq(projectLeases.projectId, lease.projectId), eq(projectLeases.name, lease.name)))
      .run();
    deps.activity.record({
      projectId: lease.projectId,
      taskId: lease.taskId,
      agentId: reason === 'forced' ? (actor?.agentId ?? null) : lease.holderAgentId,
      type: 'lease.released',
      payload: { name: lease.name, reason, heldSeconds: secondsBetween(lease.acquiredAt, nowMs) },
      createdAt: iso(nowMs),
    });
    emitChanged(lease.projectId, lease.name);
  };

  const deleteWaiters = (ids: string[]) => {
    if (ids.length > 0) db.delete(projectLeaseWaiters).where(inArray(projectLeaseWaiters.id, ids)).run();
  };

  /**
   * Inside `ctx.mutate`: releases this name's lease when it expired (`reason: 'expired'`) and drops its dead waiters
   * (no activity; `lease.changed`). The caller (`liveAgentId`) is never dropped.
   */
  const purge = (projectId: string, name: string, nowMs: number, liveAgentId?: string) => {
    const lease = leaseRow(projectId, name);
    if (lease && isExpired(lease, nowMs)) releaseRow(lease, 'expired', nowMs);
    const rows = waiterRows(projectId, name);
    const byId = agentsById(rows.map((w) => w.agentId));
    const dead = rows.filter((w) => deadWaiter(w, byId, nowMs, liveAgentId)).map((w) => w.id);
    if (dead.length > 0) {
      deleteWaiters(dead);
      emitChanged(projectId, name);
    }
  };

  const agentRef = (a: Agent | undefined): LeaseAgentRef | null =>
    a ? { id: a.id, name: a.name, staleAt: a.staleAt } : null;

  const taskKeysOf = (ids: readonly (string | null)[]): Map<string, string | null> => {
    const wanted = [...new Set(ids.filter((id): id is string => !!id))];
    if (wanted.length === 0) return new Map();
    return new Map(
      db
        .select({ id: tasks.id, key: taskKeySql })
        .from(tasks)
        .where(inArray(tasks.id, wanted))
        .all()
        .map((r) => [r.id, r.key] as const),
    );
  };

  /** The lease as callers see it at `nowMs`: an expired holder shows as free, dead waiters are hidden (a read never deletes). */
  const stateOf = (projectId: string, name: string, nowMs: number, liveAgentId?: string): LeaseState => {
    const row = leaseRow(projectId, name);
    const lease = row && !isExpired(row, nowMs) ? row : null;
    const queue = liveWaiters(projectId, name, nowMs, liveAgentId);
    const byId = agentsById([...(lease ? [lease.holderAgentId] : []), ...queue.map((w) => w.agentId)]);
    const keys = taskKeysOf([lease?.taskId ?? null, ...queue.map((w) => w.taskId)]);
    return {
      projectId,
      name,
      holder: lease
        ? {
            agentId: lease.holderAgentId,
            agent: agentRef(byId.get(lease.holderAgentId)),
            taskId: lease.taskId,
            taskKey: lease.taskId ? (keys.get(lease.taskId) ?? null) : null,
            note: lease.note,
            ttlSeconds: lease.ttlSeconds,
            acquiredAt: lease.acquiredAt,
            renewedAt: lease.renewedAt,
            expiresAt: lease.expiresAt,
          }
        : null,
      queue: queue.map((w, i) => ({
        agentId: w.agentId,
        agent: agentRef(byId.get(w.agentId)),
        taskId: w.taskId,
        taskKey: w.taskId ? (keys.get(w.taskId) ?? null) : null,
        note: w.note,
        enqueuedAt: w.enqueuedAt,
        seenAt: w.seenAt,
        position: i + 1,
      })),
    };
  };

  const positionOf = (state: LeaseState, agentId: string): number | null =>
    state.queue.find((w) => w.agentId === agentId)?.position ?? null;

  /** The agent (NotFoundError when unknown); its project scopes every lease call. */
  const mustGetAgent = (agentId: string): Agent => deps.agents.mustGet(agentId);

  /**
   * A task id or key (`AWM-12`) of a live task in `projectId`, as its id; NotFoundError otherwise (another project's
   * task included).
   */
  const resolveTask = (projectId: string, ref: string | undefined): string | null => {
    if (ref === undefined) return null;
    const live = and(eq(tasks.projectId, projectId), isNull(tasks.deletedAt));
    const byId = db
      .select({ id: tasks.id })
      .from(tasks)
      .where(and(eq(tasks.id, ref), live))
      .get();
    if (byId) return byId.id;
    const key = parseTaskKey(ref);
    const byKey = key
      ? db
          .select({ id: tasks.id })
          .from(tasks)
          .innerJoin(projects, eq(projects.id, tasks.projectId))
          .where(and(sql`${projects.key} = ${key.projectKey} COLLATE NOCASE`, eq(tasks.number, key.number), live))
          .get()
      : undefined;
    if (!byKey) throw new NotFoundError('Task', ref);
    return byKey.id;
  };

  /**
   * One synchronous acquire attempt in one IMMEDIATE transaction (CONTRACT "Project leases"): purge, then renew (the
   * caller holds it), take it (free and the caller is the queue head or the queue is empty), or queue / stay queued
   * (`wait`) or report the existing position (no `wait`: a non-waiting caller never jumps the queue).
   */
  const attempt = (agent: Agent, input: Normalized): AcquireLeaseResult =>
    ctx.mutate(() => {
      const nowMs = clock();
      const ts = iso(nowMs);
      const { projectId } = agent;
      const { name } = input;
      purge(projectId, name, nowMs, agent.id);
      const lease = leaseRow(projectId, name);
      const queue = waiterRows(projectId, name);
      const mine = queue.find((w) => w.agentId === agent.id) ?? null;

      if (lease && lease.holderAgentId === agent.id) {
        const ttlSeconds = input.ttlSeconds ?? lease.ttlSeconds;
        db.update(projectLeases)
          .set({
            ttlSeconds,
            renewedAt: ts,
            expiresAt: iso(nowMs + ttlSeconds * 1000),
            ...(input.taskId !== null ? { taskId: input.taskId } : {}),
            ...(input.note !== undefined ? { note: input.note } : {}),
          })
          .where(and(eq(projectLeases.projectId, projectId), eq(projectLeases.name, name)))
          .run();
        if (mine) deleteWaiters([mine.id]);
        emitChanged(projectId, name);
        return { acquired: true, state: stateOf(projectId, name, nowMs, agent.id), position: null };
      }

      if (!lease && (queue.length === 0 || queue[0]!.agentId === agent.id)) {
        const ttlSeconds = input.ttlSeconds ?? mine?.ttlSeconds ?? LEASE_TTL_DEFAULT_SECONDS;
        const taskId = input.taskId ?? mine?.taskId ?? null;
        const expiresAt = iso(nowMs + ttlSeconds * 1000);
        // The primary key (project_id, name) is the last guard: a second holder fails the insert and rolls back.
        db.insert(projectLeases)
          .values({
            projectId,
            name,
            holderAgentId: agent.id,
            taskId,
            note: input.note ?? mine?.note ?? null,
            ttlSeconds,
            acquiredAt: ts,
            renewedAt: ts,
            expiresAt,
          })
          .run();
        if (mine) deleteWaiters([mine.id]);
        deps.activity.record({
          projectId,
          taskId,
          agentId: agent.id,
          type: 'lease.acquired',
          payload: { name, ttlSeconds, expiresAt, waitedSeconds: mine ? secondsBetween(mine.enqueuedAt, nowMs) : null },
          createdAt: ts,
        });
        emitChanged(projectId, name);
        return { acquired: true, state: stateOf(projectId, name, nowMs, agent.id), position: null };
      }

      if (mine) {
        // Still waiting (or asking without `wait` while queued): keep the place, refresh liveness and the request.
        db.update(projectLeaseWaiters)
          .set({
            seenAt: ts,
            ...(input.ttlSeconds !== undefined ? { ttlSeconds: input.ttlSeconds } : {}),
            ...(input.taskId !== null ? { taskId: input.taskId } : {}),
            ...(input.note !== undefined ? { note: input.note } : {}),
          })
          .where(eq(projectLeaseWaiters.id, mine.id))
          .run();
      } else if (input.wait) {
        db.insert(projectLeaseWaiters)
          .values({
            id: newId(),
            projectId,
            name,
            agentId: agent.id,
            taskId: input.taskId,
            note: input.note ?? null,
            ttlSeconds: input.ttlSeconds ?? LEASE_TTL_DEFAULT_SECONDS,
            enqueuedAt: ts,
            seenAt: ts,
          })
          .run();
        const state = stateOf(projectId, name, nowMs, agent.id);
        const position = positionOf(state, agent.id);
        deps.activity.record({
          projectId,
          taskId: input.taskId,
          agentId: agent.id,
          type: 'lease.queued',
          payload: { name, position },
          createdAt: ts,
        });
        emitChanged(projectId, name);
        return { acquired: false, state, position };
      }
      const state = stateOf(projectId, name, nowMs, agent.id);
      return { acquired: false, state, position: positionOf(state, agent.id) };
    });

  /**
   * Read-only pre-check of a long-poll re-attempt: true when a full attempt could hand the lease to the caller (free or
   * expired, and the caller is the head of the live queue). Otherwise the re-check only refreshes `seen_at` (throttled).
   */
  const couldAcquire = (agent: Agent, name: string, nowMs: number): boolean => {
    const lease = leaseRow(agent.projectId, name);
    if (lease && !isExpired(lease, nowMs)) return lease.holderAgentId === agent.id;
    const head = liveWaiters(agent.projectId, name, nowMs, agent.id)[0];
    return !head || head.agentId === agent.id;
  };

  /** Refreshes the caller's waiter `seen_at` when it is older than LEASE_SEEN_REFRESH_MS (silent: no event). */
  const refreshSeen = (agent: Agent, name: string, nowMs: number) => {
    const cutoff = iso(nowMs - LEASE_SEEN_REFRESH_MS);
    ctx.mutate(() =>
      db
        .update(projectLeaseWaiters)
        .set({ seenAt: iso(nowMs) })
        .where(
          and(
            eq(projectLeaseWaiters.projectId, agent.projectId),
            eq(projectLeaseWaiters.name, name),
            eq(projectLeaseWaiters.agentId, agent.id),
            lte(projectLeaseWaiters.seenAt, cutoff),
          ),
        )
        .run(),
    );
  };

  /**
   * Long-poll (`wait` + `timeoutSec > 0`): re-attempts on every committed `lease.changed` of this project + name, when
   * the current holder's lease expires (timer), every `pollMs` (other processes) and once more at the timeout or on
   * abort; resolves with the acquiring result or the last one. Never holds a transaction while waiting; the first
   * attempt and the bus subscription happen in the same tick, so no change can be missed.
   */
  const longPoll = (agent: Agent, input: Normalized, first: AcquireLeaseResult, signal?: AbortSignal) =>
    new Promise<AcquireLeaseResult>((resolvePromise, reject) => {
      let settled = false;
      let expiryTimer: ReturnType<typeof setTimeout> | undefined;

      const finish = (outcome: { result: AcquireLeaseResult } | { error: unknown }) => {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        clearTimeout(expiryTimer);
        clearInterval(poll);
        unsubscribe();
        signal?.removeEventListener('abort', onAbort);
        if ('error' in outcome) reject(outcome.error);
        else resolvePromise(outcome.result);
      };

      /** Re-arms the expiry timer at the current holder's expiresAt (none while the lease is free or ours). */
      const armExpiry = (state: LeaseState) => {
        clearTimeout(expiryTimer);
        expiryTimer = undefined;
        if (!state.holder || state.holder.agentId === agent.id) return;
        const delay = Math.max(0, Date.parse(state.holder.expiresAt) - clock()) + 5;
        expiryTimer = setTimeout(() => retry(false), delay);
        expiryTimer.unref?.();
      };

      // Synchronous from start to end (bus wake-ups are deferred), so it never re-enters itself. `final`: the timeout /
      // abort attempt, which settles even when the lease is still taken.
      const retry = (final: boolean) => {
        if (settled) return;
        try {
          const nowMs = clock();
          let result: AcquireLeaseResult;
          if (final || couldAcquire(agent, input.name, nowMs)) {
            result = attempt(agent, input);
          } else {
            refreshSeen(agent, input.name, nowMs);
            const state = stateOf(agent.projectId, input.name, nowMs, agent.id);
            result = { acquired: false, state, position: positionOf(state, agent.id) };
          }
          if (result.acquired || final) finish({ result });
          else armExpiry(result.state);
        } catch (err) {
          finish({ error: err });
        }
      };

      const onAbort = () => retry(true);
      // Deferred: the change that woke us was committed by another caller; its call returns before we write.
      const unsubscribe = ctx.subscribe((e) => {
        if (
          e.type === 'lease.changed' &&
          e.projectId === agent.projectId &&
          (e.name === undefined || e.name === input.name)
        ) {
          queueMicrotask(() => retry(false));
        }
      });
      const timeout = setTimeout(() => retry(true), input.timeoutSec * 1000);
      timeout.unref?.();
      const poll = setInterval(() => retry(false), pollMs);
      poll.unref?.();
      signal?.addEventListener('abort', onAbort, { once: true });
      armExpiry(first.state);
    });

  /** Releases every lease `agent` holds (`reason: 'stale'`) and drops its waiter rows; runs in the stale sweep's transaction. */
  const releaseAllOf = (agent: Agent, nowMs: number) => {
    const held = db.select().from(projectLeases).where(eq(projectLeases.holderAgentId, agent.id)).all();
    for (const lease of held) releaseRow(lease, 'stale', nowMs);
    const waiting = db.select().from(projectLeaseWaiters).where(eq(projectLeaseWaiters.agentId, agent.id)).all();
    deleteWaiters(waiting.map((w) => w.id));
    for (const w of waiting) emitChanged(w.projectId, w.name);
  };

  deps.agents.onStale((agent) => releaseAllOf(agent, clock()));

  return {
    /**
     * acquire_lease: takes the lease `input.name` in the agent's project, renews it when the agent already holds it,
     * or queues the agent (`wait`). With `wait` and `timeoutSec > 0` it long-polls until acquired, the timeout or
     * `opts.signal` aborts (then the normal not-acquired result). `taskId` = a task id or key of the agent's project.
     * NotFoundError for an unknown agent or task.
     */
    async acquire(
      agentId: string,
      rawInput: AcquireLeaseInput,
      opts: AcquireOptions = {},
    ): Promise<AcquireLeaseResult> {
      const parsed = AcquireLeaseInputSchema.parse(rawInput);
      const agent = mustGetAgent(agentId);
      deps.agents.touch(agentId);
      const input: Normalized = {
        name: parsed.name,
        wait: parsed.wait,
        timeoutSec: parsed.wait ? parsed.timeoutSec : 0,
        taskId: resolveTask(agent.projectId, parsed.taskId),
        ...(parsed.ttlSeconds !== undefined ? { ttlSeconds: parsed.ttlSeconds } : {}),
        ...(parsed.note !== undefined ? { note: parsed.note } : {}),
      };
      const first = attempt(agent, input);
      if (first.acquired || input.timeoutSec <= 0 || opts.signal?.aborted) return first;
      return longPoll(agent, input, first, opts.signal);
    },

    /**
     * renew_lease: extends the caller's lease to now + `ttlSeconds` (default: the lease's TTL). ConflictError when the
     * caller does not hold it or it already expired. No activity; emits `lease.changed`.
     */
    renew(agentId: string, input: RenewLeaseInput): RenewLeaseResult {
      const agent = mustGetAgent(agentId);
      deps.agents.touch(agentId);
      return ctx.mutate(() => {
        const nowMs = clock();
        const lease = leaseRow(agent.projectId, input.name);
        if (!lease || lease.holderAgentId !== agent.id) {
          throw new ConflictError(`Lease "${input.name}": not the holder`);
        }
        if (isExpired(lease, nowMs)) throw new ConflictError(`Lease "${input.name}" expired; acquire it again`);
        const ttlSeconds = input.ttlSeconds ?? lease.ttlSeconds;
        db.update(projectLeases)
          .set({ ttlSeconds, renewedAt: iso(nowMs), expiresAt: iso(nowMs + ttlSeconds * 1000) })
          .where(and(eq(projectLeases.projectId, agent.projectId), eq(projectLeases.name, input.name)))
          .run();
        emitChanged(agent.projectId, input.name);
        return { state: stateOf(agent.projectId, input.name, nowMs, agent.id) };
      });
    },

    /**
     * release_lease: the holder releases (`lease.released {reason: 'released'}`), a waiter leaves the queue (no
     * activity); neither: `{released: false, left: false}` (idempotent, no error). An expired lease is purged first.
     */
    release(agentId: string, input: ReleaseLeaseInput): ReleaseLeaseResult {
      const agent = mustGetAgent(agentId);
      deps.agents.touch(agentId);
      return ctx.mutate(() => {
        const nowMs = clock();
        const { projectId } = agent;
        purge(projectId, input.name, nowMs, agent.id);
        const lease = leaseRow(projectId, input.name);
        let released = false;
        if (lease && lease.holderAgentId === agent.id) {
          releaseRow(lease, 'released', nowMs);
          released = true;
        }
        const mine = waiterRows(projectId, input.name).find((w) => w.agentId === agent.id);
        if (mine) {
          deleteWaiters([mine.id]);
          emitChanged(projectId, input.name);
        }
        return { released, left: !!mine, state: stateOf(projectId, input.name, nowMs) };
      });
    },

    /** Force release by a UI user (REST, admin): `lease.released {reason: 'forced'}`. NotFoundError when nothing is held. */
    forceRelease(projectId: string, name: string, actor?: Actor): LeaseState {
      return ctx.mutate(() => {
        const nowMs = clock();
        const lease = leaseRow(projectId, name);
        if (!lease || isExpired(lease, nowMs)) throw new NotFoundError('Lease', name);
        releaseRow(lease, 'forced', nowMs, actor);
        return stateOf(projectId, name, nowMs);
      });
    },

    /** One lease's state (free with an empty queue when unknown). Read-only: expired holders show as free. */
    get(projectId: string, name: string): LeaseState {
      return stateOf(projectId, name, clock());
    },

    /** Every name with a live holder or live waiters, sorted by name. Read-only. */
    list(projectId: string): ListLeasesResult {
      const names = new Set<string>([
        ...db
          .select({ name: projectLeases.name })
          .from(projectLeases)
          .where(eq(projectLeases.projectId, projectId))
          .all()
          .map((r) => r.name),
        ...db
          .select({ name: projectLeaseWaiters.name })
          .from(projectLeaseWaiters)
          .where(eq(projectLeaseWaiters.projectId, projectId))
          .all()
          .map((r) => r.name),
      ]);
      const nowMs = clock();
      const leases = [...names]
        .sort()
        .map((name) => stateOf(projectId, name, nowMs))
        .filter((s) => s.holder !== null || s.queue.length > 0);
      return { leases };
    },

    /**
     * Stale sweeper tick: releases every expired lease (`reason: 'expired'`) and drops dead waiters in every project.
     * Nothing to do: no writes, no events.
     */
    sweepExpired(nowMs: number = clock()): LeaseSweepResult {
      const result: LeaseSweepResult = { released: [], droppedWaiters: 0 };
      const expiredRows = () =>
        db
          .select()
          .from(projectLeases)
          .where(lte(projectLeases.expiresAt, iso(nowMs)))
          .all();
      const deadRows = () => {
        const rows = db.select().from(projectLeaseWaiters).all();
        const byId = agentsById(rows.map((w) => w.agentId));
        return rows.filter((w) => deadWaiter(w, byId, nowMs));
      };
      // Read-only pre-check, so an idle tick takes no write lock; the transaction reads both again.
      if (expiredRows().length === 0 && deadRows().length === 0) return result;
      return ctx.mutate(() => {
        for (const lease of expiredRows()) {
          releaseRow(lease, 'expired', nowMs);
          result.released.push(`${lease.projectId}/${lease.name}`);
        }
        const dead = deadRows();
        deleteWaiters(dead.map((w) => w.id));
        for (const w of dead) emitChanged(w.projectId, w.name);
        result.droppedWaiters = dead.length;
        return result;
      });
    },
  };
}
