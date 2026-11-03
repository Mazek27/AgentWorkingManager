import {
  type AddCommentInput,
  COMMENT_EXCERPT_MAX,
  COMMENTS_IN_DETAIL,
  COMMENTS_PAGE_DEFAULT,
  type Comment,
  type CommentsPage,
  type EditCommentInput,
  type ListCommentsQuery,
  type Mentionable,
  type MentionRef,
  parseMentions,
} from '@awm/shared';
import { and, asc, count, desc, eq, inArray, isNull, lt, or, type SQL, sql } from 'drizzle-orm';
import { agents, commentMentions, projects, taskComments, tasks, users } from '../db/schema.js';
import { ConflictError, NotFoundError } from '../errors.js';
import { newId, now } from '../util.js';
import type { AccessService } from './access.js';
import type { ActivityService } from './activity.js';
import type { AgentsService } from './agents.js';
import { type Actor, isAgentActor, type ServiceContext } from './context.js';
import type { MessagesService } from './messages.js';
import { type ReactionsService, type ReactionViewer, viewerOf } from './reactions.js';
import { currentUser } from './request-user.js';
import { authorOf, mustGetLiveTaskRef } from './task-queries.js';

export type CommentsService = ReturnType<typeof createCommentsService>;

/** Max chars of the comment excerpt in the direct message to a mentioned agent. */
export const COMMENT_DM_EXCERPT_MAX = 500;
/** Max chars of the whole mention DM (the messages limit). */
export const COMMENT_DM_TEXT_MAX = 2000;

type CommentRow = typeof taskComments.$inferSelect;

