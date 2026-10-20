import {
  type Agent,
  bumpCounterValue,
  type CounterKind,
  type CounterState,
  compareCounterValues,
  formatCounterValue,
  inferCounterShape,
  type ListReservationsResult,
  type NumberReservation,
  parseCounterValue,
  parseTaskKey,
  type ReleaseReservationResult,
  type ReservationReleaseReason,
  type ReserveNumberInput,
  ReserveNumberInputSchema,
  type ReserveNumberResult,
} from '@awm/shared';
import { and, desc, eq, isNull, sql } from 'drizzle-orm';
import { agents, numberReservations, projectCounters, projects, tasks } from '../db/schema.js';
import { ConflictError, InvalidInputError, NotFoundError } from '../errors.js';
import { newId } from '../util.js';
import type { ActivityService } from './activity.js';
import type { Actor, ServiceContext } from './context.js';
import { taskKeySql } from './task-queries.js';

export type CountersService = ReturnType<typeof createCountersService>;

export interface CountersConfig {
  /** Clock in ms (default Date.now). */
  now?: () => number;
}

/** Released reservations shown per counter when `includeReleased` is set. */
export const RELEASED_RESERVATIONS_SHOWN = 20;

type CounterRow = typeof projectCounters.$inferSelect;
type ReservationRow = typeof numberReservations.$inferSelect;

/**
 * Number reservations (CONTRACT "Number reservations"): per-project named counters (migration numbers, plugin
 * versions) from which a task reserves the next free value. `reserve` runs in one IMMEDIATE transaction
 * (`ctx.mutate`): reading the highest active value and inserting the next one happen under SQLite's write lock, so
 * two callers (on any host, through any server process on the same DB file) never read the same base; the partial
 * unique index (project_id, counter, value) WHERE status = 'active' is the last guard. The server never reads the
 * repo: the caller's `floor` (highest value on the freshly pulled main branch) seeds and raises the counter.
 */
