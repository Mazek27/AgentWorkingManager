import { and, asc, eq, max } from 'drizzle-orm';
import {
  decisionLabel,
  type CreateDecisionInput,
  type Decision,
  type DecisionStatus,
  type ListDecisionsQuery,
  type ProposeDecisionInput,
  type UpdateDecisionInput,
} from '@awm/shared';
import { decisions, tasks } from '../db/schema.js';
import { ConflictError, NotFoundError } from '../errors.js';
import { newId, now } from '../util.js';
import type { ActivityService } from './activity.js';
import type { AgentsService } from './agents.js';
import type { Actor, ServiceContext } from './context.js';
import type { ProjectsService } from './projects.js';
import { authorOf, mustGetLiveTaskRef, notesAndDecisionsShort } from './task-queries.js';

export type DecisionsService = ReturnType<typeof createDecisionsService>;

type Row = typeof decisions.$inferSelect & { taskTitle: string | null };

/** Text fields of a decision that `update` diffs (recorded by name in `decision.updated`). */
const TEXT_FIELDS = ['title', 'context', 'decision', 'consequences', 'taskId'] as const;

/** `''` (after the schema's trim) clears an optional text. */
const orNull = (s: string | null | undefined): string | null => (s ? s : null);

/**
 * The decision log (CONTRACT "Decision log"): per-project ADRs numbered 1, 2, ... in creation order (the number is
 * assigned inside the create transaction, the unique index backs it). Agents propose (`propose_decision`); the
 * human accepts or rejects proposals, records decisions directly and supersedes accepted ones by accepting a
 * decision that names them in `supersedesId`. Every mutation records `decision.*` activity (`taskId` = the
 * decision's task) and emits `decision.changed {projectId}` after commit.
 */
