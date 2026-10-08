import { PROJECT_NOTES_SHORT_MAX, shortenProjectNotes, type Agent, type Message, type ProjectNotes } from '@awm/shared';
import { agentState } from './agents';
import { timeAgo } from '@/lib/format';

/** Who last saved the notes; `updatedByName` is null when it was the UI. */
export function editorName(notes: Pick<ProjectNotes, 'updatedByName'>): string {
  return notes.updatedByName ?? 'you (UI)';
}

const num = (n: number) => n.toLocaleString('en-US');

/**
 * Footer line of the notes card: `v7 · edited by main · 3h ago`. Empty for notes that were never written
 * (`version` 0 / no `updatedAt`).
 */
export function notesMeta(
  notes: Pick<ProjectNotes, 'version' | 'updatedAt' | 'updatedByName'>,
  now: number = Date.now(),
): string {
  if (notes.version <= 0 || !notes.updatedAt) return '';
  return `v${notes.version} · edited by ${editorName(notes)} · ${timeAgo(notes.updatedAt, now)}`;
}

/**
 * `612 of the first 1,500 characters are shown to agents at registration` (the short form `register_agent`
 * returns is `shortenProjectNotes(text)`, cut at `PROJECT_NOTES_SHORT_MAX`). Empty for no notes.
 */
export function shownCharsLine(text: string | null | undefined): string {
  if (!text) return '';
  const shown = shortenProjectNotes(text).text.length;
  return `${num(shown)} of the first ${num(PROJECT_NOTES_SHORT_MAX)} characters are shown to agents at registration`;
}

/** Sender label of a message: the agent's name, or `You` for a message the human sent (`fromAgentId` null). */
export function messageSender(message: Pick<Message, 'fromAgentId' | 'fromName'>): string {
  if (message.fromAgentId === null) return 'You';
  return message.fromName ?? 'agent';
}

/** `to everyone` for a broadcast, `to <agent>` for a direct message. */
export function messageRecipient(message: Pick<Message, 'toAgentId' | 'toName'>): string {
  if (message.toAgentId === null) return 'to everyone';
  return `to ${message.toName ?? 'agent'}`;
}

/** True for a message the human sent from the UI (rendered as the own-message bubble). */
export function isOwnMessage(message: Pick<Message, 'fromAgentId'>): boolean {
  return message.fromAgentId === null;
}

/** Option label of the "To" select: the agent's name, suffixed `(not live)` unless the agent is live. */
export function recipientLabel(agent: Pick<Agent, 'name' | 'lastSeenAt' | 'staleAt'>, now: number = Date.now()): string {
  return agentState(agent, now) === 'live' ? agent.name : `${agent.name} (not live)`;
}

/** Live agents first, then the rest (each group in server order: newest seen first). */
export function recipientOrder<T extends Pick<Agent, 'lastSeenAt' | 'staleAt'>>(
  agents: readonly T[],
  now: number = Date.now(),
): T[] {
  const live = agents.filter((a) => agentState(a, now) === 'live');
  return [...live, ...agents.filter((a) => !live.includes(a))];
}
