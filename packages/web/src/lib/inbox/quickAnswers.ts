/** Inline quick answers of an Inbox row (decision-inbox pattern) and the order rows fold away and open. */
import type { Question } from '@awm/shared';

/** Time the answered state (check + chosen label) stays visible before the row folds away. */
export const FOLD_DELAY_MS = 1100;

/**
 * The inline answers of an open question, all one click: kind `approval` -> Yes / No; else every option (the server
 * allows 6); no options (free text, info, blocker) -> none.
 */
export function quickAnswers(q: Pick<Question, 'kind' | 'options' | 'status'>): string[] {
  if (q.status !== 'open') return [];
  if (q.kind === 'approval') return ['Yes', 'No'];
  return (q.options ?? []).map((o) => o.trim()).filter((o) => o.length > 0);
}

/**
 * The row to open once `currentId` folds away: the next id in list order that is not folding / gone, else the
 * nearest previous one, else null. A `currentId` not in the list yields the first free id.
 */
export function nextAfterFold(
  ids: readonly string[],
  currentId: string | null | undefined,
  gone: ReadonlySet<string> | readonly string[] = [],
): string | null {
  const skip = new Set(gone);
  if (currentId) skip.add(currentId);
  const at = currentId ? ids.indexOf(currentId) : -1;
  for (let i = at + 1; i < ids.length; i++) {
    const id = ids[i];
    if (id !== undefined && !skip.has(id)) return id;
  }
  for (let i = at === -1 ? ids.length - 1 : at - 1; i >= 0; i--) {
    const id = ids[i];
    if (id !== undefined && !skip.has(id)) return id;
  }
  return null;
}

/** Header live-region text: "3 need your input" or "All caught up". */
export function needInputText(count: number): string {
  return count > 0 ? `${count} need your input` : 'All caught up';
}
