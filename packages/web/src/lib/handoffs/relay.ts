import type { TaskHandoff, TaskHandoffEvent } from '@awm/shared';

/** The part of a handoff the relay compares. */
export type RelayHandoff = Pick<TaskHandoff, 'changed' | 'remaining' | 'followUps' | 'ownerActions'>;

/** The open work of a handoff as list lines: `remaining`, follow-up titles and owner actions. */
function openText(h: RelayHandoff): string {
  return [h.remaining, ...(h.followUps ?? []).map((f) => f.title), ...(h.ownerActions ?? []).map((o) => o.text)].join(
    '\n',
  );
}

/** One list line without its marker (`-`, `*`, `+`, `1.`, `[ ]` / `[x]`), lower-cased, whitespace collapsed. */
export function normaliseLine(line: string): string {
  return line
    .trim()
    .replace(/^(?:[-*+]|\d+[.)])\s+/, '')
    .replace(/^\[[ xX]\]\s+/, '')
    .replace(/\s+/g, ' ')
    .toLowerCase();
}

/** The non-empty lines of a handoff text as `{text, key}` (`text` trimmed for display, `key` normalised). */
export function listItems(text: string): { text: string; key: string }[] {
  const items: { text: string; key: string }[] = [];
  for (const line of text.split(/\r?\n/)) {
    const key = normaliseLine(line);
    if (key) items.push({ text: line.trim(), key });
  }
  return items;
}

export interface RelayStep {
  /** Open items of the earlier handoff that the next one picked up (among its open items, or named in its `changed`). */
  carriedOver: string[];
  /** Open items of the earlier handoff the next one mentions nowhere: approximate, by line match. */
  lost: string[];
}

/**
 * What went on from handoff `prev` to `next`: every open line of `prev` (`openText`) is carried over when its normalised
 * form equals an open line of `next` or occurs in the normalised text of `next.changed`, otherwise it is lost.
 * A heuristic (a reworded item counts as lost), so the UI marks it as approximate.
 */
export function relayStep(prev: RelayHandoff, next: RelayHandoff): RelayStep {
  const remainingKeys = new Set(listItems(openText(next)).map((i) => i.key));
  const changedText = listItems(next.changed)
    .map((i) => i.key)
    .join('\n');
  const carriedOver: string[] = [];
  const lost: string[] = [];
  for (const item of listItems(openText(prev))) {
    (remainingKeys.has(item.key) || changedText.includes(item.key) ? carriedOver : lost).push(item.text);
  }
  return { carriedOver, lost };
}

/** The steps between consecutive handoffs (`handoffs.length - 1` of them, empty for fewer than two). */
export function relaySteps(handoffs: readonly RelayHandoff[]): RelayStep[] {
  const steps: RelayStep[] = [];
  for (let i = 1; i < handoffs.length; i++) steps.push(relayStep(handoffs[i - 1]!, handoffs[i]!));
  return steps;
}

/**
 * The claim / release events in the gaps of the relay: `result[i]` holds those up to handoff `i` (after `i - 1`), the
 * extra last entry those after the newest handoff (`handoffs.length + 1` entries). Both inputs are oldest first.
 */
export function relayGaps(
  handoffs: readonly Pick<TaskHandoff, 'createdAt'>[],
  events: readonly TaskHandoffEvent[],
): TaskHandoffEvent[][] {
  const gaps: TaskHandoffEvent[][] = Array.from({ length: handoffs.length + 1 }, () => []);
  for (const event of events) {
    const at = handoffs.findIndex((h) => Date.parse(event.createdAt) <= Date.parse(h.createdAt));
    gaps[at === -1 ? handoffs.length : at]!.push(event);
  }
  return gaps;
}