export function createDecisionsService(
  ctx: ServiceContext,
  deps: { activity: ActivityService; agents: AgentsService; projects: ProjectsService },
) {
  const { db } = ctx;

  const select = () =>
    db
      .select({
        id: decisions.id,
        projectId: decisions.projectId,
        number: decisions.number,
        title: decisions.title,
        context: decisions.context,
        decision: decisions.decision,
        consequences: decisions.consequences,
        status: decisions.status,
        supersedesId: decisions.supersedesId,
        taskId: decisions.taskId,
        agentId: decisions.agentId,
        agentName: decisions.agentName,
        userId: decisions.userId,
        userName: decisions.userName,
        createdAt: decisions.createdAt,
        updatedAt: decisions.updatedAt,
        decidedAt: decisions.decidedAt,
        taskTitle: tasks.title,
      })
      .from(decisions)
      .leftJoin(tasks, eq(tasks.id, decisions.taskId));

  const rowsOf = (projectId: string): Row[] =>
    select().where(eq(decisions.projectId, projectId)).orderBy(asc(decisions.number)).all();

  const rowOf = (id: string): Row | null => select().where(eq(decisions.id, id)).get() ?? null;

  /** Adds the numbers of the superseded / superseding decisions (`all` = every decision of the project). */
  const enrich = (rows: Row[], all: Row[]): Decision[] => {
    const byId = new Map(all.map((d) => [d.id, d]));
    const supersededBy = new Map<string, Row>();
    // Only an accepted or superseded decision has actually replaced its target.
    for (const d of all) {
      if (d.supersedesId && (d.status === 'accepted' || d.status === 'superseded')) supersededBy.set(d.supersedesId, d);
    }
    return rows.map((d) => {
      const by = d.status === 'superseded' ? supersededBy.get(d.id) : undefined;
      return {
        ...d,
        supersedesNumber: d.supersedesId ? (byId.get(d.supersedesId)?.number ?? null) : null,
        supersededById: by?.id ?? null,
        supersededByNumber: by?.number ?? null,
      };
    });
  };

  const get = (id: string): Decision | null => {
    const row = rowOf(id);
    return row ? enrich([row], rowsOf(row.projectId))[0]! : null;
  };

  const mustGet = (id: string): Decision => {
    const d = get(id);
    if (!d) throw new NotFoundError('Decision', id);
    return d;
  };

  /** A decision of the project by id; NotFoundError for an unknown id or one of another project. */
  const mustGetRowIn = (projectId: string, id: string): Row => {
    const row = rowOf(id);
    if (!row || row.projectId !== projectId) throw new NotFoundError('Decision', id);
    return row;
  };

  /** NotFoundError for a missing / deleted task, ConflictError for a task of another project. */
  const assertTaskIn = (projectId: string, taskId: string) => {
    if (mustGetLiveTaskRef(db, taskId).projectId !== projectId) {
      throw new ConflictError(`Task ${taskId} belongs to another project`);
    }
  };

  /** ConflictError unless `target` is accepted (only an accepted decision can be superseded). */
  const assertSupersedable = (target: Row) => {
    if (target.status !== 'accepted') {
      throw new ConflictError(
        `${decisionLabel(target.number)} is ${target.status}; only an accepted decision can be superseded`,
      );
    }
  };

  const emit = (projectId: string) => ctx.emit({ type: 'decision.changed', projectId });

  const brief = (d: Pick<Row, 'id' | 'number' | 'title'>) => ({ decisionId: d.id, number: d.number, title: d.title });

  /** Marks `target` superseded by `by` (inside the caller's transaction). */
  const supersede = (target: Row, by: Pick<Row, 'id' | 'number'>, actor: Actor, ts: string) => {
    db.update(decisions).set({ status: 'superseded', updatedAt: ts }).where(eq(decisions.id, target.id)).run();
    deps.activity.record({
      projectId: target.projectId,
      taskId: target.taskId,
      agentId: actor?.agentId,
      type: 'decision.superseded',
      payload: { ...brief(target), byId: by.id, byNumber: by.number },
    });
  };

  function createIn(projectId: string, input: CreateDecisionInput, actor: Actor): Decision {
    return ctx.mutate(() => {
      deps.projects.mustGet(projectId);
      if (input.taskId) assertTaskIn(projectId, input.taskId);
      const target = input.supersedesId ? mustGetRowIn(projectId, input.supersedesId) : null;
      if (target) assertSupersedable(target);
      const status: DecisionStatus = input.status ?? 'proposed';
      const number = (db.select({ n: max(decisions.number) }).from(decisions).where(eq(decisions.projectId, projectId)).get()?.n ?? 0) + 1;
      const ts = now();
      const row = db
        .insert(decisions)
        .values({
          id: newId(),
          projectId,
          number,
          title: input.title,
          context: orNull(input.context),
          decision: input.decision,
          consequences: orNull(input.consequences),
          status,
          supersedesId: target?.id ?? null,
          taskId: input.taskId ?? null,
          ...authorOf(db, actor),
          createdAt: ts,
          updatedAt: ts,
          decidedAt: status === 'accepted' ? ts : null,
        })
        .returning()
        .get();
      deps.activity.record({
        projectId,
        taskId: row.taskId,
        agentId: actor?.agentId,
        type: status === 'accepted' ? 'decision.accepted' : 'decision.proposed',
        payload: {
          ...brief(row),
          ...(status === 'accepted' ? { created: true } : {}),
          ...(target ? { supersedes: target.number } : {}),
        },
      });
      if (target && status === 'accepted') supersede(target, row, actor, ts);
      emit(projectId);
      return mustGet(row.id);
    });
  }

  function updateIn(id: string, input: UpdateDecisionInput, actor: Actor): Decision {
    return ctx.mutate(() => {
      const cur = rowOf(id);
      if (!cur) throw new NotFoundError('Decision', id);
      const patch: Partial<Pick<Row, (typeof TEXT_FIELDS)[number]>> = {};
      if (input.title !== undefined && input.title !== cur.title) patch.title = input.title;
      if (input.decision !== undefined && input.decision !== cur.decision) patch.decision = input.decision;
      if (input.context !== undefined && orNull(input.context) !== cur.context) patch.context = orNull(input.context);
      if (input.consequences !== undefined && orNull(input.consequences) !== cur.consequences) {
        patch.consequences = orNull(input.consequences);
      }
      if (input.taskId !== undefined && input.taskId !== cur.taskId) {
        if (input.taskId !== null) assertTaskIn(cur.projectId, input.taskId);
        patch.taskId = input.taskId;
      }
      if (cur.status === 'accepted' && Object.keys(patch).length > 0) {
        throw new ConflictError(`${decisionLabel(cur.number)} is accepted; supersede it to change`);
      }
      const verdict = input.status !== undefined && input.status !== cur.status ? input.status : undefined;
      let target: Row | null = null;
      if (verdict) {
        if (cur.status !== 'proposed') {
          throw new ConflictError(
            `${decisionLabel(cur.number)} is ${cur.status}; only a proposed decision can be accepted or rejected`,
          );
        }
        if (verdict === 'accepted' && cur.supersedesId) {
          target = mustGetRowIn(cur.projectId, cur.supersedesId);
          assertSupersedable(target);
        }
      }
      const changed = TEXT_FIELDS.filter((k) => k in patch);
      if (changed.length === 0 && !verdict) return mustGet(id);
      const ts = now();
      const row = db
        .update(decisions)
        .set({ ...patch, ...(verdict ? { status: verdict, decidedAt: ts } : {}), updatedAt: ts })
        .where(eq(decisions.id, id))
        .returning()
        .get();
      if (changed.length > 0) {
        deps.activity.record({
          projectId: row.projectId,
          taskId: row.taskId,
          agentId: actor?.agentId,
          type: 'decision.updated',
          payload: { ...brief(row), changed },
        });
      }
      if (verdict) {
        deps.activity.record({
          projectId: row.projectId,
          taskId: row.taskId,
          agentId: actor?.agentId,
          type: verdict === 'accepted' ? 'decision.accepted' : 'decision.rejected',
          payload: { ...brief(row), ...(target ? { supersedes: target.number } : {}) },
        });
      }
      if (target) supersede(target, row, actor, ts);
      emit(row.projectId);
      return mustGet(id);
    });
  }

  /** Runs a mutation, then marks the acting agent as seen (after commit). */
  const withTouch = <T>(actor: Actor, fn: () => T): T => {
    const result = fn();
    if (actor?.agentId) deps.agents.touch(actor.agentId);
    return result;
  };

  return {
    /** Decisions of the project by number (oldest first), optionally one status / one task's; NotFoundError for an unknown project. */
    list(projectId: string, query: ListDecisionsQuery = {}): Decision[] {
      deps.projects.mustGet(projectId);
      const all = rowsOf(projectId);
      const rows = all.filter((d) => (!query.status || d.status === query.status) && (!query.taskId || d.taskId === query.taskId));
      return enrich(rows, all);
    },

    get,
    mustGet,

    /**
     * REST create (the human, or an agent via `x-awm-agent-id`): `proposed` by default, `accepted` records it
     * decided (and supersedes `supersedesId` at once). Unknown task / superseded decision: NotFoundError; a task of
     * another project or a superseded decision that is not accepted: ConflictError.
     */
    create: (projectId: string, input: CreateDecisionInput, actor?: Actor) =>
      withTouch(actor, () => createIn(projectId, input, actor)),

    /** MCP `propose_decision`: always `proposed`; `supersedes` = the number of an accepted decision of the project. */
    propose(input: ProposeDecisionInput, actor?: Actor): Decision {
      return withTouch(actor, () =>
        ctx.mutate(() => {
          const { projectId, supersedes, ...rest } = input;
          deps.projects.mustGet(projectId);
          const supersedesId = supersedes === undefined ? undefined : mustGetIdByNumber(projectId, supersedes);
          return createIn(projectId, { ...rest, ...(supersedesId ? { supersedesId } : {}), status: 'proposed' }, actor);
        }),
      );
    },

    /**
     * Text edits (not on an accepted decision: ConflictError, supersede it instead) and the human's verdict: `status` accepted / rejected only from `proposed` (else
     * ConflictError); accepting a decision with `supersedesId` supersedes that one (ConflictError when it is no
     * longer accepted). A no-op writes no activity and emits nothing.
     */
    update: (id: string, input: UpdateDecisionInput, actor?: Actor) => withTouch(actor, () => updateIn(id, input, actor)),

    /**
     * Whether `register_agent` cuts the project's notes: they share PROJECT_NOTES_SHORT_MAX with the accepted
     * decisions (shortenNotesAndDecisions), so this is the combined budget, not the notes alone.
     */
    notesTruncatedInRegister(projectId: string): boolean {
      const { short } = notesAndDecisionsShort(db, projectId, deps.projects.getNotes(projectId).notes);
      return short.notes?.truncated ?? false;
    },
  };

  /** `ADR-<number>` of the project -> its id; NotFoundError `Decision not found: ADR-<number>` otherwise. */
  function mustGetIdByNumber(projectId: string, number: number): string {
    const row = db
      .select({ id: decisions.id })
      .from(decisions)
      .where(and(eq(decisions.projectId, projectId), eq(decisions.number, number)))
      .get();
    if (!row) throw new NotFoundError('Decision', decisionLabel(number));
    return row.id;
  }
}
