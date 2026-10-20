import { SEARCH_MARK_END, SEARCH_MARK_START, SEARCH_QUERY_MAX, type SearchHit, SearchQuery } from '@awm/shared';
import type { VisibleProjects } from '../services/access.js';
import type { Services } from '../services/index.js';

/** recall: characters kept of each handoff / decision text in a hit's context. */
export const RECALL_CONTEXT_CHARS = 600;
/** related (claim_task / create_task): characters of context per hit, and how many hits are kept. */
export const RELATED_CONTEXT_CHARS = 300;
export const RELATED_LIMIT = 5;
/** related is best effort: past this many ms (a slow or cold embedding model) the call returns without it. */
export const RELATED_TIMEOUT_MS = 3000;

const clean = (t: string) => t.replaceAll(SEARCH_MARK_START, '**').replaceAll(SEARCH_MARK_END, '**');
const cut = (t: string, max: number) => (t.length > max ? `${t.slice(0, max - 1)}…` : t);

/** Search hits as the agent sees them (recall, related): marks cleaned, handoff / decision context attached. */
export function toRecallHits(
  results: SearchHit[],
  deps: Pick<Services, 'tasks' | 'decisions'>,
  contextChars: number,
): Array<Record<string, unknown>> {
  return results.map((h) => {
    let context: Record<string, unknown> | undefined;
    if (h.kind === 'handoff' && h.taskId) {
      const s = deps.tasks.get(h.taskId, { activityLimit: 0 })?.summary;
      if (s) context = { changed: cut(s.changed, contextChars), remaining: cut(s.remaining, contextChars) };
    } else if (h.kind === 'decision') {
      const d = deps.decisions.get(h.id);
      if (d) context = { number: d.number, title: d.title, status: d.status, decision: cut(d.decision, contextChars) };
    }
    return {
      kind: h.kind,
      taskKey: h.taskKey ?? null,
      taskId: h.taskId,
      taskTitle: h.taskTitle,
      taskStatus: h.taskStatus,
      projectName: h.projectName,
      title: clean(h.title),
      snippet: clean(h.snippet),
      date: h.date ?? null,
      ...(h.fromName ? { fromName: h.fromName } : {}),
      ...(context ? { context } : {}),
    };
  });
}

/**
 * Earlier work similar to a task (hybrid search over its title + description), for claim_task / create_task results.
 * Without a query vector the FTS fallback matches any word (not all), since the text is long. Never throws: any failure, or no answer within `timeoutMs` ({@link RELATED_TIMEOUT_MS}), yields [].
 */
export async function relatedFor(
  deps: Pick<Services, 'search' | 'tasks' | 'decisions'>,
  args: {
    projectId: string;
    title: string;
    description?: string | null;
    excludeTaskIds: readonly string[];
    visible: VisibleProjects;
    timeoutMs?: number;
  },
): Promise<Array<Record<string, unknown>>> {
  try {
    const text = `${args.title} ${args.description ?? ''}`
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, SEARCH_QUERY_MAX)
      .trim();
    if (!text) return [];
    const q = SearchQuery.parse({
      q: text,
      mode: 'hybrid',
      kinds: ['handoff', 'decision', 'task', 'project_notes'],
      projectId: args.projectId,
      limit: 10,
    });
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timedOut = new Promise<null>((resolve) => {
      timer = setTimeout(() => resolve(null), args.timeoutMs ?? RELATED_TIMEOUT_MS);
    });
    // The search keeps running after a timeout; it is read-only, so its late result is simply dropped.
    const result = await Promise.race([
      deps.search.searchHybrid(q, args.visible, { anyWordFallback: true }),
      timedOut,
    ]).finally(() => clearTimeout(timer));
    if (!result) return [];
    const exclude = new Set(args.excludeTaskIds);
    const kept = result.results.filter((h) => !(h.taskId && exclude.has(h.taskId))).slice(0, RELATED_LIMIT);
    return toRecallHits(kept, deps, RELATED_CONTEXT_CHARS);
  } catch {
    return [];
  }
}
