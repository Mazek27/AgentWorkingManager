import { type PrChecks, type Project, type PrState, parsePrUrl, type Status, type TaskDetail } from '@awm/shared';
import { eq, inArray, sql } from 'drizzle-orm';
import { prStatuses } from '../db/schema.js';
import { ConflictError, InvalidInputError } from '../errors.js';
import { type GhPullRequest, type GitHubClient, GitHubError } from '../github/client.js';
import type { RateLimitPause } from '../github/rate-limit.js';
import { logger } from '../log.js';
import type { ActivityService } from './activity.js';
import type { Actor, ServiceContext } from './context.js';
import { normalizePrUrl } from './links.js';
import type { ProjectsService } from './projects.js';
import { emitTaskChanged } from './task-events.js';
import type { TasksService } from './tasks.js';

// Status of linked pull requests (CONTRACT "PR status"): a cache table keyed by the PR URL, filled by a leader-only
// poller (`refreshDue`) and on demand (`refreshTask`). GitHub is called first, outside any transaction; the results
// are written in one `ctx.mutate` afterwards.

/** An open / draft PR is polled again once its last fetch is this old. */
export const PR_POLL_INTERVAL_MS = 5 * 60_000;
/** A closed PR is checked once more (it may be reopened) when its last fetch is this old. */
export const PR_CLOSED_RECHECK_MS = 60 * 60_000;
/** PRs fetched per poll tick at most (about 3 GitHub calls each). */
export const PR_POLL_BUDGET = 20;
/** A manual refresh of a PR fetched less than this ago returns the stored row. */
export const PR_REFRESH_COOLDOWN_MS = 10_000;
/** Rows no live task links any more are deleted at most this often. */
export const PR_GC_INTERVAL_MS = 60 * 60_000;
/** A PR seen for the first time already merged counts as "just merged" when it merged less than this ago. */
export const PR_MERGE_FRESH_MS = 60 * 60_000;

/** Errors that end a poll tick without being stored on a row (not about one PR: no token, GitHub down, rate limit). */
const FATAL_CODES = new Set(['disabled', 'not_configured', 'auth', 'unreachable', 'rate_limit', 'upstream']);
/** Task statuses a merge may move the task out of. */
const MOVABLE: ReadonlySet<Status> = new Set<Status>(['todo', 'in_progress', 'blocked']);

type Fetched =
  | { url: string; repo: string; number: number; kind: 'pr'; pr: GhPullRequest; checks: PrChecks }
  | { url: string; repo: string; number: number; kind: 'not_modified'; checks: PrChecks | null }
  | { url: string; repo: string; number: number; kind: 'error'; error: string };

interface Candidate {
  url: string;
  state: PrState | null;
  fetchedAt: string | null;
  etag: string | null;
}

export interface PrPollResult {
  /** PRs fetched in this tick. */
  fetched: number;
  /** Why nothing (more) was fetched: no token, paused after a rate limit, a fatal error code, or `aborted` (shutdown). */
  stopped: string | null;
}

export interface PrStatusConfig {
  /** Clock (epoch ms; injectable for tests). */
  now?: () => number;
  /** Info sink for state changes of the poller (no token, rate limit); default logger. */
  log?: (message: string) => void;
}

export type PrStatusService = ReturnType<typeof createPrStatusService>;

/**
 * The project's merge action as it applies: `done` under the review gate becomes `in_review` (a merge never bypasses
 * review), `in_review` without the gate does nothing.
 */
export function effectiveMergeAction(
  project: Pick<Project, 'prMergeAction' | 'reviewRequired'>,
): 'in_review' | 'done' | null {
  const action = project.prMergeAction ?? 'none';
  if (action === 'none') return null;
  if (project.reviewRequired) return 'in_review';
  return action === 'done' ? 'done' : null;
}

