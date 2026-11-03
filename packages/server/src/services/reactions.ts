import {
  REACTION_EMOJIS,
  REACTION_NAMES_MAX,
  type ReactionEmoji,
  type ReactionSummary,
  type ReactionTargetKind,
  type ReactResult,
} from '@awm/shared';
import { and, asc, eq, inArray, isNull, sql } from 'drizzle-orm';
import { agents, messages, reactions, taskComments } from '../db/schema.js';
import { ConflictError, NotFoundError } from '../errors.js';
import { newId, now } from '../util.js';
import type { ActivityService } from './activity.js';
import type { AgentsService } from './agents.js';
import { type Actor, isAgentActor, type ServiceContext } from './context.js';
import { currentUser } from './request-user.js';
import { mustGetLiveTaskRef } from './task-queries.js';

export type ReactionsService = ReturnType<typeof createReactionsService>;

/** Whose reactions count as `mine`: an agent, or a human user (`userId` null = the anonymous local owner). */
export type ReactionViewer = { agentId: string } | { agentId?: undefined; userId: string | null };

/** The viewer of a read: the actor's agent, else the request's user. */
export const viewerOf = (actor?: Actor): ReactionViewer =>
  actor?.agentId ? { agentId: actor.agentId } : { userId: currentUser()?.id ?? null };

type ReactionRow = typeof reactions.$inferSelect;

const isMine = (row: ReactionRow, viewer: ReactionViewer): boolean =>
  viewer.agentId !== undefined ? row.agentId === viewer.agentId : row.agentId === null && row.userId === viewer.userId;

/** Per-emoji summaries of one target's rows (oldest first), in REACTION_EMOJIS order. */
function summarize(rows: ReactionRow[], viewer: ReactionViewer): ReactionSummary[] {
  const out: ReactionSummary[] = [];
  for (const emoji of REACTION_EMOJIS) {
    const mine = rows.filter((r) => r.emoji === emoji);
    if (mine.length === 0) continue;
    out.push({
      emoji,
      count: mine.length,
      mine: mine.some((r) => isMine(r, viewer)),
      by: mine.slice(0, REACTION_NAMES_MAX).map((r) => r.name ?? 'You'),
    });
  }
  return out;
}

/**
 * Emoji reactions on comments and messages (CONTRACT "Reactions"). A toggle adds the actor's reaction or removes it,
 * records `reaction.toggled` and emits `comment.changed` (comment) or `message.changed` (message) in one `ctx.mutate`.
 */
export function createReactionsService(
  ctx: ServiceContext,
  deps: { activity: ActivityService; agents: AgentsService },
) {
  const { db } = ctx;

  /** Project and task of a reaction target; NotFoundError when it is gone, ConflictError when it is deleted. */
  const targetOf = (
    kind: ReactionTargetKind,
    id: string,
    actor: Actor,
  ): { projectId: string; taskId: string | null } => {
    if (kind === 'comment') {
      const row = db
        .select({ taskId: taskComments.taskId, deletedAt: taskComments.deletedAt })
        .from(taskComments)
        .where(eq(taskComments.id, id))
        .get();
      if (!row) throw new NotFoundError('Comment', id);
      const task = mustGetLiveTaskRef(db, row.taskId);
      if (row.deletedAt) throw new ConflictError('Comment is deleted');
      if (actor?.agentId) deps.agents.assertInProject(actor.agentId, task.projectId);
      return { projectId: task.projectId, taskId: task.id };
    }
    const row = db
      .select({ projectId: messages.projectId, fromAgentId: messages.fromAgentId, toAgentId: messages.toAgentId })
      .from(messages)
      .where(eq(messages.id, id))
      .get();
    if (!row) throw new NotFoundError('Message', id);
    if (actor?.agentId) {
      deps.agents.assertInProject(actor.agentId, row.projectId);
      // An agent sees broadcasts and its own direct messages only (CONTRACT "Messages").
      const visible = row.toAgentId === null || row.toAgentId === actor.agentId || row.fromAgentId === actor.agentId;
      if (!visible) throw new NotFoundError('Message', id);
    }
    return { projectId: row.projectId, taskId: null };
  };

  const rowsOf = (kind: ReactionTargetKind, ids: string[]): ReactionRow[] =>
    ids.length === 0
      ? []
      : db
          .select()
          .from(reactions)
          .where(and(eq(reactions.targetKind, kind), inArray(reactions.targetId, ids)))
          .orderBy(asc(reactions.createdAt), asc(sql`${reactions}.rowid`))
          .all();

  return {
    /** Summaries per target id (targets without reactions map to []). Read-only. */
    summaries(kind: ReactionTargetKind, ids: string[], viewer: ReactionViewer): Map<string, ReactionSummary[]> {
      const byTarget = new Map<string, ReactionRow[]>();
      for (const row of rowsOf(kind, [...new Set(ids)])) {
        const list = byTarget.get(row.targetId);
        if (list) list.push(row);
        else byTarget.set(row.targetId, [row]);
      }
      const out = new Map<string, ReactionSummary[]>();
      for (const id of ids) out.set(id, summarize(byTarget.get(id) ?? [], viewer));
      return out;
    },

    /**
     * Adds the actor's `emoji` reaction to a comment or message, or removes it when it is there. An agent must belong
     * to the target's project (and see the message). Comments of a trashed task: NotFoundError; deleted comments:
     * ConflictError.
     */
    toggle(kind: ReactionTargetKind, targetId: string, emoji: ReactionEmoji, actor?: Actor): ReactResult {
      const result = ctx.mutate(() => {
        const target = targetOf(kind, targetId, actor);
        const agentId = actor?.agentId ?? null;
        if (!agentId && isAgentActor(actor)) throw new ConflictError('react needs your agentId');
        const user = agentId ? null : currentUser();
        const userId = user?.id ?? null;
        const authorWhere = and(
          eq(reactions.targetKind, kind),
          eq(reactions.targetId, targetId),
          eq(reactions.emoji, emoji),
          agentId ? eq(reactions.agentId, agentId) : isNull(reactions.agentId),
          agentId ? undefined : userId ? eq(reactions.userId, userId) : isNull(reactions.userId),
        );
        const existing = db.select({ id: reactions.id }).from(reactions).where(authorWhere).get();
        if (existing) {
          db.delete(reactions).where(eq(reactions.id, existing.id)).run();
        } else {
          const name = agentId
            ? (db.select({ name: agents.name }).from(agents).where(eq(agents.id, agentId)).get()?.name ?? null)
            : (user?.name ?? null);
          db.insert(reactions)
            .values({
              id: newId(),
              projectId: target.projectId,
              targetKind: kind,
              targetId,
              emoji,
              agentId,
              userId,
              name,
              createdAt: now(),
            })
            .run();
        }
        const added = !existing;
        deps.activity.record({
          projectId: target.projectId,
          taskId: target.taskId,
          agentId,
          type: 'reaction.toggled',
          payload: { targetKind: kind, targetId, emoji, added },
        });
        ctx.emit(
          kind === 'comment'
            ? { type: 'comment.changed', projectId: target.projectId, taskId: target.taskId! }
            : { type: 'message.changed', projectId: target.projectId },
        );
        const viewer: ReactionViewer = agentId ? { agentId } : { userId };
        return { targetKind: kind, targetId, emoji, added, reactions: summarize(rowsOf(kind, [targetId]), viewer) };
      });
      if (actor?.agentId) deps.agents.touch(actor.agentId);
      return result;
    },
  };
}
