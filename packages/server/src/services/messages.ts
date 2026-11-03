import {
  type InboxSummary,
  type MarkMessagesReadInput,
  type MarkMessagesReadResult,
  MESSAGE_RETENTION,
  type Message,
  type MessageBrief,
  type PostMessageInput,
  READ_MESSAGES_DEFAULT_LIMIT,
  READ_MESSAGES_KINDS,
  type ReadMessagesInput,
  type ReadMessagesKind,
  type ReadMessagesResult,
} from '@awm/shared';
import { and, count, desc, eq, gt, isNotNull, isNull, lt, notInArray, sql } from 'drizzle-orm';
import { z } from 'zod';
import { messageCursors, messages } from '../db/schema.js';
import { ConflictError, InvalidInputError, NotFoundError } from '../errors.js';
import { newId, now } from '../util.js';
import type { ActivityService } from './activity.js';
import type { AgentsService } from './agents.js';
import type { Actor, ServiceContext } from './context.js';
import {
  broadcastOf,
  cursorOf,
  directOf,
  latestUnreadFor,
  messageColumns,
  oldestUnreadDirectSeq,
  unreadBroadcastFor,
  unreadCountFor,
  unreadDirectFor,
  unreadHumanCountFor,
  visibleTo,
} from './message-queries.js';
import type { ProjectsService } from './projects.js';
import { type ReactionsService, viewerOf } from './reactions.js';
import { currentUser } from './request-user.js';

/** Activity payloads carry at most this many characters of the message text. */
export const MESSAGE_ACTIVITY_TEXT_MAX = 200;
/** Default number of messages `listForProject` returns. */
export const PROJECT_MESSAGES_DEFAULT_LIMIT = 50;

const DAY_MS = 24 * 60 * 60 * 1000;

const truncate = (text: string, max: number) => (text.length > max ? `${text.slice(0, max - 1)}…` : text);

export type { ReadMessagesResult };

/**
 * `read` paging cursor (opaque to clients: base64url JSON). `b`: the page returns only seq < b (the oldest seq of the
 * previous page). Unread mode (`u`) also carries `t`: the newest seq of the walk's first page, where the read cursor
 * moves once the walk reaches the oldest unread message. Optional `f` (page mode): the agent's read cursor when the
 * walk began, the floor of the window once the read cursor has moved; cursors without it use the live read cursor.
 * History mode (`s`, `since`) only `b`. Optional `k`: the `kind` filter of the walk (absent = all); a cursor reused
 * with another kind is rejected.
 */
const MessageCursorSchema = z.discriminatedUnion('m', [
  z.object({
    m: z.literal('u'),
    b: z.number().int().min(1),
    t: z.number().int().min(1),
    f: z.number().int().min(0).optional(),
    k: z.enum(READ_MESSAGES_KINDS).optional(),
  }),
  z.object({ m: z.literal('s'), b: z.number().int().min(1), k: z.enum(READ_MESSAGES_KINDS).optional() }),
]);
type MessageCursor = z.infer<typeof MessageCursorSchema>;

const encodeMessageCursor = (c: MessageCursor): string => Buffer.from(JSON.stringify(c), 'utf8').toString('base64url');

/** The cursor for `mode`; InvalidInputError (400) when it is malformed or of the other mode. */
function decodeMessageCursor(raw: string, mode: MessageCursor['m'], kind: ReadMessagesKind): MessageCursor {
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8'));
  } catch {
    parsed = undefined;
  }
  const cursor = MessageCursorSchema.safeParse(parsed);
  if (!cursor.success || cursor.data.m !== mode || (cursor.data.k ?? 'all') !== kind) {
    throw new InvalidInputError('Invalid cursor: pass the nextCursor of the previous page');
  }
  return cursor.data;
}

export type MessagesService = ReturnType<typeof createMessagesService>;

