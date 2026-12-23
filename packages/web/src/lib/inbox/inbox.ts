/**
 * Pure helpers of the Inbox (cross-project questions): answer composition, ordering, keyboard selection and
 * the indexes other views (Overview, Agents) build on the open-question list.
 */
import type { Question, TaskRef } from '@awm/shared';
import { shortId } from '@/lib/format';

/**
 * The single answer string `POST /api/questions/:id/answer` takes: the picked option alone, the free-text
 * note alone, or `"<option>\n\n<note>"` when both are given. Trimmed; '' when neither is set (= nothing to send).
 */
export function composeAnswer(option: string | null | undefined, note: string | null | undefined): string {
  const o = (option ?? '').trim();
  const n = (note ?? '').trim();
  if (o && n) return `${o}\n\n${n}`;
  return o || n;
}

type Timestamped = Pick<Question, 'id' | 'createdAt'> & Partial<Pick<Question, 'answeredAt'>>;

const ts = (iso: string | null | undefined): number => {
  const t = iso ? Date.parse(iso) : Number.NaN;
  return Number.isNaN(t) ? 0 : t;
};

/**
 * Newest first by `createdAt` (or by `answeredAt` for the Answered tab), ties by id; returns a new array.
 * Unparseable / missing timestamps sort last.
 */
export function sortQuestions<T extends Timestamped>(
  list: readonly T[],
  by: 'createdAt' | 'answeredAt' = 'createdAt',
): T[] {
  return [...list].sort((a, b) => ts(b[by]) - ts(a[by]) || a.id.localeCompare(b.id));
}

/** The last non-empty paragraph (blank-line separated block) of a task's notes, trimmed; '' when there is none. */
export function latestNoteParagraph(notes: string | null | undefined): string {
  if (!notes) return '';
  const blocks = notes
    .split(/\r?\n[ \t]*\r?\n/)
    .map((b) => b.trim())
    .filter((b) => b.length > 0);
  return blocks[blocks.length - 1] ?? '';
}

/** The newest note entry's body (trimmed) of a task, else its latest legacy notes paragraph; '' when there is neither. */
export function latestNoteText(task: {
  noteEntries: ReadonlyArray<{ body: string }>;
  notes: string | null | undefined;
}): string {
  return task.noteEntries.at(-1)?.body.trim() || latestNoteParagraph(task.notes);
}

/**
 * Id of the next (`dir` 1, default) or previous (`dir` -1) entry after `currentId`, wrapping around at either
 * end. With no current entry (null or not in the list) the first entry is next and the last is previous.
 * Null for an empty list. Entries may be ids or objects with an `id`.
 */
export function selectNext(
  list: ReadonlyArray<string | { id: string }>,
  currentId: string | null | undefined,
  dir: 1 | -1 = 1,
): string | null {
  if (list.length === 0) return null;
  const ids = list.map((e) => (typeof e === 'string' ? e : e.id));
  const i = currentId == null ? -1 : ids.indexOf(currentId);
  if (i === -1) return dir === 1 ? (ids[0] ?? null) : (ids[ids.length - 1] ?? null);
  return ids[(i + dir + ids.length) % ids.length] ?? null;
}

function groupBy<T, K>(list: readonly T[], keyOf: (item: T) => K | null): Map<K, T[]> {
  const map = new Map<K, T[]>();
  for (const item of list) {
    const key = keyOf(item);
    if (key === null) continue;
    const group = map.get(key);
    if (group) group.push(item);
    else map.set(key, [item]);
  }
  return map;
}

/** Questions grouped by `taskId`, each group newest first (so `[0]` is the task's latest question). */
export function questionsByTask<T extends Timestamped & Pick<Question, 'taskId'>>(
  list: readonly T[],
): Map<string, T[]> {
  return groupBy(sortQuestions(list), (q) => q.taskId);
}

/** The newest question of each task (`questionsByTask` reduced to its first entry). */
export function latestQuestionByTask<T extends Timestamped & Pick<Question, 'taskId'>>(
  list: readonly T[],
): Map<string, T> {
  return new Map([...questionsByTask(list)].map(([taskId, qs]) => [taskId, qs[0] as T]));
}

/**
 * Questions grouped by the asking agent (`askedByAgentId`), each group newest first; questions without a known
 * asker are left out.
 */
export function questionsByAgent<T extends Timestamped & Pick<Question, 'askedByAgentId'>>(
  list: readonly T[],
): Map<string, T[]> {
  return groupBy(sortQuestions(list), (q) => q.askedByAgentId);
}

/**
 * The option an answer was made from (`composeAnswer`: the option alone or `"<option>\n\n<note>"`), or null
 * for free text / no options / no answer. Shown as the picked option on the Answered tab.
 */
export function answeredOption(
  options: readonly string[] | null | undefined,
  answer: string | null | undefined,
): string | null {
  if (!options || !answer) return null;
  return options.find((o) => answer === o || answer.startsWith(`${o}\n\n`)) ?? null;
}

/** Label of the button that answers a provisional decision; mirrors the server's confirmed / overturned rule. */
export function provisionalButtonLabel(recommended: string | null, answer: string): 'Confirm' | 'Overturn' {
  return recommended && answeredOption([recommended], answer) !== null ? 'Confirm' : 'Overturn';
}

/** A question asked by a stale agent may no longer matter: the row says so (`answer may be moot`). */
export function answerMayBeMoot(askerState: string | null | undefined): boolean {
  return askerState === 'stale';
}

/** `blocks AWM-12, AWM-13` (a task without a key: `#<short id>`); '' when nothing waits for it. */
export function blocksText(blocks: readonly Pick<TaskRef, 'id' | 'key'>[]): string {
  return blocks.length > 0 ? `blocks ${blocks.map((t) => t.key ?? `#${shortId(t.id)}`).join(', ')}` : '';
}
