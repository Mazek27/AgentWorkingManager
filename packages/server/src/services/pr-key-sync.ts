import { and, eq, isNotNull } from 'drizzle-orm';
import { LINK_LIMITS, effectiveGithubRepo, findTaskKeys, formatTaskKey, type PrMatchedIn, type SyncPrsResult } from '@awm/shared';
import { projects, taskPrSources } from '../db/schema.js';
import { ConflictError } from '../errors.js';
import { GitHubError, type GhPullListItem, type GitHubClient } from '../github/client.js';
import type { AgentsService } from './agents.js';
import type { Actor, ServiceContext } from './context.js';
import { normalizePrUrl } from './links.js';
import type { ProjectsService } from './projects.js';
import type { TasksService } from './tasks.js';

// PR linking by task key (CONTRACT "Links", "GitHub integration"): reads the project's recently updated PRs (one
// conditional request, ETag in `projects.pr_sync_etag`) and links each PR whose head branch or title names a live
// task of the project. Network first, outside any transaction; then all writes in one `ctx.mutate`. Never unlinks.

/** PRs read per sync (newest updated first). */
export const PR_SYNC_LIMIT = 50;
/** Tasks one PR links to at most (keys beyond that are ignored). */
export const MAX_TASKS_PER_PR = 5;
/** Pause after a rate limit error that did not say when the limit resets. */
export const DEFAULT_RATE_LIMIT_PAUSE_MS = 15 * 60_000;

/**
 * Epoch ms until which PR syncs do not call GitHub (a rate limit hit; 0 = no pause). In memory, per process, shared
 * by every project (one token); later GitHub pollers can reuse it.
 */
export let rateLimitedUntil = 0;

/** Starts (or extends) the rate limit pause: until `err.retryAt`, else `DEFAULT_RATE_LIMIT_PAUSE_MS` from now. */
export function pauseForRateLimit(err: GitHubError, nowMs = Date.now()): void {
  rateLimitedUntil = Math.max(rateLimitedUntil, err.retryAt ?? nowMs + DEFAULT_RATE_LIMIT_PAUSE_MS);
}

/** Ends the rate limit pause (tests). */
export function clearRateLimitPause(): void {
  rateLimitedUntil = 0;
}

/** What `syncAll` did: totals over the synced projects, per-project failures, and why it stopped early. */
export interface SyncAllResult {
  /** Projects synced without an error. */
  synced: number;
  linked: number;
  skipped: number;
  failed: { projectId: string; message: string }[];
  /**
   * `rate_limit`: paused (before or during the run); `unavailable`: GitHub disabled or no token; `aborted`: the
   * signal fired (shutdown); null = ran through.
   */
  stopped: 'rate_limit' | 'unavailable' | 'aborted' | null;
}

export interface SyncProjectOptions {
  /** Send the stored ETag (`If-None-Match`; 304 = nothing to do). Default true; false re-reads the list. */
  conditional?: boolean;
  /** Shutdown: once aborted, nothing is written after the GitHub call (the DB may be closed already). */
  signal?: AbortSignal;
}

/** One (key, place) found in a PR, in order: branch keys first, then title keys not in the branch. */
export function prKeyMatches(pr: Pick<GhPullListItem, 'headRef' | 'title'>): { key: string; matchedIn: PrMatchedIn }[] {
  const out: { key: string; matchedIn: PrMatchedIn }[] = [];
  for (const key of findTaskKeys(pr.headRef)) out.push({ key, matchedIn: 'branch' });
  for (const key of findTaskKeys(pr.title)) if (!out.some((m) => m.key === key)) out.push({ key, matchedIn: 'title' });
  return out;
}

const rateLimitError = (until: number) =>
  new GitHubError(`GitHub rate limit, paused until ${new Date(until).toISOString()}`, 'rate_limit', 502, until);

export type PrKeySyncService = ReturnType<typeof createPrKeySyncService>;

