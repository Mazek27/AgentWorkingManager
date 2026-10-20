import {
  type CreateDecisionInput,
  type Decision,
  type DecisionStatus,
  type DecisionVote,
  type DecisionVoter,
  decisionLabel,
  type ListDecisionsQuery,
  type ProposeDecisionInput,
  type UpdateDecisionInput,
} from '@awm/shared';
import { and, asc, eq, max, sql } from 'drizzle-orm';
import { agents, decisions, decisionVotes, tasks } from '../db/schema.js';
import { ConflictError, NotFoundError } from '../errors.js';
import { newId, now } from '../util.js';
import type { ActivityService } from './activity.js';
import type { AgentsService } from './agents.js';
import type { Actor, ServiceContext } from './context.js';
import type { ProjectsService } from './projects.js';
import { currentUser } from './request-user.js';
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

  /**
   * Who `actor` votes as: the agent, else the request's user, else the anonymous UI owner (`user` / `ui`, no name).
   */
  const voterOf = (actor: Actor): { voterKind: 'agent' | 'user'; voterId: string; voterName: string | null } => {
    if (actor?.agentId) {
      const name =
        db.select({ name: agents.name }).from(agents).where(eq(agents.id, actor.agentId)).get()?.name ?? null;
      return { voterKind: 'agent', voterId: actor.agentId, voterName: name };
    }
    const user = currentUser();
    if (user) return { voterKind: 'user', voterId: user.id, voterName: user.name };
    return { voterKind: 'user', voterId: 'ui', voterName: null };
  };

  /** Vote counts per decision of the project (one grouped query) and the caller's own votes (`mine`). */
  const votesOf = (projectId: string, actor: Actor) => {
    const counts = new Map<string, { for: number; against: number }>();
    const grouped = db
      .select({ decisionId: decisionVotes.decisionId, vote: decisionVotes.vote, n: sql<number>`count(*)` })
      .from(decisionVotes)
      .where(eq(decisionVotes.projectId, projectId))
      .groupBy(decisionVotes.decisionId, decisionVotes.vote)
      .all();
    for (const g of grouped) {
      const c = counts.get(g.decisionId) ?? { for: 0, against: 0 };
      c[g.vote] = g.n;
      counts.set(g.decisionId, c);
    }
    const me = voterOf(actor);
    const mine = new Map<string, DecisionVote>();
    const own = db
      .select({ decisionId: decisionVotes.decisionId, vote: decisionVotes.vote })
      .from(decisionVotes)
      .where(
        and(
          eq(decisionVotes.projectId, projectId),
          eq(decisionVotes.voterKind, me.voterKind),
          eq(decisionVotes.voterId, me.voterId),
        ),
      )
      .all();
    for (const o of own) mine.set(o.decisionId, o.vote);
    return (id: string) => ({
      for: counts.get(id)?.for ?? 0,
      against: counts.get(id)?.against ?? 0,
      mine: mine.get(id) ?? null,
    });
  };

  /** Adds the numbers of the superseded / superseding decisions (`all` = every decision of the project) and the votes. */
  const enrich = (rows: Row[], all: Row[], actor?: Actor): Decision[] => {
    const votesFor = rows.length > 0 ? votesOf(rows[0]!.projectId, actor) : null;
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
        votes: votesFor!(d.id),
      };
    });
  };

  const get = (id: string, actor?: Actor): Decision | null => {
    const row = rowOf(id);
    return row ? enrich([row], rowsOf(row.projectId), actor)[0]! : null;
  };

  const mustGet = (id: string, actor?: Actor): Decision => {
    const d = get(id, actor);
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
      const number =
        (db
          .select({ n: max(decisions.number) })
          .from(decisions)
          .where(eq(decisions.projectId, projectId))
          .get()?.n ?? 0) + 1;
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

  /** The decision row, NotFoundError if unknown, ConflictError unless it is `proposed` (votes are frozen once decided). */
  function mustVotable(id: string): Row {
    const cur = rowOf(id);
    if (!cur) throw new NotFoundError('Decision', id);
    if (cur.status !== 'proposed') {
      throw new ConflictError(
        `${decisionLabel(cur.number)} is ${cur.status}; only a proposed decision can be voted on`,
      );
    }
    return cur;
  }

  function voteRowOf(id: string, me: { voterKind: 'agent' | 'user'; voterId: string }) {
    return db
      .select({ id: decisionVotes.id, vote: decisionVotes.vote })
      .from(decisionVotes)
      .where(
        and(
          eq(decisionVotes.decisionId, id),
          eq(decisionVotes.voterKind, me.voterKind),
          eq(decisionVotes.voterId, me.voterId),
        ),
      )
      .get();
  }

  function recordVote(d: Row, actor: Actor, vote: DecisionVote | null, previous: DecisionVote | null) {
    deps.activity.record({
      projectId: d.projectId,
      taskId: d.taskId,
      agentId: actor?.agentId,
      type: 'decision.voted',
      payload: { decisionId: d.id, number: d.number, title: d.title, vote, previous },
    });
    ctx.emit({ type: 'decision.changed', projectId: d.projectId });
  }

  return {
    /** Decisions of the project by number (oldest first), optionally one status / one task's; NotFoundError for an unknown project. */
    list(projectId: string, query: ListDecisionsQuery = {}, actor?: Actor): Decision[] {
      deps.projects.mustGet(projectId);
      const all = rowsOf(projectId);
      const rows = all.filter(
        (d) => (!query.status || d.status === query.status) && (!query.taskId || d.taskId === query.taskId),
      );
      return enrich(rows, all, actor);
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
     * Casts or changes `actor`'s vote on a `proposed` decision (one vote per voter; the same vote again writes
     * nothing). NotFoundError for an unknown decision, ConflictError unless it is `proposed`. Records
     * `decision.voted` and emits `decision.changed`.
     */
    setVote: (id: string, vote: DecisionVote, actor?: Actor): Decision =>
      withTouch(actor, () =>
        ctx.mutate(() => {
          const cur = mustVotable(id);
          const me = voterOf(actor);
          const existing = voteRowOf(id, me);
          if (existing?.vote === vote) return mustGet(id, actor);
          const ts = now();
          if (existing) {
            db.update(decisionVotes)
              .set({ vote, voterName: me.voterName, updatedAt: ts })
              .where(eq(decisionVotes.id, existing.id))
              .run();
          } else {
            db.insert(decisionVotes)
              .values({
                id: newId(),
                decisionId: id,
                projectId: cur.projectId,
                ...me,
                vote,
                createdAt: ts,
                updatedAt: ts,
              })
              .run();
          }
          recordVote(cur, actor, vote, existing?.vote ?? null);
          return mustGet(id, actor);
        }),
      ),

    /** Withdraws `actor`'s vote on a `proposed` decision (no vote = no-op). Same errors as `setVote`. */
    clearVote: (id: string, actor?: Actor): Decision =>
      withTouch(actor, () =>
        ctx.mutate(() => {
          const cur = mustVotable(id);
          const existing = voteRowOf(id, voterOf(actor));
          if (!existing) return mustGet(id, actor);
          db.delete(decisionVotes).where(eq(decisionVotes.id, existing.id)).run();
          recordVote(cur, actor, null, existing.vote);
          return mustGet(id, actor);
        }),
      ),

    /** Every vote on the decision, oldest first; NotFoundError for an unknown decision. */
    votersOf(id: string): DecisionVoter[] {
      if (!rowOf(id)) throw new NotFoundError('Decision', id);
      return db
        .select({
          voterKind: decisionVotes.voterKind,
          voterId: decisionVotes.voterId,
          voterName: decisionVotes.voterName,
          vote: decisionVotes.vote,
          createdAt: decisionVotes.createdAt,
          updatedAt: decisionVotes.updatedAt,
        })
        .from(decisionVotes)
        .where(eq(decisionVotes.decisionId, id))
        .orderBy(asc(decisionVotes.createdAt), asc(decisionVotes.id))
        .all();
    },

    /** `ADR-<number>` of the project -> its id; NotFoundError `Decision not found: ADR-<number>` otherwise. */
    idByNumber: (projectId: string, number: number): string => mustGetIdByNumber(projectId, number),

    /**
     * Text edits (not on an accepted decision: ConflictError, supersede it instead) and the human's verdict: `status` accepted / rejected only from `proposed` (else
     * ConflictError); accepting a decision with `supersedesId` supersedes that one (ConflictError when it is no
     * longer accepted). A no-op writes no activity and emits nothing.
     */
    update: (id: string, input: UpdateDecisionInput, actor?: Actor) =>
      withTouch(actor, () => updateIn(id, input, actor)),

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