export function createPrStatusService(
  ctx: ServiceContext,
  deps: { activity: ActivityService; projects: ProjectsService; tasks: TasksService },
  client: GitHubClient,
  pause: RateLimitPause,
  config: PrStatusConfig = {},
) {
  const { db } = ctx;
  const clock = config.now ?? (() => Date.now());
  const log = config.log ?? ((message: string) => logger('github').info(message));
  /** Last manual fetch per URL (cooldown). */
  const lastManual = new Map<string, number>();
  /** Closed PRs already re-checked once (in memory: a restart allows one more check). */
  const rechecked = new Set<string>();
  let lastGc = 0;
  let lastSkipReason: string | null = null;

  /** One PR: the PR itself (conditional on the stored ETag), then its checks while open / draft. */
  async function fetchOne(url: string, etag: string | null): Promise<Fetched> {
    const ref = parsePrUrl(url)!;
    const base = { url, repo: ref.repo, number: ref.number };
    try {
      const pr = await client.getPullRequest(ref.repo, ref.number, { etag });
      if ('notModified' in pr) {
        const row = db
          .select({ state: prStatuses.state, headSha: prStatuses.headSha })
          .from(prStatuses)
          .where(eq(prStatuses.url, url))
          .get();
        const live = row && (row.state === 'open' || row.state === 'draft') && row.headSha;
        return { ...base, kind: 'not_modified', checks: live ? await client.getChecks(ref.repo, row.headSha!) : null };
      }
      const checks =
        pr.state === 'open' || pr.state === 'draft' ? await client.getChecks(ref.repo, pr.headSha) : 'none';
      return { ...base, kind: 'pr', pr, checks };
    } catch (err) {
      if (err instanceof GitHubError && !FATAL_CODES.has(err.code))
        return { ...base, kind: 'error', error: err.message };
      throw err;
    }
  }

  /** Live tasks linking `url` (archived ones too: they get the activity, never a move). */
  function tasksLinking(url: string) {
    return db.all<{ id: string; projectId: string; status: Status; archivedAt: string | null; prs: string }>(sql`
      SELECT t.id AS id, t.project_id AS projectId, t.status AS status, t.archived_at AS archivedAt, t.prs AS prs
      FROM tasks t, json_each(CASE WHEN json_valid(t.prs) THEN t.prs ELSE '[]' END) j
      WHERE t.deleted_at IS NULL AND j.value = ${url}
      GROUP BY t.id`);
  }

  /** True when one of the task's linked PRs is still open or draft (by the cached rows). */
  function hasOpenPr(prs: string): boolean {
    const row = db.get<{ n: number }>(sql`
      SELECT COUNT(*) AS n FROM json_each(${prs}) j JOIN pr_statuses ps ON ps.url = j.value
      WHERE ps.state IN ('open', 'draft')`);
    return (row?.n ?? 0) > 0;
  }

  /** Writes the results in one transaction: upserts, `pr.merged` + merge action on a transition, `task.changed`. */
  function apply(results: Fetched[]): void {
    if (results.length === 0) return;
    const at = new Date(clock()).toISOString();
    const merged: { url: string; repo: string; number: number; mergedAt: string | null }[] = [];
    ctx.mutate(() => {
      for (const r of results) {
        const prev = db.select().from(prStatuses).where(eq(prStatuses.url, r.url)).get();
        let changed = !prev;
        if (r.kind === 'error') {
          changed ||= prev!.error !== r.error;
          if (prev) db.update(prStatuses).set({ error: r.error, fetchedAt: at }).where(eq(prStatuses.url, r.url)).run();
          else
            db.insert(prStatuses)
              .values({
                url: r.url,
                repo: r.repo,
                number: r.number,
                state: 'open',
                checks: 'none',
                error: r.error,
                fetchedAt: at,
              })
              .run();
        } else if (r.kind === 'not_modified') {
          if (!prev) continue;
          changed = prev.error !== null || (r.checks !== null && r.checks !== prev.checks);
          db.update(prStatuses)
            .set({ ...(r.checks ? { checks: r.checks } : {}), error: null, fetchedAt: at, checkedAt: at })
            .where(eq(prStatuses.url, r.url))
            .run();
        } else {
          const values = {
            repo: r.pr.repo,
            number: r.pr.number,
            title: r.pr.title,
            state: r.pr.state,
            checks: r.checks,
            headSha: r.pr.headSha,
            mergedAt: r.pr.mergedAt,
            etag: r.pr.etag,
            error: null,
            fetchedAt: at,
            checkedAt: at,
          };
          changed ||=
            prev!.error !== null ||
            prev!.state !== values.state ||
            prev!.checks !== values.checks ||
            prev!.title !== values.title ||
            prev!.mergedAt !== values.mergedAt;
          db.insert(prStatuses)
            .values({ url: r.url, ...values })
            .onConflictDoUpdate({ target: prStatuses.url, set: values })
            .run();
          if (r.pr.state !== 'closed') rechecked.delete(r.url);
          const known = prev && prev.checkedAt !== null;
          const transition = known
            ? prev.state !== 'merged' && r.pr.state === 'merged'
            : r.pr.state === 'merged' && !!r.pr.mergedAt && clock() - Date.parse(r.pr.mergedAt) < PR_MERGE_FRESH_MS;
          if (transition) merged.push({ url: r.url, repo: r.pr.repo, number: r.pr.number, mergedAt: r.pr.mergedAt });
        }
        if (changed) {
          for (const t of tasksLinking(r.url)) emitTaskChanged(ctx, t.projectId, t.id, t.status);
        }
      }
      for (const m of merged) {
        for (const t of tasksLinking(m.url)) {
          const project = deps.projects.mustGet(t.projectId);
          const target = effectiveMergeAction(project);
          const movedTo = target && !t.archivedAt && MOVABLE.has(t.status) && !hasOpenPr(t.prs) ? target : null;
          deps.activity.record({
            projectId: t.projectId,
            taskId: t.id,
            type: 'pr.merged',
            payload: {
              url: m.url,
              repo: m.repo,
              number: m.number,
              mergedAt: m.mergedAt,
              ...(movedTo ? { movedTo } : {}),
            },
          });
          // System move (no agent): the usual status rules apply (DoD snapshot, dependents, open questions). It runs in a
          // savepoint, so a rejected move is logged and leaves the other writes of the batch in place.
          if (movedTo) {
            try {
              deps.tasks.update(t.id, { status: movedTo }, undefined);
            } catch (err) {
              log(`PR merge action on task ${t.id} failed: ${err instanceof Error ? err.message : String(err)}`);
            }
          }
        }
      }
    });
  }

  /** Deletes rows no live task links any more (at most once per PR_GC_INTERVAL_MS). */
  function gc(nowMs: number): void {
    if (nowMs - lastGc < PR_GC_INTERVAL_MS) return;
    lastGc = nowMs;
    ctx.mutate(() => {
      db.run(sql`
        DELETE FROM pr_statuses WHERE url NOT IN (
          SELECT j.value FROM tasks t, json_each(CASE WHEN json_valid(t.prs) THEN t.prs ELSE '[]' END) j
          WHERE t.deleted_at IS NULL)`);
    });
  }

  /** PRs of live, non-archived, not-done tasks that are due, oldest fetch first (never fetched first). */
  function dueCandidates(nowMs: number): Candidate[] {
    const rows = db.all<Candidate>(sql`
      SELECT DISTINCT j.value AS url, ps.state AS state, ps.fetched_at AS fetchedAt, ps.etag AS etag
      FROM tasks t, json_each(CASE WHEN json_valid(t.prs) THEN t.prs ELSE '[]' END) j
      LEFT JOIN pr_statuses ps ON ps.url = j.value
      WHERE t.deleted_at IS NULL AND t.archived_at IS NULL AND t.status <> 'done'`);
    const age = (c: Candidate) => (c.fetchedAt ? nowMs - Date.parse(c.fetchedAt) : Infinity);
    return rows
      .filter((c) => typeof c.url === 'string' && parsePrUrl(c.url) !== null)
      .filter((c) => {
        if (c.state === null) return true;
        if (c.state === 'open' || c.state === 'draft') return age(c) >= PR_POLL_INTERVAL_MS;
        if (c.state === 'closed') return !rechecked.has(c.url) && age(c) >= PR_CLOSED_RECHECK_MS;
        return false; // merged is final
      })
      .sort((a, b) => age(b) - age(a))
      .slice(0, PR_POLL_BUDGET);
  }

  const skip = (reason: string | null) => {
    if (reason !== lastSkipReason && reason) log(`PR status polling paused: ${reason}`);
    if (reason !== lastSkipReason && !reason && lastSkipReason) log('PR status polling resumed');
    lastSkipReason = reason;
  };

  return {
    /**
     * One poll round (leader only, from the scheduler): fetches up to PR_POLL_BUDGET due PRs one after another, then
     * writes them in one transaction. Without a token or while paused after a rate limit it does nothing.
     */
    async refreshDue(now: Date = new Date(clock()), opts: { signal?: AbortSignal } = {}): Promise<PrPollResult> {
      const nowMs = now.getTime();
      const aborted = () => opts.signal?.aborted === true;
      if (pause.isPaused(nowMs)) return { fetched: 0, stopped: 'rate_limit' };
      const status = await client.status();
      if (aborted()) return { fetched: 0, stopped: 'aborted' };
      if (!status.enabled || !status.configured) {
        skip(status.reason ?? 'GitHub is not available');
        return { fetched: 0, stopped: status.enabled ? 'not_configured' : 'disabled' };
      }
      skip(null);
      gc(nowMs);
      const results: Fetched[] = [];
      let stopped: string | null = null;
      for (const c of dueCandidates(nowMs)) {
        try {
          const r = await fetchOne(c.url, c.etag);
          if (aborted()) return { fetched: 0, stopped: 'aborted' }; // shutting down: the DB may be closed already
          results.push(r);
          if (c.state === 'closed') rechecked.add(c.url);
        } catch (err) {
          if (aborted()) return { fetched: 0, stopped: 'aborted' };
          if (err instanceof GitHubError) {
            stopped = err.code;
            if (err.code === 'rate_limit') {
              const until = pause.pause(err, nowMs);
              log(`PR status polling paused until ${new Date(until).toISOString()}: ${err.message}`);
            }
            break;
          }
          apply(results);
          throw err;
        }
      }
      if (aborted()) return { fetched: 0, stopped: 'aborted' };
      apply(results);
      return { fetched: results.length, stopped };
    },

    /**
     * Fetches the task's linked GitHub PRs (or the one `url`) now, past the poll interval but not the rate limit; a PR
     * fetched by a refresh less than PR_REFRESH_COOLDOWN_MS ago keeps its stored row. 400 for a URL the task does not
     * link, 409 when it links no github.com PR, GitHubError (503 / 502) when GitHub is unavailable.
     */
    async refreshTask(taskId: string, input: { url?: string } = {}, actor?: Actor): Promise<TaskDetail> {
      void actor; // any actor may refresh; nothing is attributed (the fetch is not a change by them)
      const task = deps.tasks.mustGet(taskId);
      let urls = task.prs;
      if (input.url !== undefined) {
        const url = normalizePrUrl(input.url);
        if (!task.prs.includes(url)) throw new InvalidInputError(`Task does not link the pull request ${url}`);
        urls = [url];
      }
      const github = urls.filter((u) => parsePrUrl(u) !== null);
      if (github.length === 0) throw new ConflictError('Task links no github.com pull request');
      const nowMs = clock();
      if (pause.isPaused(nowMs)) throw pause.error();
      const rows = new Map(
        db
          .select({ url: prStatuses.url, etag: prStatuses.etag })
          .from(prStatuses)
          .where(inArray(prStatuses.url, github))
          .all()
          .map((r) => [r.url, r.etag]),
      );
      const results: Fetched[] = [];
      try {
        for (const url of github) {
          if (rows.has(url) && nowMs - (lastManual.get(url) ?? -Infinity) < PR_REFRESH_COOLDOWN_MS) continue;
          results.push(await fetchOne(url, rows.get(url) ?? null));
          lastManual.set(url, nowMs);
        }
      } catch (err) {
        if (err instanceof GitHubError && err.code === 'rate_limit') {
          const until = pause.pause(err, nowMs);
          log(`PR status polling paused until ${new Date(until).toISOString()}: ${err.message}`);
        }
        throw err;
      } finally {
        apply(results);
      }
      return deps.tasks.mustGet(taskId);
    },

    /** Test hook: forget the cooldowns, re-check marks and GC time. */
    resetForTests(): void {
      lastGc = 0;
      lastManual.clear();
      rechecked.clear();
      lastSkipReason = null;
    },
  };
}