/** Whitespace collapsed to single spaces, cut to `max` chars (`…` at the end when cut). */
export const commentExcerpt = (body: string, max = COMMENT_EXCERPT_MAX): string => {
  const flat = body.replace(/\s+/g, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
};

/**
 * The DM text a mentioned agent receives (CONTRACT "Comments"), at most COMMENT_DM_TEXT_MAX chars. `threadId` = the
 * thread root to reply to (the comment itself, or its parent for a reply).
 */
export const mentionMessageText = (
  author: string,
  taskId: string,
  title: string,
  body: string,
  threadId: string,
): string => {
  const text =
    `You were mentioned by ${author} in a comment on task #${taskId} "${title}": ` +
    `${commentExcerpt(body, COMMENT_DM_EXCERPT_MAX)}. ` +
    `Reply with add_comment (taskId ${taskId}, replyTo ${threadId}); list_comments shows the thread.`;
  return text.length > COMMENT_DM_TEXT_MAX ? `${text.slice(0, COMMENT_DM_TEXT_MAX - 1)}…` : text;
};

// rowid breaks ties between comments written in the same millisecond.
const rowid = sql<number>`${taskComments}.rowid`;
const newestFirst = [desc(taskComments.createdAt), desc(rowid)];
const notDeleted = isNull(taskComments.deletedAt);

/**
 * Task comments (CONTRACT "Comments"): a flat discussion thread per task, by agents and humans, with `@mentions` of
 * users and agents. Every write runs in one `ctx.mutate`, records `comment.*` activity (the notification router turns
 * `comment.mentioned` into `mentioned` notifications for the mentioned users), sends each newly mentioned agent a
 * direct message and emits one `comment.changed`. Comments never bump `tasks.updatedAt`.
 */
export function createCommentsService(
  ctx: ServiceContext,
  deps: {
    activity: ActivityService;
    agents: AgentsService;
    messages: MessagesService;
    /** Restricts mentionable users to those who can see the project (CONTRACT "Project access"). */
    access?: Pick<AccessService, 'userCanSee'>;
    reactions: ReactionsService;
  },
) {
  const { db } = ctx;

  /** Mention refs per comment id, in insertion (= parse) order. */
  const mentionsOf = (commentIds: string[]): Map<string, MentionRef[]> => {
    const map = new Map<string, MentionRef[]>();
    if (commentIds.length === 0) return map;
    const rows = db
      .select({
        commentId: commentMentions.commentId,
        kind: commentMentions.targetKind,
        id: commentMentions.targetId,
        name: commentMentions.targetName,
      })
      .from(commentMentions)
      .where(inArray(commentMentions.commentId, commentIds))
      .orderBy(asc(sql`${commentMentions}.rowid`))
      .all();
    for (const { commentId, ...ref } of rows) {
      const list = map.get(commentId);
      if (list) list.push(ref);
      else map.set(commentId, [ref]);
    }
    return map;
  };

  const toComments = (rows: CommentRow[], viewer: ReactionViewer = viewerOf()): Comment[] => {
    const live = rows.filter((r) => !r.deletedAt).map((r) => r.id);
    const byId = mentionsOf(live);
    const reactionsById = deps.reactions.summaries('comment', live, viewer);
    return rows.map((r) => ({
      ...r,
      mentions: r.deletedAt ? [] : (byId.get(r.id) ?? []),
      reactions: r.deletedAt ? [] : (reactionsById.get(r.id) ?? []),
    }));
  };

  const page = (where: SQL, limit: number, viewer?: ReactionViewer): Comment[] =>
    toComments(
      db
        .select()
        .from(taskComments)
        .where(where)
        .orderBy(...newestFirst)
        .limit(limit)
        .all(),
      viewer,
    );

  const totalOf = (taskId: string): number =>
    db
      .select({ n: count() })
      .from(taskComments)
      .where(and(eq(taskComments.taskId, taskId), notDeleted))
      .get()?.n ?? 0;

  /** Comments after `commentId` in newest-first order (the `beforeId` cursor); the cursor must be a comment of the task. */
  const olderThan = (taskId: string, commentId: string): SQL => {
    const cursor = db
      .select({ createdAt: taskComments.createdAt, rowid })
      .from(taskComments)
      .where(and(eq(taskComments.id, commentId), eq(taskComments.taskId, taskId)))
      .get();
    if (!cursor) throw new NotFoundError('Comment', commentId);
    return or(
      lt(taskComments.createdAt, cursor.createdAt),
      and(eq(taskComments.createdAt, cursor.createdAt), lt(rowid, cursor.rowid)),
    )!;
  };

  const mustGetRow = (commentId: string): CommentRow => {
    const row = db.select().from(taskComments).where(eq(taskComments.id, commentId)).get();
    if (!row) throw new NotFoundError('Comment', commentId);
    return row;
  };

  /** Active users (who can see the project) plus the project's agents that were not removed. */
  const candidatesOf = (projectId: string): MentionRef[] => {
    const userRefs = db
      .select({ id: users.id, name: users.name })
      .from(users)
      .where(isNull(users.deactivatedAt))
      .all()
      .filter((u) => !deps.access || deps.access.userCanSee(u.id, projectId))
      .map((u) => ({ kind: 'user' as const, id: u.id, name: u.name }));
    const agentRefs = db
      .select({ id: agents.id, name: agents.name })
      .from(agents)
      .where(and(eq(agents.projectId, projectId), isNull(agents.removedAt)))
      .all()
      .map((a) => ({ kind: 'agent' as const, id: a.id, name: a.name }));
    return [...userRefs, ...agentRefs];
  };

  /** The author's own mention ref (dropped from the mentions: no self-notification). */
  const isAuthor = (ref: MentionRef, author: Pick<CommentRow, 'agentId' | 'userId'>): boolean =>
    author.agentId
      ? ref.kind === 'agent' && ref.id === author.agentId
      : ref.kind === 'user' && ref.id === author.userId;

  /** Whether `actor` wrote `row`: the same agent, or a human with the same named user (both null = anonymous owner). */
  const actorIsAuthor = (row: CommentRow, actor: Actor): boolean => {
    if (isAgentActor(actor)) return !!actor?.agentId && row.agentId === actor.agentId;
    return row.agentId === null && row.userId === (currentUser()?.id ?? null);
  };

  /**
   * Stores new mentions of a comment, records `comment.mentioned` and DMs each mentioned agent (inside mutate).
   * The DM sender is the commenting agent (a human or an agent of another project = null sender).
   */
  const notifyMentions = (
    task: { id: string; projectId: string; title: string },
    row: CommentRow,
    fresh: MentionRef[],
  ) => {
    if (fresh.length === 0) return;
    const at = now();
    db.insert(commentMentions)
      .values(
        fresh.map((m) => ({
          commentId: row.id,
          targetKind: m.kind,
          targetId: m.id,
          targetName: m.name,
          taskId: task.id,
          createdAt: at,
        })),
      )
      .onConflictDoNothing()
      .run();
    deps.activity.record({
      projectId: task.projectId,
      taskId: task.id,
      agentId: row.agentId,
      type: 'comment.mentioned',
      payload: { commentId: row.id, excerpt: commentExcerpt(row.body), mentions: fresh },
    });
    const author = row.agentName ?? row.userName ?? 'a human';
    const senderAgentId = row.agentId
      ? db.select({ projectId: agents.projectId }).from(agents).where(eq(agents.id, row.agentId)).get()?.projectId ===
        task.projectId
        ? row.agentId
        : null
      : null;
    const text = mentionMessageText(author, task.id, task.title, row.body, row.parentCommentId ?? row.id);
    for (const m of fresh) {
      if (m.kind !== 'agent' || m.id === row.agentId) continue;
      deps.messages.post(
        { projectId: task.projectId, toAgentId: m.id, text },
        senderAgentId ? { agentId: senderAgentId } : undefined,
      );
    }
  };

  /** The live task of a comment (id, project, title); NotFoundError with the restore hint when it is trashed. */
  const liveTaskOf = (taskId: string) => {
    const ref = mustGetLiveTaskRef(db, taskId);
    const title = db.select({ title: tasks.title }).from(tasks).where(eq(tasks.id, taskId)).get()?.title ?? '';
    return { ...ref, title };
  };

  /**
   * The parent of a reply: a live top-level comment of the same task. NotFoundError for an unknown id, ConflictError
   * for a comment of another task, a reply (one level only) or a deleted comment.
   */
  const replyParentOf = (taskId: string, parentId: string): string => {
    const parent = db.select().from(taskComments).where(eq(taskComments.id, parentId)).get();
    if (!parent) throw new NotFoundError('Comment', parentId);
    if (parent.taskId !== taskId) throw new ConflictError('replyTo must be a comment of the same task');
    if (parent.parentCommentId) {
      throw new ConflictError(`Comment ${parentId} is a reply; reply to its thread ${parent.parentCommentId} instead`);
    }
    if (parent.deletedAt) throw new ConflictError('Cannot reply to a deleted comment');
    return parent.id;
  };

  const touch = (actor: Actor) => {
    if (actor?.agentId) deps.agents.touch(actor.agentId);
  };

  return {
    /**
     * Adds a comment to a live task (NotFoundError with the restore hint for a trashed one), resolves its mentions
     * (the author itself dropped), records `comment.added` (+ `comment.mentioned` when it mentions anyone), DMs the
     * mentioned agents and emits `comment.changed`. `unresolved` = `@tokens` that matched nobody.
     */
    add(taskId: string, input: AddCommentInput, actor?: Actor): { comment: Comment; unresolved: string[] } {
      const result = ctx.mutate(() => {
        const task = liveTaskOf(taskId);
        const parentCommentId = input.parentCommentId ? replyParentOf(task.id, input.parentCommentId) : null;
        const row = db
          .insert(taskComments)
          .values({
            id: newId(),
            taskId: task.id,
            body: input.body,
            ...authorOf(db, actor),
            createdAt: now(),
            editedAt: null,
            deletedAt: null,
            parentCommentId,
          })
          .returning()
          .get();
        const parsed = parseMentions(row.body, candidatesOf(task.projectId));
        const mentions = parsed.mentions.filter((m) => !isAuthor(m, row));
        deps.activity.record({
          projectId: task.projectId,
          taskId: task.id,
          agentId: row.agentId,
          type: 'comment.added',
          payload: {
            commentId: row.id,
            excerpt: commentExcerpt(row.body),
            mentions,
            ...(parentCommentId ? { parentCommentId } : {}),
          },
        });
        notifyMentions(task, row, mentions);
        ctx.emit({ type: 'comment.changed', projectId: task.projectId, taskId: task.id });
        return { comment: { ...row, mentions, reactions: [] }, unresolved: parsed.unresolved };
      });
      touch(actor);
      return result;
    },

    /**
     * Import path (CONTRACT "Export and import"): inserts `bodies` as comments of a live task in order, authored by
     * `actor` (the importer). No mention parsing, no `comment_mentions`, no `comment.*` activity, no DMs; emits one
     * `comment.changed`. Returns the number inserted. Runs inside the caller's `ctx.mutate` (nesting is fine).
     */
    importMany(taskId: string, bodies: string[], actor?: Actor): number {
      if (bodies.length === 0) return 0;
      return ctx.mutate(() => {
        const task = liveTaskOf(taskId);
        const author = authorOf(db, actor);
        const at = now();
        for (const body of bodies) {
          db.insert(taskComments)
            .values({ id: newId(), taskId: task.id, body, ...author, createdAt: at, editedAt: null, deletedAt: null })
            .run();
        }
        ctx.emit({ type: 'comment.changed', projectId: task.projectId, taskId: task.id });
        return bodies.length;
      });
    },

    /** One comment (a deleted one as its placeholder). NotFoundError for an unknown id. Read-only. */
    get(commentId: string): Comment {
      return toComments([mustGetRow(commentId)])[0]!;
    },

    /**
     * Comments of a live task, newest first, deleted ones as placeholders (`body` '', no mentions); `beforeId`
     * (exclusive) pages back. `total` counts the not-deleted comments. Read-only.
     */
    list(taskId: string, query: Partial<ListCommentsQuery> = {}, actor?: Actor): CommentsPage {
      mustGetLiveTaskRef(db, taskId);
      const comments = page(
        and(
          eq(taskComments.taskId, taskId),
          query.beforeId !== undefined ? olderThan(taskId, query.beforeId) : undefined,
        )!,
        query.limit ?? COMMENTS_PAGE_DEFAULT,
        viewerOf(actor),
      );
      return { comments, total: totalOf(taskId) };
    },

    /**
     * TaskDetail fields: the newest COMMENTS_IN_DETAIL not-deleted comments (oldest first) and their count.
     * No liveness check: the trash view shows a deleted task's comments.
     */
    forDetail(taskId: string): { comments: Comment[]; commentsTotal: number } {
      return {
        comments: page(and(eq(taskComments.taskId, taskId), notDeleted)!, COMMENTS_IN_DETAIL).reverse(),
        commentsTotal: totalOf(taskId),
      };
    },

    /**
     * Edits a comment (the author only; ConflictError otherwise, and for a deleted one). Sets `editedAt`, stores and
     * notifies only the mentions the new body adds (removed ones keep their rows), records `comment.edited` and emits
     * `comment.changed`. An unchanged body is a no-op.
     */
    edit(commentId: string, input: EditCommentInput, actor?: Actor): Comment {
      const comment = ctx.mutate(() => {
        const current = mustGetRow(commentId);
        const task = liveTaskOf(current.taskId);
        if (!actorIsAuthor(current, actor)) throw new ConflictError('Only the author can edit a comment');
        if (current.deletedAt) throw new ConflictError('Comment is deleted');
        if (current.body === input.body) return toComments([current], viewerOf(actor))[0]!;
        const row = db
          .update(taskComments)
          .set({ body: input.body, editedAt: now() })
          .where(eq(taskComments.id, commentId))
          .returning()
          .get()!;
        const known = new Set((mentionsOf([row.id]).get(row.id) ?? []).map((m) => `${m.kind}:${m.id}`));
        const addedMentions = parseMentions(row.body, candidatesOf(task.projectId)).mentions.filter(
          (m) => !isAuthor(m, row) && !known.has(`${m.kind}:${m.id}`),
        );
        deps.activity.record({
          projectId: task.projectId,
          taskId: task.id,
          agentId: row.agentId,
          type: 'comment.edited',
          payload: { commentId: row.id, excerpt: commentExcerpt(row.body), addedMentions },
        });
        notifyMentions(task, row, addedMentions);
        ctx.emit({ type: 'comment.changed', projectId: task.projectId, taskId: task.id });
        return toComments([row], viewerOf(actor))[0]!;
      });
      touch(actor);
      return comment;
    },

    /**
     * Soft-deletes a comment (`deletedAt`, `body` ''; its mention rows stay): the author, or a human admin
     * (`byAdmin` when it is not the author); ConflictError otherwise. Records `comment.deleted` and emits
     * `comment.changed`; an already deleted comment is a no-op.
     */
    remove(commentId: string, actor?: Actor): Comment {
      const comment = ctx.mutate(() => {
        const current = mustGetRow(commentId);
        const task = liveTaskOf(current.taskId);
        const own = actorIsAuthor(current, actor);
        // The anonymous local owner (no request user) counts as admin, like http/auth.ts and services/invites.ts.
        const user = currentUser();
        const admin = !isAgentActor(actor) && (user === null || user.role === 'admin');
        if (!own && !admin) throw new ConflictError('Only the author or an admin can delete a comment');
        if (current.deletedAt) return toComments([current], viewerOf(actor))[0]!;
        const row = db
          .update(taskComments)
          .set({ body: '', deletedAt: now() })
          .where(eq(taskComments.id, commentId))
          .returning()
          .get()!;
        deps.activity.record({
          projectId: task.projectId,
          taskId: task.id,
          agentId: actor?.agentId ?? null,
          type: 'comment.deleted',
          payload: { commentId: row.id, byAdmin: !own },
        });
        ctx.emit({ type: 'comment.changed', projectId: task.projectId, taskId: task.id });
        return toComments([row], viewerOf(actor))[0]!;
      });
      touch(actor);
      return comment;
    },

    /**
     * Who can be `@mentioned` in the project (composer suggestions): active users who can see it (detail = role),
     * then its agents that were not removed, live ones first (detail = role, or "stale"). NotFoundError for an
     * unknown project. Read-only.
     */
    mentionables(projectId: string): Mentionable[] {
      const project = db.select({ id: projects.id }).from(projects).where(eq(projects.id, projectId)).get();
      if (!project) throw new NotFoundError('Project', projectId);
      const userRefs: Mentionable[] = db
        .select({ id: users.id, name: users.name, role: users.role })
        .from(users)
        .where(isNull(users.deactivatedAt))
        .orderBy(asc(sql`lower(${users.name})`))
        .all()
        .filter((u) => !deps.access || deps.access.userCanSee(u.id, projectId))
        .map((u) => ({ kind: 'user', id: u.id, name: u.name, detail: u.role }));
      const agentRefs: Mentionable[] = db
        .select({ id: agents.id, name: agents.name, role: agents.role, staleAt: agents.staleAt })
        .from(agents)
        .where(and(eq(agents.projectId, projectId), isNull(agents.removedAt)))
        .orderBy(sql`${agents.staleAt} IS NOT NULL`, asc(sql`lower(${agents.name})`))
        .all()
        .map((a) => ({ kind: 'agent', id: a.id, name: a.name, detail: a.staleAt ? 'stale' : a.role }));
      return [...userRefs, ...agentRefs];
    },
  };
}
