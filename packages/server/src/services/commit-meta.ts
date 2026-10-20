import { effectiveGithubRepo, shaMatches } from '@awm/shared';
import { and, eq, sql } from 'drizzle-orm';
import { commitMeta } from '../db/schema.js';
import { type GitHubClient, GitHubError } from '../github/client.js';
import type { RateLimitPause } from '../github/rate-limit.js';
import { logger } from '../log.js';
import type { ServiceContext } from './context.js';
import { emitTaskChanged } from './task-events.js';
import { type CommitMetaRow, commitMetaOf, upsertCommitMeta } from './task-queries.js';

// GitHub fallback for commit metadata (CONTRACT "Commit metadata"): a leader-only job (`refreshDue`) fills the rows
// the plugin did not send. GitHub is called first, outside any transaction; the results are written in one `ctx.mutate`.

/** Commits fetched per tick at most (one GitHub call each). */
export const COMMIT_META_BUDGET = 20;
/** A `github` row with an error is fetched again once its last attempt is this old. */
export const COMMIT_META_RETRY_MS = 60 * 60_000;

/** Errors that end a round without being stored on a row (not about one commit: no token, GitHub down, rate limit). */
const FATAL_CODES = new Set(['disabled', 'not_configured', 'auth', 'unreachable', 'rate_limit', 'upstream']);

export interface CommitMetaPollResult {
  /** Commits fetched in this tick (errors stored on a row included). */
  fetched: number;
  /** Why the round ended early: no token, paused after a rate limit, a fatal error code, or `aborted`. */
  stopped: string | null;
}

export interface CommitMetaConfig {
  /** Clock (epoch ms; injectable for tests). */
  now?: () => number;
  /** Info sink for state changes of the job; default logger. */
  log?: (message: string) => void;
}

export type CommitMetaService = ReturnType<typeof createCommitMetaService>;

interface Candidate {
  projectId: string;
  repo: string;
  sha: string;
  /** Last attempt (ISO) of the stored error row, null = no row. */
  fetchedAt: string | null;
  taskIds: Set<string>;
}

interface Fetched {
  projectId: string;
  /** The SHA as linked. */
  linked: string;
  row: CommitMetaRow;
}

