import type { Agent, Comment } from '@awm/shared';
import { agentState } from '@/lib/agents/agents';

/** One thread: a top-level comment and its replies (oldest first). `orphan`: a reply whose root is not loaded. */
export interface CommentThread {
  root: Comment;
  replies: Comment[];
  orphan: boolean;
}

/**
 * Groups comments (oldest first) into one-level threads in the order of their roots. A reply whose root is not in
 * the list (older page not loaded yet) becomes a thread of its own with `orphan: true`.
 */
export function threadComments(comments: Comment[]): CommentThread[] {
  const ids = new Set(comments.map((c) => c.id));
  const threads: CommentThread[] = [];
  const byRoot = new Map<string, CommentThread>();
  for (const c of comments) {
    const parent = c.parentCommentId;
    if (parent && ids.has(parent)) {
      byRoot.get(parent)?.replies.push(c);
      continue;
    }
    const thread: CommentThread = { root: c, replies: [], orphan: parent !== null };
    threads.push(thread);
    byRoot.set(c.id, thread);
  }
  return threads;
}

/** A mentioned agent that has not answered yet. */
export interface PendingReply {
  agentId: string;
  name: string;
}

/**
 * Agents mentioned in a thread that still owe an answer: mentioned (not deleted) in the root or a reply, live (not
 * stale, seen within the live window, not removed), and with no comment of their own on the task (`all`, any thread)
 * written after the mentioning comment. Order = first mention.
 */
export function pendingAgentReplies(
  thread: CommentThread,
  all: Comment[],
  agents: Pick<Agent, 'id' | 'name' | 'lastSeenAt' | 'staleAt' | 'removedAt'>[],
  now: number,
): PendingReply[] {
  const live = new Map(
    agents.filter((a) => !a.removedAt && agentState(a, now) === 'live').map((a) => [a.id, a] as const),
  );
  const out: PendingReply[] = [];
  const seen = new Set<string>();
  for (const c of [thread.root, ...thread.replies]) {
    if (c.deletedAt) continue;
    for (const m of c.mentions) {
      if (m.kind !== 'agent' || seen.has(m.id)) continue;
      const agent = live.get(m.id);
      if (!agent) continue;
      const answered = all.some((r) => r.agentId === m.id && !r.deletedAt && r.createdAt > c.createdAt);
      if (answered) continue;
      seen.add(m.id);
      out.push({ agentId: m.id, name: agent.name });
    }
  }
  return out;
}