export function createPrKeySyncService(
  ctx: ServiceContext,
  deps: { agents: AgentsService; projects: ProjectsService; tasks: TasksService },
  client: GitHubClient,
) {
  const { db } = ctx;

  /** True when a source row says the PR was unlinked from the task by hand. */
  const wasUnlinked = (taskId: string, url: string): boolean =>
    !!db
      .select({ url: taskPrSources.url })
      .from(taskPrSources)
      .where(and(eq(taskPrSources.taskId, taskId), eq(taskPrSources.url, url), isNotNull(taskPrSources.removedAt)))
      .get();

  /**
   * Syncs one project (works with `prKeyMatch` off too: a manual sync). NotFoundError: unknown project;
   * ConflictError: no repository; GitHubError (UpstreamError, 502/503): GitHub failed, is disabled, has no token, or
   * the rate limit pause is on (code `rate_limit`, which also starts the pause).
   */
  async function syncProject(projectId: string, actor?: Actor, opts: SyncProjectOptions = {}): Promise<SyncPrsResult> {
    const project = deps.projects.mustGet(projectId);
    const repo = effectiveGithubRepo(project);
    if (!repo) throw new ConflictError('Project has no githubRepo (set it to owner/repo, or set a github.com repoUrl)');
    if (Date.now() < rateLimitedUntil) throw rateLimitError(rateLimitedUntil);
    const etag =
      opts.conditional === false
        ? undefined
        : (db.select({ etag: projects.prSyncEtag }).from(projects).where(eq(projects.id, projectId)).get()?.etag ?? undefined);

    let list;
    try {
      list = await client.listPullRequests(repo, { limit: PR_SYNC_LIMIT, ...(etag ? { etag } : {}) });
    } catch (err) {
      if (err instanceof GitHubError && err.code === 'rate_limit') pauseForRateLimit(err);
      throw err;
    }
    if (list.notModified || opts.signal?.aborted) return { checked: 0, linked: [], skipped: 0 };
    const { prs, etag: nextEtag } = list;

    const result = ctx.mutate((): SyncPrsResult => {
      const cur = deps.projects.mustGet(projectId);
      const linked: SyncPrsResult['linked'] = [];
      let skipped = 0;
      for (const pr of prs) {
        const url = normalizePrUrl(pr.url);
        const seen = new Set<string>();
        for (const { key, matchedIn } of prKeyMatches(pr)) {
          if (seen.size >= MAX_TASKS_PER_PR) break;
          const task = deps.tasks.findRef(key);
          if (!task || task.projectId !== projectId || seen.has(task.id)) continue;
          seen.add(task.id);
          if (task.prs.includes(url)) continue;
          if (wasUnlinked(task.id, url) || task.prs.length >= LINK_LIMITS.prsPerEntity) {
            skipped++;
            continue;
          }
          const matchedKey = cur.key && task.number ? formatTaskKey(cur.key, task.number) : key;
          deps.tasks.addLinksTx(task.id, { prs: [url] }, actor, {
            prSource: { source: 'key-match', matchedKey, matchedIn, title: pr.title, repo, number: pr.number },
          });
          linked.push({ taskId: task.id, key: matchedKey, url, matchedIn });
        }
      }
      // The validator of this list: the next sync asks GitHub whether anything changed since.
      db.update(projects).set({ prSyncEtag: nextEtag }).where(eq(projects.id, projectId)).run();
      return { checked: prs.length, linked, skipped };
    });
    if (actor?.agentId) deps.agents.touch(actor.agentId);
    return result;
  }

  /**
   * The poller's run (leader only): syncs, one after another, every project with a repository and `prKeyMatch` on.
   * Returns at once while the rate limit pause is on (`now` < `rateLimitedUntil`) or when GitHub is disabled / has
   * no token. One project's error does not stop the others; a rate limit or unavailable GitHub stops the run.
   */
  async function syncAll(now: number = Date.now(), opts: { signal?: AbortSignal } = {}): Promise<SyncAllResult> {
    const out: SyncAllResult = { synced: 0, linked: 0, skipped: 0, failed: [], stopped: null };
    const aborted = () => opts.signal?.aborted === true;
    if (now < rateLimitedUntil) return { ...out, stopped: 'rate_limit' };
    const status = await client.status();
    if (aborted()) return { ...out, stopped: 'aborted' }; // shutting down: the DB may be closed already
    if (!status.enabled || !status.configured) return { ...out, stopped: 'unavailable' };
    const candidates = db
      .select({ id: projects.id, githubRepo: projects.githubRepo, repoUrl: projects.repoUrl })
      .from(projects)
      .where(eq(projects.prKeyMatch, true))
      .all()
      .filter((p) => effectiveGithubRepo(p));
    for (const p of candidates) {
      if (aborted()) return { ...out, stopped: 'aborted' };
      try {
        const r = await syncProject(p.id, undefined, opts.signal ? { signal: opts.signal } : {});
        out.synced++;
        out.linked += r.linked.length;
        out.skipped += r.skipped;
      } catch (err) {
        if (err instanceof GitHubError && err.code === 'rate_limit') return { ...out, stopped: 'rate_limit' };
        if (err instanceof GitHubError && (err.code === 'disabled' || err.code === 'not_configured')) {
          return { ...out, stopped: 'unavailable' };
        }
        out.failed.push({ projectId: p.id, message: err instanceof Error ? err.message : String(err) });
      }
    }
    return out;
  }

  return { syncProject, syncAll };
}