export function createCommitMetaService(
  ctx: ServiceContext,
  client: GitHubClient,
  pause: RateLimitPause,
  config: CommitMetaConfig = {},
) {
  const { db } = ctx;
  const clock = config.now ?? (() => Date.now());
  const log = config.log ?? ((message: string) => logger('github').info(message));
  let lastSkipReason: string | null = null;

  const skip = (reason: string | null) => {
    if (reason !== lastSkipReason && reason) log(`commit metadata fetching paused: ${reason}`);
    if (reason !== lastSkipReason && !reason && lastSkipReason) log('commit metadata fetching resumed');
    lastSkipReason = reason;
  };

  /** SHAs of live, non-archived, not-done tasks (and their live subtasks) of github.com projects that need a fetch. */
  function dueCandidates(nowMs: number): Candidate[] {
    const rows = db.all<{
      projectId: string;
      taskId: string;
      sha: string;
      githubRepo: string | null;
      repoUrl: string | null;
    }>(sql`
      SELECT t.project_id AS projectId, t.id AS taskId, j.value AS sha, p.github_repo AS githubRepo, p.repo_url AS repoUrl
      FROM tasks t JOIN projects p ON p.id = t.project_id,
        json_each(CASE WHEN json_valid(t.commits) THEN t.commits ELSE '[]' END) j
      WHERE t.deleted_at IS NULL AND t.archived_at IS NULL AND t.status <> 'done'
      UNION ALL
      SELECT t.project_id, t.id, j.value, p.github_repo, p.repo_url
      FROM subtasks s JOIN tasks t ON t.id = s.task_id JOIN projects p ON p.id = t.project_id,
        json_each(CASE WHEN json_valid(s.commits) THEN s.commits ELSE '[]' END) j
      WHERE s.deleted_at IS NULL AND t.deleted_at IS NULL AND t.archived_at IS NULL AND t.status <> 'done'`);
    const byKey = new Map<string, Candidate>();
    for (const r of rows) {
      if (typeof r.sha !== 'string' || !/^[0-9a-f]{4,64}$/i.test(r.sha.trim())) continue;
      const repo = effectiveGithubRepo({ githubRepo: r.githubRepo, repoUrl: r.repoUrl });
      if (!repo) continue;
      const sha = r.sha.trim().toLowerCase();
      const key = `${r.projectId}:${sha}`;
      const c = byKey.get(key);
      if (c) c.taskIds.add(r.taskId);
      else byKey.set(key, { projectId: r.projectId, repo, sha, fetchedAt: null, taskIds: new Set([r.taskId]) });
    }
    const byProject = new Map<string, Candidate[]>();
    for (const c of byKey.values()) byProject.set(c.projectId, [...(byProject.get(c.projectId) ?? []), c]);
    const due: Candidate[] = [];
    for (const [projectId, list] of byProject) {
      // prefix-aware: any stored row matching the linked SHA (either way) counts, so a filled prefix is not fetched again
      const stored = commitMetaOf(
        db,
        projectId,
        list.map((c) => c.sha),
      );
      for (const c of list) {
        const matching = stored.filter((m) => shaMatches(m.sha, c.sha));
        if (matching.length === 0) {
          due.push(c);
          continue;
        }
        if (!matching.every((m) => m.source === 'github' && m.error !== null)) continue;
        const last = Math.max(...matching.map((m) => Date.parse(m.fetchedAt)));
        if (nowMs - last >= COMMIT_META_RETRY_MS) due.push({ ...c, fetchedAt: new Date(last).toISOString() });
      }
    }
    // never attempted first, then the oldest attempt
    due.sort(
      (a, b) =>
        (a.fetchedAt === null ? -1 : 0) - (b.fetchedAt === null ? -1 : 0) ||
        (a.fetchedAt ?? '').localeCompare(b.fetchedAt ?? ''),
    );
    return due.slice(0, COMMIT_META_BUDGET);
  }

  function apply(results: Fetched[], candidates: Map<string, Candidate>): void {
    if (results.length === 0) return;
    const at = new Date(clock()).toISOString();
    ctx.mutate(() => {
      const changedTasks = new Map<string, string>();
      for (const r of results) {
        const c = candidates.get(`${r.projectId}:${r.linked}`)!;
        const changed = upsertCommitMeta(db, r.projectId, [r.row], 'github', at);
        if (changed.length > 0) {
          for (const id of c.taskIds) changedTasks.set(id, r.projectId);
        } else {
          // identical error again: the attempt time still moves, so the next retry is an hour away
          db.update(commitMeta)
            .set({ fetchedAt: at })
            .where(
              and(
                eq(commitMeta.projectId, r.projectId),
                eq(commitMeta.sha, r.row.sha.toLowerCase()),
                eq(commitMeta.source, 'github'),
              ),
            )
            .run();
        }
      }
      for (const [taskId, projectId] of changedTasks) emitTaskChanged(ctx, projectId, taskId);
    });
  }

  return {
    /**
     * One round (leader only, from the scheduler): fetches up to COMMIT_META_BUDGET missing commits one after another,
     * then writes them in one transaction. Without a token or while paused after a rate limit it does nothing.
     */
    async refreshDue(
      now: Date = new Date(clock()),
      opts: { signal?: AbortSignal } = {},
    ): Promise<CommitMetaPollResult> {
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
      const due = dueCandidates(nowMs);
      const candidates = new Map(due.map((c) => [`${c.projectId}:${c.sha}`, c]));
      const results: Fetched[] = [];
      let stopped: string | null = null;
      for (const c of due) {
        try {
          const g = await client.getCommit(c.repo, c.sha);
          if (aborted()) return { fetched: 0, stopped: 'aborted' };
          results.push({
            projectId: c.projectId,
            linked: c.sha,
            row: {
              sha: g.sha,
              subject: g.subject,
              author: g.author,
              authorLogin: g.authorLogin,
              committedAt: g.committedAt,
            },
          });
        } catch (err) {
          if (aborted()) return { fetched: 0, stopped: 'aborted' };
          if (err instanceof GitHubError && !FATAL_CODES.has(err.code)) {
            results.push({ projectId: c.projectId, linked: c.sha, row: { sha: c.sha, error: err.message } });
            continue;
          }
          if (err instanceof GitHubError) {
            stopped = err.code;
            if (err.code === 'rate_limit') {
              const until = pause.pause(err, nowMs);
              log(`commit metadata fetching paused until ${new Date(until).toISOString()}: ${err.message}`);
            }
            break;
          }
          apply(results, candidates);
          throw err;
        }
      }
      if (aborted()) return { fetched: 0, stopped: 'aborted' };
      apply(results, candidates);
      return { fetched: results.length, stopped };
    },
  };
}