export function createCountersService(
  ctx: ServiceContext,
  deps: { activity: ActivityService },
  config: CountersConfig = {},
) {
  const { db } = ctx;
  const iso = () => new Date(config.now?.() ?? Date.now()).toISOString();

  const emitChanged = (projectId: string) => ctx.emit({ type: 'reservation.changed', projectId });

  const counterRow = (projectId: string, name: string): CounterRow | null =>
    db
      .select()
      .from(projectCounters)
      .where(and(eq(projectCounters.projectId, projectId), eq(projectCounters.name, name)))
      .get() ?? null;

  const activeRows = (projectId: string, counter: string, kind: CounterKind): ReservationRow[] =>
    db
      .select()
      .from(numberReservations)
      .where(
        and(
          eq(numberReservations.projectId, projectId),
          eq(numberReservations.counter, counter),
          eq(numberReservations.status, 'active'),
        ),
      )
      .all()
      .sort((a, b) => compareCounterValues(kind, a.value, b.value));

  /** Highest of the floor and the active values; null when both are absent. */
  const currentOf = (c: CounterRow, active: ReservationRow[]): string | null => {
    let cur = c.floor;
    for (const r of active)
      if (cur === null || compareCounterValues(c.kind as CounterKind, r.value, cur) > 0) cur = r.value;
    return cur;
  };

  const toReservations = (rows: ReservationRow[]): NumberReservation[] => {
    if (rows.length === 0) return [];
    const keys = new Map<string, string | null>();
    for (const id of new Set(rows.map((r) => r.taskId).filter((x): x is string => !!x))) {
      keys.set(id, db.select({ key: taskKeySql }).from(tasks).where(eq(tasks.id, id)).get()?.key ?? null);
    }
    const byAgent = new Map<string, Agent>();
    for (const id of new Set(rows.map((r) => r.agentId).filter((x): x is string => !!x))) {
      const a = db.select().from(agents).where(eq(agents.id, id)).get();
      if (a) byAgent.set(id, a);
    }
    return rows.map((r) => {
      const a = r.agentId ? byAgent.get(r.agentId) : undefined;
      return {
        id: r.id,
        projectId: r.projectId,
        counter: r.counter,
        value: r.value,
        taskId: r.taskId,
        taskKey: r.taskId ? (keys.get(r.taskId) ?? null) : null,
        agent: a ? { id: a.id, name: a.name, staleAt: a.staleAt } : null,
        userId: r.userId,
        note: r.note,
        status: r.status as NumberReservation['status'],
        releaseReason: r.releaseReason as NumberReservation['releaseReason'],
        createdAt: r.createdAt,
        releasedAt: r.releasedAt,
      };
    });
  };

  const stateOf = (c: CounterRow, includeReleased: boolean): CounterState => {
    const kind = c.kind as CounterKind;
    const active = activeRows(c.projectId, c.name, kind);
    const cur = currentOf(c, active);
    const released = includeReleased
      ? db
          .select()
          .from(numberReservations)
          .where(
            and(
              eq(numberReservations.projectId, c.projectId),
              eq(numberReservations.counter, c.name),
              eq(numberReservations.status, 'released'),
            ),
          )
          .orderBy(desc(numberReservations.releasedAt), sql`rowid DESC`)
          .limit(RELEASED_RESERVATIONS_SHOWN)
          .all()
      : [];
    return {
      name: c.name,
      kind,
      width: c.width,
      floor: c.floor,
      current: cur,
      next: cur === null ? null : bumpCounterValue(kind, c.width, cur),
      reservations: toReservations([...active, ...released]),
    };
  };

  /** A task id or key of a live task, with its project. NotFoundError when unknown. */
  const resolveTask = (ref: string): { id: string; projectId: string } => {
    const live = isNull(tasks.deletedAt);
    const byId = db
      .select({ id: tasks.id, projectId: tasks.projectId })
      .from(tasks)
      .where(and(eq(tasks.id, ref), live))
      .get();
    if (byId) return byId;
    const key = parseTaskKey(ref);
    const byKey = key
      ? db
          .select({ id: tasks.id, projectId: tasks.projectId })
          .from(tasks)
          .innerJoin(projects, eq(projects.id, tasks.projectId))
          .where(and(sql`${projects.key} = ${key.projectKey} COLLATE NOCASE`, eq(tasks.number, key.number), live))
          .get()
      : undefined;
    if (!byKey) throw new NotFoundError('Task', ref);
    return byKey;
  };

  const releaseRow = (
    row: ReservationRow,
    reason: ReservationReleaseReason,
    actor: Actor,
    ts: string,
  ): ReservationRow => {
    db.update(numberReservations)
      .set({ status: 'released', releaseReason: reason, releasedAt: ts })
      .where(eq(numberReservations.id, row.id))
      .run();
    deps.activity.record({
      projectId: row.projectId,
      taskId: row.taskId,
      agentId: actor?.agentId ?? row.agentId,
      type: 'reservation.released',
      payload: { counter: row.counter, value: row.value, reservationId: row.id, reason },
      createdAt: ts,
    });
    return { ...row, status: 'released', releaseReason: reason, releasedAt: ts };
  };

  return {
    /**
     * reserve_number: the next free value of `input.counter` for `input.taskId` (see the file comment). The task's
     * own still-valid reservation comes back unchanged (`reused: true`, no activity); one that main passed
     * (value <= floor) is released as 'superseded' and replaced; other tasks' active values <= floor are released as
     * 'merged'. ConflictError on the first use without a `floor` and
     * for an agent of another project; InvalidInputError for a floor that does not fit the counter kind;
     * NotFoundError for an unknown task.
     */
    reserve(actor: Actor, rawInput: ReserveNumberInput): ReserveNumberResult {
      const input = ReserveNumberInputSchema.parse(rawInput);
      return ctx.mutate(() => {
        const ts = iso();
        const task = resolveTask(input.taskId);
        const projectId = task.projectId;
        if (actor?.agentId) {
          const agent = db
            .select({ projectId: agents.projectId })
            .from(agents)
            .where(eq(agents.id, actor.agentId))
            .get();
          if (!agent) throw new NotFoundError('Agent', actor.agentId);
          if (agent.projectId !== projectId) throw new ConflictError('The task belongs to another project');
        }

        let counter = counterRow(projectId, input.counter);
        const shape = counter
          ? { kind: counter.kind as CounterKind, width: counter.width }
          : input.floor !== undefined
            ? inferCounterShape(input.counter, input.floor)
            : null;

        let floor = counter?.floor ?? null;
        if (input.floor !== undefined && shape) {
          const parsed = parseCounterValue(shape.kind, input.floor);
          if (parsed === null) {
            throw new InvalidInputError(
              `Floor "${input.floor}" is not a valid ${shape.kind === 'semver' ? 'x.y.z version' : 'integer'} for counter "${input.counter}"`,
            );
          }
          const normalized = formatCounterValue(shape.kind, shape.width, parsed);
          if (floor === null || compareCounterValues(shape.kind, normalized, floor) > 0) floor = normalized;
        }
        if (!shape || floor === null) {
          throw new ConflictError(
            `First reservation on counter ${input.counter} needs floor (the highest value on the main branch)`,
          );
        }

        if (!counter) {
          db.insert(projectCounters)
            .values({
              projectId,
              name: input.counter,
              kind: shape.kind,
              width: shape.width,
              floor,
              createdAt: ts,
              updatedAt: ts,
            })
            .run();
        } else if (floor !== counter.floor) {
          db.update(projectCounters)
            .set({ floor, updatedAt: ts })
            .where(and(eq(projectCounters.projectId, projectId), eq(projectCounters.name, input.counter)))
            .run();
        }
        counter = counterRow(projectId, input.counter)!;
        const { kind, width } = shape;

        let active = activeRows(projectId, input.counter, kind);
        // A floor at or above another task's active value proves that value is on main: retire it ('merged') so the
        // list shows only numbers still in flight. The caller's own one is handled below ('superseded').
        const merged = active.filter((r) => r.taskId !== task.id && compareCounterValues(kind, r.value, floor) <= 0);
        for (const r of merged) releaseRow(r, 'merged', actor, ts);
        if (merged.length > 0) {
          active = active.filter((r) => !merged.includes(r));
          emitChanged(projectId);
        }
        const own = active.find((r) => r.taskId === task.id);
        let superseded: NumberReservation | null = null;
        if (own) {
          if (compareCounterValues(kind, own.value, floor) > 0) {
            return {
              reservation: toReservations([own])[0]!,
              reused: true,
              superseded: null,
              counter: stateOf(counter, false),
            };
          }
          superseded = toReservations([releaseRow(own, 'superseded', actor, ts)])[0]!;
          active = active.filter((r) => r.id !== own.id);
        }

        const base = currentOf(counter, active)!;
        const value = bumpCounterValue(kind, width, base, input.bump ?? 'patch');
        const id = newId();
        db.insert(numberReservations)
          .values({
            id,
            projectId,
            counter: input.counter,
            value,
            taskId: task.id,
            agentId: actor?.agentId ?? null,
            userId: null,
            note: input.note ?? null,
            status: 'active',
            createdAt: ts,
          })
          .run();
        const row = db.select().from(numberReservations).where(eq(numberReservations.id, id)).get()!;
        deps.activity.record({
          projectId,
          taskId: task.id,
          agentId: actor?.agentId ?? null,
          type: 'reservation.created',
          payload: { counter: input.counter, value, reservationId: id, ...(input.note ? { note: input.note } : {}) },
          createdAt: ts,
        });
        emitChanged(projectId);
        return {
          reservation: toReservations([row])[0]!,
          reused: false,
          superseded,
          counter: stateOf(counter, false),
        };
      });
    },

    /**
     * release_reservation: active -> released (reason 'released'); an already released one comes back unchanged
     * (idempotent, no activity); NotFoundError for an unknown id.
     */
    release(actor: Actor, reservationId: string): ReleaseReservationResult {
      return ctx.mutate(() => {
        const row = db.select().from(numberReservations).where(eq(numberReservations.id, reservationId)).get();
        if (!row) throw new NotFoundError('Reservation', reservationId);
        if (row.status !== 'active') return { reservation: toReservations([row])[0]! };
        const released = releaseRow(row, 'released', actor, iso());
        emitChanged(row.projectId);
        return { reservation: toReservations([released])[0]! };
      });
    },

    /**
     * Releases the active reservations of a task that was finished (`task_done`) or trashed (`task_deleted`); must
     * run inside the caller's `ctx.mutate` (the tasks service's update / delete). A finished task's values count as
     * used: the counter floor is raised to them, so a later reserve with a stale floor never hands one out again. A
     * trashed task's values are only freed. Returns the number released.
     */
    releaseForTask(
      task: { id: string; projectId: string },
      reason: 'task_done' | 'task_deleted',
      actor: Actor,
    ): number {
      const rows = db
        .select()
        .from(numberReservations)
        .where(and(eq(numberReservations.taskId, task.id), eq(numberReservations.status, 'active')))
        .all();
      if (rows.length === 0) return 0;
      const ts = iso();
      for (const r of rows) {
        releaseRow(r, reason, actor, ts);
        if (reason !== 'task_done') continue;
        const c = counterRow(r.projectId, r.counter);
        if (c && (c.floor === null || compareCounterValues(c.kind as CounterKind, r.value, c.floor) > 0)) {
          db.update(projectCounters)
            .set({ floor: r.value, updatedAt: ts })
            .where(and(eq(projectCounters.projectId, r.projectId), eq(projectCounters.name, r.counter)))
            .run();
        }
      }
      emitChanged(task.projectId);
      return rows.length;
    },

    /** One reservation by id (any status), or null. */
    get(reservationId: string): NumberReservation | null {
      const row = db.select().from(numberReservations).where(eq(numberReservations.id, reservationId)).get();
      return row ? toReservations([row])[0]! : null;
    },

    /** Every counter of the project (sorted by name; `counter` narrows it), with active reservations by value. */
    list(projectId: string, opts: { counter?: string; includeReleased?: boolean } = {}): ListReservationsResult {
      const rows = db
        .select()
        .from(projectCounters)
        .where(
          opts.counter
            ? and(eq(projectCounters.projectId, projectId), eq(projectCounters.name, opts.counter))
            : eq(projectCounters.projectId, projectId),
        )
        .orderBy(projectCounters.name)
        .all();
      return { counters: rows.map((c) => stateOf(c, opts.includeReleased ?? false)) };
    },
  };
}