/**
 * Project messages (CONTRACT "Messages"): broadcasts (no recipient) or direct messages, from agents or the
 * human (UI = null sender). Agents read their unread messages through a per-agent cursor on `messages.seq`.
 * Posting records `message.posted` activity, emits `message.changed` and applies MESSAGE_RETENTION to the
 * project. Reads write only the cursor (no activity, no events).
 */
export function createMessagesService(
  ctx: ServiceContext,
  deps: { activity: ActivityService; agents: AgentsService; projects: ProjectsService; reactions: ReactionsService },
) {
  const { db } = ctx;

  /** Deletes the project's messages older than maxAgeDays and beyond the newest maxPerProject (inside mutate). */
  const prune = (projectId: string, nowMs: number = Date.now()) => {
    const cutoff = new Date(nowMs - MESSAGE_RETENTION.maxAgeDays * DAY_MS).toISOString();
    db.delete(messages)
      .where(and(eq(messages.projectId, projectId), lt(messages.createdAt, cutoff)))
      .run();
    const keep = db
      .select({ seq: messages.seq })
      .from(messages)
      .where(eq(messages.projectId, projectId))
      .orderBy(desc(messages.seq))
      .limit(MESSAGE_RETENTION.maxPerProject);
    db.delete(messages)
      .where(and(eq(messages.projectId, projectId), notInArray(messages.seq, keep)))
      .run();
  };

  /** Moves the agent's read cursor to `seq`, never backwards (inside mutate). */
  const moveReadCursor = (agentId: string, seq: number) => {
    db.insert(messageCursors)
      .values({ agentId, lastReadSeq: seq })
      .onConflictDoUpdate({
        target: messageCursors.agentId,
        set: { lastReadSeq: sql`max(${messageCursors.lastReadSeq}, excluded.last_read_seq)` },
      })
      .run();
  };

  return {
    /**
     * Posts a message. Sender = `actor.agentId ?? input.agentId` (none = a human: the request's named user, whose
     * name becomes `fromName`; CONTRACT "Users") and must belong to the project. `toAgentId` must be another agent of the same project (omitted = everyone).
     * `opts.systemName` posts as the server itself (no agent, no user; `fromName` = that name, e.g. "AWM").
     */
    post(input: PostMessageInput, actor?: Actor, opts: { systemName?: string } = {}): Message {
      const senderId = opts.systemName ? undefined : (actor?.agentId ?? input.agentId);
      const message = ctx.mutate(() => {
        const project = deps.projects.mustGet(input.projectId);
        const sender = senderId ? deps.agents.mustGet(senderId) : null;
        if (sender && sender.projectId !== project.id) {
          throw new ConflictError(`Agent ${sender.id} belongs to another project`);
        }
        const recipient = input.toAgentId ? deps.agents.mustGet(input.toAgentId) : null;
        if (recipient && recipient.projectId !== project.id) {
          throw new ConflictError(`Recipient ${recipient.id} belongs to another project`);
        }
        if (recipient && sender && recipient.id === sender.id) throw new ConflictError('Cannot message yourself');
        const human = sender || opts.systemName ? null : currentUser();
        const row = db
          .insert(messages)
          .values({
            id: newId(),
            projectId: project.id,
            fromAgentId: sender?.id ?? null,
            fromUserId: human?.id ?? null,
            fromName: sender?.name ?? human?.name ?? opts.systemName ?? null,
            toAgentId: recipient?.id ?? null,
            toName: recipient?.name ?? null,
            text: input.text,
            createdAt: now(),
          })
          .returning(messageColumns)
          .get();
        prune(project.id);
        deps.activity.record({
          projectId: project.id,
          agentId: sender?.id ?? null,
          type: 'message.posted',
          payload: {
            messageId: row.id,
            toAgentId: row.toAgentId,
            toName: row.toName,
            text: truncate(row.text, MESSAGE_ACTIVITY_TEXT_MAX),
          },
        });
        ctx.emit({ type: 'message.changed', projectId: project.id });
        return row;
      });
      if (senderId) deps.agents.touch(senderId);
      return message;
    },

    /**
     * One page of messages, oldest first: the newest `limit` of the window, `skipped` = the window's older rows (what
     * further pages return), `nextCursor` = the cursor for the next, older page (null when `skipped` is 0).
     * Without `since` (unread mode): window = visible messages after the agent's read cursor (and, with `cursor`,
     * older than the previous page). Only messages the caller received are marked read: the read cursor moves
     * (never backwards, MAX) only when a page reaches the oldest unread message (`skipped` 0), to the newest seq of
     * the walk's first page (`t` of the cursor, or this page's newest). A walk abandoned midway marks nothing (its
     * first page comes back next time); messages posted during a walk stay unread. With `since` (history mode):
     * window = visible messages created after it (and older than the previous page); the read cursor is never
     * touched. Opt-in `markRead` (unread mode only; with `since` InvalidInputError): `'page'` moves the read cursor
     * (MAX) to the walk's newest seq at once, so everything up to it counts as read even if the walk is abandoned,
     * and still returns `nextCursor` (carrying the starting read cursor as `f`) to page through the older ones;
     * `'all'` does the same but returns no `nextCursor` (`skipped` = older ones read without being returned).
     * Messages posted after the walk's newest seq stay unread. `kind` ("direct" | "broadcast" | "all", default all)
     * narrows the window in both modes; "broadcast" never moves the read cursor past an unread direct message. InvalidInputError for a malformed cursor or one of the
     * other mode; NotFoundError for unknown agents.
     */
    read(input: ReadMessagesInput): ReadMessagesResult {
      const limit = input.limit ?? READ_MESSAGES_DEFAULT_LIMIT;
      const mode = input.since ? 's' : 'u';
      const kind = input.kind ?? 'all';
      if (input.markRead && input.since) {
        throw new InvalidInputError('markRead applies to unread messages only (omit since)');
      }
      const result = ctx.mutate(() => {
        const agent = deps.agents.mustGet(input.agentId);
        const cursor = input.cursor === undefined ? undefined : decodeMessageCursor(input.cursor, mode, kind);
        const floor = cursor?.m === 'u' && cursor.f !== undefined ? cursor.f : cursorOf(db, agent.id);
        const where = and(
          visibleTo(agent),
          input.since ? gt(messages.createdAt, new Date(input.since).toISOString()) : gt(messages.seq, floor),
          cursor ? lt(messages.seq, cursor.b) : undefined,
          kind === 'direct' ? directOf(agent) : kind === 'broadcast' ? broadcastOf() : undefined,
        );
        const total = db.select({ n: count() }).from(messages).where(where).get()?.n ?? 0;
        const rows = db
          .select({ ...messageColumns, seq: messages.seq })
          .from(messages)
          .where(where)
          .orderBy(desc(messages.seq))
          .limit(limit)
          .all()
          .reverse();
        const skipped = total - rows.length;
        const oldest = rows[0]?.seq;
        // The newest seq of the walk: this page's newest on the first page, carried by the cursor on later pages.
        const top = cursor?.m === 'u' ? cursor.t : rows.at(-1)?.seq;
        let nextCursor: string | null = null;
        if (skipped > 0 && oldest !== undefined && top !== undefined && input.markRead !== 'all') {
          // A page-mode walk carries its floor on every later page (the read cursor has already moved past it).
          const keepFloor = input.markRead === 'page' || (cursor?.m === 'u' && cursor.f !== undefined);
          const k = kind === 'all' ? {} : { k: kind };
          nextCursor = encodeMessageCursor(
            mode === 'u'
              ? { m: 'u', b: oldest, t: top, ...(keepFloor ? { f: floor } : {}), ...k }
              : { m: 's', b: oldest, ...k },
          );
        }
        if (mode === 'u' && top !== undefined && (nextCursor === null || input.markRead)) {
          // A broadcast-only read must never mark an unread direct message read: stop short of the oldest one.
          const oldestDirect = kind === 'broadcast' ? oldestUnreadDirectSeq(db, agent) : undefined;
          const target = oldestDirect === undefined ? top : Math.min(top, oldestDirect - 1);
          if (target > 0) moveReadCursor(agent.id, target);
        }
        return {
          messages: rows.map(({ seq: _seq, projectId: _projectId, ...m }): MessageBrief => m),
          skipped,
          nextCursor,
        };
      });
      deps.agents.touch(input.agentId);
      return result;
    },

    /**
     * Marks the agent's messages read up to message `upTo` (must exist and be visible to the agent, else
     * NotFoundError) or, without it, up to the newest visible one. The read cursor never moves backwards.
     * `marked` = visible messages that were unread and are read now, `unread` = what is left. Writes only the cursor.
     */
    markRead(input: MarkMessagesReadInput): MarkMessagesReadResult {
      const result = ctx.mutate(() => {
        const agent = deps.agents.mustGet(input.agentId);
        const before = unreadCountFor(db, agent);
        let target: number | undefined;
        if (input.upTo) {
          target = db
            .select({ seq: messages.seq })
            .from(messages)
            .where(and(eq(messages.id, input.upTo), visibleTo(agent)))
            .get()?.seq;
          if (target === undefined) throw new NotFoundError('Message', input.upTo);
        } else {
          target = db
            .select({ seq: messages.seq })
            .from(messages)
            .where(visibleTo(agent))
            .orderBy(desc(messages.seq))
            .limit(1)
            .get()?.seq;
        }
        if (target !== undefined) moveReadCursor(agent.id, target);
        const unread = unreadCountFor(db, agent);
        return { marked: before - unread, unread };
      });
      deps.agents.touch(input.agentId);
      return result;
    },

    /**
     * Unread counts and newest unread messages (hooks): all, "direct" (to the agent or from a human), from humans,
     * and agent broadcasts. Marks nothing read. NotFoundError for unknown agents.
     */
    inbox(agentId: string): InboxSummary {
      const agent = deps.agents.mustGet(agentId);
      const direct = unreadDirectFor(db, agent);
      return {
        unread: unreadCountFor(db, agent),
        latest: latestUnreadFor(db, agent),
        unreadDirect: direct.count,
        unreadHuman: unreadHumanCountFor(db, agent),
        latestDirect: direct.latest,
        latestBroadcast: unreadBroadcastFor(db, agent).latest,
      };
    },

    unreadCount(agentId: string): number {
      return unreadCountFor(db, deps.agents.mustGet(agentId));
    },

    /**
     * All messages of the project (direct ones included), newest first, with their reactions (the request's user is the
     * viewer). NotFoundError for unknown projects.
     */
    listForProject(projectId: string, limit: number = PROJECT_MESSAGES_DEFAULT_LIMIT): Message[] {
      deps.projects.mustGet(projectId);
      const rows = db
        .select(messageColumns)
        .from(messages)
        .where(eq(messages.projectId, projectId))
        .orderBy(desc(messages.seq))
        .limit(limit)
        .all();
      const reactions = deps.reactions.summaries(
        'message',
        rows.map((m) => m.id),
        viewerOf(),
      );
      return rows.map((m) => ({ ...m, reactions: reactions.get(m.id) ?? [] }));
    },

    /** Applies the retention rules to a project at `nowMs` (also done on every post). Emits nothing. */
    pruneRetention(projectId: string, nowMs?: number): void {
      ctx.mutate(() => prune(projectId, nowMs));
    },

    /**
     * Retention sweep (leader loop): deletes agent broadcasts (from an agent, to nobody) older than
     * `olderThanDays` in every project. Human and direct messages stay. No activity, no bus event.
     */
    pruneAgentBroadcasts(olderThanDays: number, nowMs: number = Date.now()): { deleted: number } {
      const cutoff = new Date(nowMs - olderThanDays * DAY_MS).toISOString();
      return ctx.mutate(() => {
        const r = db
          .delete(messages)
          .where(and(isNotNull(messages.fromAgentId), isNull(messages.toAgentId), lt(messages.createdAt, cutoff)))
          .run();
        return { deleted: r.changes };
      });
    },
  };
}
