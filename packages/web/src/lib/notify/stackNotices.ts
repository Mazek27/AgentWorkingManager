import type { InAppNotification, NotifyKind } from '@awm/shared';
import type { BadgeTone } from '@/lib/common/tones';

/** One card of the in-app notification stack. */
export interface Notice {
  /** The notification id (dedupe + "mark read" key). */
  id: string;
  badge: string;
  tone: BadgeTone;
  title: string;
  text: string;
  action: { label: string; href: string };
}

/** Cards kept in the queue; the component renders fewer of them. */
export const STACK_MAX = 5;

const BADGES: Record<NotifyKind, { badge: string; tone: BadgeTone; action: string }> = {
  needsInput: { badge: 'Needs input', tone: 'purple', action: 'Answer' },
  blocked: { badge: 'Blocked', tone: 'red', action: 'Open task' },
  done: { badge: 'Done', tone: 'green', action: 'Open task' },
  inReview: { badge: 'In review', tone: 'amber', action: 'Review' },
  agentRegistered: { badge: 'New agent', tone: 'neutral', action: 'Open' },
  orphaned: { badge: 'Orphaned', tone: 'amber', action: 'Open task' },
  agentStale: { badge: 'Agent stale', tone: 'amber', action: 'Open' },
  statusChanged: { badge: 'Status', tone: 'neutral', action: 'Open task' },
  mentioned: { badge: 'Mention', tone: 'accent', action: 'Open' },
  due: { badge: 'Due', tone: 'amber', action: 'Open task' },
  projectDigest: { badge: 'Digest', tone: 'neutral', action: 'Open' },
};

export function noticeFromNotification(n: InAppNotification): Notice {
  const meta = BADGES[n.kind];
  return {
    id: n.id,
    badge: meta.badge,
    tone: meta.tone,
    title: n.title,
    text: n.body.split('\n')[0] ?? '',
    action: { label: meta.action, href: n.url },
  };
}

/**
 * The stack's notices from the live notification rows (the in-app feed the server already filtered by the user's
 * settings): unread only, rows in `hidden` (dismissed, not yet reflected by the feed) dropped, deduped by id, order kept
 * (newest first), at most `max`.
 */
export function stackNotices(
  rows: readonly InAppNotification[],
  { hidden, max = STACK_MAX }: { hidden?: ReadonlySet<string>; max?: number } = {},
): Notice[] {
  const seen = new Set<string>();
  const out: Notice[] = [];
  for (const row of rows) {
    if (row.readAt !== null || hidden?.has(row.id) || seen.has(row.id)) continue;
    seen.add(row.id);
    out.push(noticeFromNotification(row));
    if (out.length >= max) break;
  }
  return out;
}
