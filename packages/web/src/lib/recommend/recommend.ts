import type { SearchHit, Status, TaskIndexEntry } from '@awm/shared';
import { splitMarks } from '@/lib/nav/search';

/**
 * Smart recommendation of similar tasks in the New task form: pure mapping of `GET /api/search?mode=hybrid&kinds=task`
 * hits to a top recommendation plus alternatives. No React, no fetching.
 */

/** Minimum words of the title before the search runs. */
export const RECOMMEND_MIN_WORDS = 3;
/** Debounce of the title before the search runs (ms). */
export const RECOMMEND_DEBOUNCE_MS = 400;
/** Alternatives kept next to the top recommendation. */
export const RECOMMEND_MAX_ALTERNATIVES = 4;

/**
 * Confidence bars (0..3) from the query cosine of a hybrid hit. Calibrated on the live bge-m3 cosines documented in
 * `services/search.ts` (top-50 candidates sit at 0.39-0.69): >= 0.65 = 3 (near duplicate), >= 0.55 = 2, >= 0.45 = 1,
 * below = 0 (dropped). A hit without a cosine (fts fallback, no vector yet) gets 1 bar: it matched words only.
 */
export const SIGNAL_THRESHOLDS = [0.45, 0.55, 0.65] as const;

export type Signal = 0 | 1 | 2 | 3;

export interface Recommendation {
  taskId: string;
  key: string | null;
  /** Task title without search marks. */
  label: string;
  /** One short phrase for the card, e.g. "Very close match (cosine 0.71)". */
  reason: string;
  signal: Signal;
  status: Status;
  milestoneId: string | null;
  labelIds: string[];
}

export interface Recommendations {
  top: Recommendation;
  alternatives: Recommendation[];
}

export function signalOf(cosine: number | null | undefined): Signal {
  if (cosine === null || cosine === undefined) return 1;
  const [low, mid, high] = SIGNAL_THRESHOLDS;
  if (cosine >= high) return 3;
  if (cosine >= mid) return 2;
  if (cosine >= low) return 1;
  return 0;
}

const SIGNAL_REASON: Record<Signal, string> = {
  0: 'Weak match',
  1: 'Some words in common',
  2: 'Similar topic',
  3: 'Very close match',
};

/** Number of words in a title (whitespace separated). */
export function wordCount(title: string): number {
  return title.trim() === '' ? 0 : title.trim().split(/\s+/).length;
}

/** The title is long enough to look for similar tasks. */
export function shouldRecommend(title: string): boolean {
  return wordCount(title) >= RECOMMEND_MIN_WORDS;
}

function plain(text: string): string {
  return splitMarks(text)
    .map((p) => p.text)
    .join('');
}

/**
 * Open (not done, not archived) tasks of `projectId` among the hits, best first, as a top recommendation and up to
 * {@link RECOMMEND_MAX_ALTERNATIVES} alternatives. `index` supplies milestone and labels; hits missing from it are
 * skipped. Null without a usable hit (the card renders nothing).
 */
export function recommend(
  hits: readonly SearchHit[],
  projectId: string,
  index: readonly TaskIndexEntry[],
): Recommendations | null {
  const byId = new Map(index.map((t) => [t.id, t]));
  const seen = new Set<string>();
  const out: Recommendation[] = [];
  for (const hit of hits) {
    if (hit.kind !== 'task' || hit.projectId !== projectId || !hit.taskId || hit.archived) continue;
    if (seen.has(hit.taskId)) continue;
    const entry = byId.get(hit.taskId);
    if (!entry || entry.status === 'done' || entry.archivedAt) continue;
    const signal = signalOf(hit.cosine);
    if (signal === 0) continue;
    seen.add(hit.taskId);
    out.push({
      taskId: hit.taskId,
      key: entry.key ?? hit.taskKey ?? null,
      label: plain(entry.title || hit.title),
      reason: hit.cosine == null ? SIGNAL_REASON[signal] : `${SIGNAL_REASON[signal]} (cosine ${hit.cosine.toFixed(2)})`,
      signal,
      status: entry.status,
      milestoneId: entry.milestoneId,
      labelIds: entry.labelIds,
    });
  }
  const [top, ...rest] = out;
  if (!top) return null;
  return { top, alternatives: rest.slice(0, RECOMMEND_MAX_ALTERNATIVES) };
}

/** `GET /api/search` URL for the form: hybrid, tasks of the project only. */
export function recommendUrl(q: string, projectId: string): string {
  return `/api/search?q=${encodeURIComponent(q.trim())}&mode=hybrid&kinds=task&limit=10&projectId=${encodeURIComponent(projectId)}`;
}

export type RelationChoice = 'duplicates' | 'relates';

export interface Prefill {
  milestoneId: string;
  labelIds: string[];
}

/** Milestone / labels of `rec`'s task applied on top of the form values; `prev` is what Undo restores. */
export function applyPrefill(
  rec: Pick<Recommendation, 'milestoneId' | 'labelIds'>,
  current: Prefill,
): { next: Prefill; prev: Prefill } {
  return {
    prev: { milestoneId: current.milestoneId, labelIds: [...current.labelIds] },
    next: {
      milestoneId: rec.milestoneId ?? current.milestoneId,
      labelIds: [...new Set([...current.labelIds, ...rec.labelIds])],
    },
  };
}
