import { AGENT_LIVE_WINDOW_MS, type AgentRef, type Message } from '@awm/shared';
import { and, count, desc, eq, gt, isNotNull, isNull, lt, max, ne, or, type SQL } from 'drizzle-orm';
import type { Db } from '../db/index.js';
import { agents, messageCursors, messages } from '../db/schema.js';

// Read helpers shared by the messages and agents services (avoids a service dependency cycle).

/** Public columns of a message (`seq` is internal). */
export const messageColumns = {
  id: messages.id,
  projectId: messages.projectId,
  fromAgentId: messages.fromAgentId,
  fromUserId: messages.fromUserId,
  fromName: messages.fromName,
  toAgentId: messages.toAgentId,
  toName: messages.toName,
  text: messages.text,
  createdAt: messages.createdAt,
};

type AgentKey = { id: string; projectId: string };

/**
 * Messages an agent may read: same project, broadcast or addressed to it, and not sent by itself.
 * (Direct messages between other agents are visible only in the UI.)
 */
export function visibleTo(agent: AgentKey): SQL {
  return and(
    eq(messages.projectId, agent.projectId),
    or(isNull(messages.toAgentId), eq(messages.toAgentId, agent.id)),
    or(isNull(messages.fromAgentId), ne(messages.fromAgentId, agent.id)),
  )!;
}

/** Highest message seq the agent has read (0 when it never read). */
export function cursorOf(db: Db, agentId: string): number {
  return (
    db.select({ seq: messageCursors.lastReadSeq }).from(messageCursors).where(eq(messageCursors.agentId, agentId)).get()
      ?.seq ?? 0
  );
}

/**
 * Seeds the read cursor of a brand-new agent: messages of the project created before `beforeIso` count as read.
 * Inserts a row only when such a message exists (a missing row means 0). Call on first registration only.
 */
export function seedReadCursor(db: Db, agentId: string, projectId: string, beforeIso: string): void {
  const seq = db
    .select({ seq: max(messages.seq) })
    .from(messages)
    .where(and(eq(messages.projectId, projectId), lt(messages.createdAt, beforeIso)))
    .get()?.seq;
  if (seq == null) return;
  db.insert(messageCursors).values({ agentId, lastReadSeq: seq }).onConflictDoNothing().run();
}

/** Condition for the agent's unread messages (visible and newer than its cursor). */
export function unreadOf(db: Db, agent: AgentKey): SQL {
  return and(visibleTo(agent), gt(messages.seq, cursorOf(db, agent.id)))!;
}

export function unreadCountFor(db: Db, agent: AgentKey): number {
  return db.select({ n: count() }).from(messages).where(unreadOf(db, agent)).get()?.n ?? 0;
}

/** Messages that need the agent: addressed to it, or sent by a human (broadcast or not). */
export function directOf(agent: AgentKey): SQL {
  return or(eq(messages.toAgentId, agent.id), isNull(messages.fromAgentId))!;
}

/** Agent broadcasts: from an agent, to nobody. */
export function broadcastOf(): SQL {
  return and(isNotNull(messages.fromAgentId), isNull(messages.toAgentId))!;
}

/** Unread messages of the agent matching `extra`: count and newest. */
function unreadSlice(db: Db, agent: AgentKey, extra: SQL) {
  const where = and(unreadOf(db, agent), extra);
  return {
    count: db.select({ n: count() }).from(messages).where(where).get()?.n ?? 0,
    latest: db.select(messageColumns).from(messages).where(where).orderBy(desc(messages.seq)).limit(1).get() ?? null,
  };
}

export const unreadDirectFor = (db: Db, agent: AgentKey) => unreadSlice(db, agent, directOf(agent));
export const unreadBroadcastFor = (db: Db, agent: AgentKey) => unreadSlice(db, agent, broadcastOf());
export const unreadHumanCountFor = (db: Db, agent: AgentKey) =>
  unreadSlice(db, agent, isNull(messages.fromAgentId)).count;

/** Seq of the agent's oldest unread direct message, or undefined. */
export function oldestUnreadDirectSeq(db: Db, agent: AgentKey): number | undefined {
  return db
    .select({ seq: messages.seq })
    .from(messages)
    .where(and(unreadOf(db, agent), directOf(agent)))
    .orderBy(messages.seq)
    .limit(1)
    .get()?.seq;
}

/** Newest unread message of the agent, or null. */
export function latestUnreadFor(db: Db, agent: AgentKey): Message | null {
  return (
    db.select(messageColumns).from(messages).where(unreadOf(db, agent)).orderBy(desc(messages.seq)).limit(1).get() ??
    null
  );
}

/**
 * Agents of the project seen within AGENT_LIVE_WINDOW_MS and not marked stale or removed (CONTRACT "Agent
 * cleanup"), except `exceptId`; newest-seen first.
 */
export function liveAgentsOf(db: Db, projectId: string, exceptId: string, nowMs: number = Date.now()): AgentRef[] {
  const since = new Date(nowMs - AGENT_LIVE_WINDOW_MS).toISOString();
  return db
    .select({ id: agents.id, name: agents.name })
    .from(agents)
    .where(
      and(
        eq(agents.projectId, projectId),
        ne(agents.id, exceptId),
        isNull(agents.staleAt),
        isNull(agents.removedAt),
        gt(agents.lastSeenAt, since),
      ),
    )
    .orderBy(desc(agents.lastSeenAt))
    .all();
}
