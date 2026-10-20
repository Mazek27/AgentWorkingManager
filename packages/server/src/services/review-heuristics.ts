/**
 * Pure heuristics for the board review: title normalisation and near-duplicate
 * detection (trigram Dice + token containment). No db access.
 */

/** Articles, prepositions and conjunctions only; verbs like add/fix/remove stay meaningful. */
export const TITLE_STOP_WORDS: ReadonlySet<string> = new Set([
  'a',
  'an',
  'the',
  'to',
  'of',
  'for',
  'in',
  'on',
  'at',
  'by',
  'from',
  'into',
  'with',
  'and',
  'or',
  'as',
  'is',
  'be',
]);

const PREFIX_RE =
  /^\s*(?:(?:feat|feature|fix|bug|chore|docs|refactor|test|tests|perf|build|ci|style|revert|proposal|review)(?:\([^)]*\))?!?\s*:\s*|#[\p{L}\p{N}_-]+\s*[:-]?\s*)+/u;

/** Lowercase, strip accents, drop `feat:` / `fix(x):` / `#id` / `proposal:` prefixes, punctuation and stop words. */
export function normaliseTitle(title: string): string {
  const s = title
    .toLowerCase()
    .replace(PREFIX_RE, '')
    .normalize('NFKD')
    .replace(/\p{M}+/gu, '')
    .replace(/[^\p{L}\p{N}]+/gu, ' ');
  return s
    .split(' ')
    .filter((t) => t && !TITLE_STOP_WORDS.has(t))
    .join(' ');
}

/** Normalised tokens of a title. */
export function titleTokens(title: string): string[] {
  const n = normaliseTitle(title);
  return n ? n.split(' ') : [];
}

function trigrams(normalised: string): Set<string> {
  const out = new Set<string>();
  if (!normalised) return out;
  const p = ` ${normalised} `;
  for (let i = 0; i + 3 <= p.length; i++) out.add(p.slice(i, i + 3));
  return out;
}

function containment(a: Set<string>, b: Set<string>): number {
  const [small, big] = a.size <= b.size ? [a, b] : [b, a];
  if (small.size < 3) return 0;
  let inter = 0;
  for (const t of small) if (big.has(t)) inter++;
  return inter / small.size;
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

interface Prepared {
  grams: Set<string>;
  tokens: Set<string>;
}

function prepare(title: string): Prepared {
  const tokens = titleTokens(title);
  return { grams: trigrams(tokens.join(' ')), tokens: new Set(tokens) };
}

function score(a: Prepared, b: Prepared, shared: number): number {
  if (a.grams.size === 0 || b.grams.size === 0) return 0;
  const dice = (2 * shared) / (a.grams.size + b.grams.size);
  return Math.max(dice, containment(a.tokens, b.tokens));
}

function sharedCount(a: Set<string>, b: Set<string>): number {
  const [small, big] = a.size <= b.size ? [a, b] : [b, a];
  let n = 0;
  for (const g of small) if (big.has(g)) n++;
  return n;
}

/** Similarity in [0,1]: max(trigram Dice, token-set containment when the shorter set has >= 3 tokens). */
export function titleSimilarity(a: string, b: string): number {
  const pa = prepare(a);
  const pb = prepare(b);
  return score(pa, pb, sharedCount(pa.grams, pb.grams));
}

export interface DuplicateItem {
  id: string;
  title: string;
  createdAt: string;
}

export interface DuplicatePair {
  taskId: string;
  otherTaskId: string;
  score: number;
}

/**
 * Near-duplicate pairs among the newest `maxTasks` items. Candidates come from an
 * inverted trigram index (no all-pairs scoring). Each pair appears once: `taskId` is
 * the newer item, `otherTaskId` the older. Sorted by score desc, then taskId, otherTaskId.
 */
export function findDuplicates(items: DuplicateItem[], threshold: number, maxTasks: number): DuplicatePair[] {
  const newest = [...items]
    .sort((x, y) => (x.createdAt === y.createdAt ? (x.id < y.id ? 1 : -1) : x.createdAt < y.createdAt ? 1 : -1))
    .slice(0, Math.max(0, maxTasks));

  const prepared: Prepared[] = [];
  const index = new Map<string, number[]>();
  const out: DuplicatePair[] = [];

  for (let i = 0; i < newest.length; i++) {
    const cur = prepare(newest[i]!.title);
    prepared.push(cur);
    if (cur.grams.size === 0) continue;
    // Items before i are newer (or equal); count shared trigrams per candidate.
    const counts = new Map<number, number>();
    for (const g of cur.grams) {
      const posting = index.get(g);
      if (!posting) continue;
      for (const j of posting) counts.set(j, (counts.get(j) ?? 0) + 1);
    }
    for (const [j, shared] of counts) {
      const s = score(prepared[j]!, cur, shared);
      if (s >= threshold) out.push({ taskId: newest[j]!.id, otherTaskId: newest[i]!.id, score: round2(s) });
    }
    for (const g of cur.grams) {
      const posting = index.get(g);
      if (posting) posting.push(i);
      else index.set(g, [i]);
    }
  }

  return out.sort(
    (a, b) =>
      b.score - a.score ||
      (a.taskId < b.taskId ? -1 : a.taskId > b.taskId ? 1 : 0) ||
      (a.otherTaskId < b.otherTaskId ? -1 : a.otherTaskId > b.otherTaskId ? 1 : 0),
  );
}
