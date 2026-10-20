import {
  type Agent,
  type Message,
  PROJECT_NOTES_SHORT_MAX,
  type ProjectNotes,
  shortenNotesAndDecisions,
} from '@awm/shared';
import { agentState } from '@/lib/agents/agents';
import { timeAgo } from '@/lib/format';

/** Who last saved the notes; `updatedByName` is null when it was the UI. */
export function editorName(notes: Pick<ProjectNotes, 'updatedByName'>): string {
  return notes.updatedByName ?? 'you (UI)';
}

const num = (n: number) => n.toLocaleString('en-US');

/**
 * Header meta of the notes card: `{ version: 'v7', edited: 'edited 3h ago by main' }`. Null for notes that were
 * never written (`version` 0 / no `updatedAt`).
 */
export function notesMeta(
  notes: Pick<ProjectNotes, 'version' | 'updatedAt' | 'updatedByName'>,
  now: number = Date.now(),
): { version: string; edited: string } | null {
  if (notes.version <= 0 || !notes.updatedAt) return null;
  return { version: `v${notes.version}`, edited: `edited ${timeAgo(notes.updatedAt, now)} by ${editorName(notes)}` };
}

/**
 * What `register_agent` shows of `text`: the notes share PROJECT_NOTES_SHORT_MAX with the accepted decisions
 * (`lines`, see `acceptedDecisionLines`), so the budget is what the decisions leave (shortenNotesAndDecisions,
 * the same function the server uses).
 */
export function notesRegisterCut(
  text: string | null | undefined,
  lines: readonly string[] = [],
): { shown: number; budget: number; truncated: boolean; shared: boolean } {
  const short = shortenNotesAndDecisions(text || null, [...lines]);
  const taken = short.decisions?.text.length ?? 0;
  return {
    shown: short.notes?.text.length ?? 0,
    budget: PROJECT_NOTES_SHORT_MAX - taken,
    truncated: short.notes?.truncated ?? false,
    shared: taken > 0,
  };
}

/**
 * `612 of the first 1,500 characters are shown to agents at registration`; with accepted decisions the budget is
 * shared: `612 of the first 1,015 characters ... (1,500 shared with the accepted decisions)`. Empty for no notes.
 */
export function shownCharsLine(text: string | null | undefined, lines: readonly string[] = []): string {
  if (!text) return '';
  const { shown, budget, shared } = notesRegisterCut(text, lines);
  const base = `${num(shown)} of the first ${num(budget)} characters are shown to agents at registration`;
  return shared ? `${base} (${num(PROJECT_NOTES_SHORT_MAX)} shared with the accepted decisions)` : base;
}

/**
 * Sender label of a message: the agent's name; for a message a human sent (`fromAgentId` null) their user name
 * (CONTRACT "Users"), or `You` when it was sent anonymously.
 */
export function messageSender(message: Pick<Message, 'fromAgentId' | 'fromName'>): string {
  if (message.fromAgentId === null) return message.fromName ?? 'You';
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
export function recipientLabel(
  agent: Pick<Agent, 'name' | 'lastSeenAt' | 'staleAt'>,
  now: number = Date.now(),
): string {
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
