import { and, count, desc, eq, gt, lt, notInArray, sql } from 'drizzle-orm';
import {
  MESSAGE_RETENTION,
  READ_MESSAGES_DEFAULT_LIMIT,
  type InboxSummary,
  type Message,
  type MessageBrief,
  type PostMessageInput,
  type ReadMessagesInput,
} from '@awm/shared';
import { messageCursors, messages } from '../db/schema.js';
import { ConflictError } from '../errors.js';
import { newId, now } from '../util.js';
import type { ActivityService } from './activity.js';
import type { AgentsService } from './agents.js';
import type { Actor, ServiceContext } from './context.js';
import { cursorOf, latestUnreadFor, messageColumns, unreadCountFor, visibleTo } from './message-queries.js';
import type { ProjectsService } from './projects.js';
import { currentUser } from './request-user.js';

/** Activity payloads carry at most this many characters of the message text. */
export const MESSAGE_ACTIVITY_TEXT_MAX = 200;
/** Default number of messages `listForProject` returns. */
export const PROJECT_MESSAGES_DEFAULT_LIMIT = 50;

const DAY_MS = 24 * 60 * 60 * 1000;

const truncate = (text: string, max: number) => (text.length > max ? `${text.slice(0, max - 1)}…` : text);

export interface ReadMessagesResult {
  /** Oldest first. */
  messages: MessageBrief[];
  /** Matching messages older than the returned ones that were not returned (limit). */
  skipped: number;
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
  deps: { activity: ActivityService; agents: AgentsService; projects: ProjectsService },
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
     * Without `since`: the agent's unread messages (newest `limit`, returned oldest first); moves its cursor to
     * the newest one, past any skipped ones (the cursor never moves backwards). With `since`: visible messages
     * created after it, cursor untouched.
     */
    read(input: ReadMessagesInput): ReadMessagesResult {
      const limit = input.limit ?? READ_MESSAGES_DEFAULT_LIMIT;
      const result = ctx.mutate(() => {
        const agent = deps.agents.mustGet(input.agentId);
        const where = input.since
          ? and(visibleTo(agent), gt(messages.createdAt, new Date(input.since).toISOString()))
          : and(visibleTo(agent), gt(messages.seq, cursorOf(db, agent.id)));
        const total = db.select({ n: count() }).from(messages).where(where).get()?.n ?? 0;
        const rows = db
          .select({ ...messageColumns, seq: messages.seq })
          .from(messages)
          .where(where)
          .orderBy(desc(messages.seq))
          .limit(limit)
          .all()
          .reverse();
        const newest = rows.at(-1)?.seq;
        if (!input.since && newest !== undefined) {
          db.insert(messageCursors)
            .values({ agentId: agent.id, lastReadSeq: newest })
            .onConflictDoUpdate({
              target: messageCursors.agentId,
              set: { lastReadSeq: sql`max(${messageCursors.lastReadSeq}, excluded.last_read_seq)` },
            })
            .run();
        }
        return {
          messages: rows.map(({ seq: _seq, projectId: _projectId, ...m }) => m),
          skipped: total - rows.length,
        };
      });
      deps.agents.touch(input.agentId);
      return result;
    },

    /** Unread count and newest unread message (hooks); marks nothing read. NotFoundError for unknown agents. */
    inbox(agentId: string): InboxSummary {
      const agent = deps.agents.mustGet(agentId);
      return { unread: unreadCountFor(db, agent), latest: latestUnreadFor(db, agent) };
    },

    unreadCount(agentId: string): number {
      return unreadCountFor(db, deps.agents.mustGet(agentId));
    },

    /** All messages of the project (direct ones included), newest first. NotFoundError for unknown projects. */
    listForProject(projectId: string, limit: number = PROJECT_MESSAGES_DEFAULT_LIMIT): Message[] {
      deps.projects.mustGet(projectId);
      return db
        .select(messageColumns)
        .from(messages)
        .where(eq(messages.projectId, projectId))
        .orderBy(desc(messages.seq))
        .limit(limit)
        .all();
    },

    /** Applies the retention rules to a project at `nowMs` (also done on every post). Emits nothing. */
    pruneRetention(projectId: string, nowMs?: number): void {
      ctx.mutate(() => prune(projectId, nowMs));
    },
  };
}
