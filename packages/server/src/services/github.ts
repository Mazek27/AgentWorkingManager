import {
  effectiveGithubRepo,
  formatGithubRef,
  GITHUB_BODY_MAX,
  GITHUB_TITLE_MAX,
  type GithubIssueSummary,
  type GithubStatus,
  type ImportGithubIssuesInput,
  type ImportGithubIssuesResult,
  type ListGithubIssuesQuery,
  parseExternalRef,
  type TaskDetail,
} from '@awm/shared';
import { and, eq, inArray } from 'drizzle-orm';
import { tasks } from '../db/schema.js';
import { ConflictError, DELETED_TASK_HINT, NotFoundError } from '../errors.js';
import { type GhIssue, type GitHubClient, GitHubError } from '../github/client.js';
import { now } from '../util.js';
import type { ActivityService } from './activity.js';
import type { AgentsService } from './agents.js';
import type { Actor, ServiceContext } from './context.js';
import type { ProjectsService } from './projects.js';
import { emitTaskChanged } from './task-events.js';
import type { TasksService } from './tasks.js';

// GitHub issue import / export (CONTRACT "GitHub integration"). Every write: network first, outside any
// transaction (better-sqlite3 transactions are synchronous), then one `ctx.mutate`.

/** Max issue body length GitHub accepts is 65536; the export body is cut well below it. */
export const EXPORT_BODY_MAX = 60_000;
/** Commit SHAs listed in the export footer. */
export const EXPORT_COMMITS_MAX = 50;

/** Errors of one requested issue number that go to `errors[]`; anything else aborts the import. */
const PER_ISSUE_CODES = new Set(['not_found', 'gone', 'pull_request']);

/** Imported task title: trimmed, cut to GITHUB_TITLE_MAX with `…`; an empty title becomes `Issue #n`. */
export function importTitle(issue: Pick<GhIssue, 'title' | 'number'>): string {
  const title = issue.title.trim() || `Issue #${issue.number}`;
  return title.length > GITHUB_TITLE_MAX ? `${title.slice(0, GITHUB_TITLE_MAX - 1)}…` : title;
}

/** Imported description: the body (null when empty), cut to GITHUB_BODY_MAX with a `[truncated, see <url>]` line. */
export function importDescription(issue: Pick<GhIssue, 'body' | 'url'>): string | null {
  const body = issue.body?.trim() ?? '';
  if (!body) return null;
  if (body.length <= GITHUB_BODY_MAX) return body;
  const suffix = `\n\n[truncated, see ${issue.url}]`;
  return `${body.slice(0, GITHUB_BODY_MAX - suffix.length)}${suffix}`;
}

/**
 * Issue body for an exported task: description, subtasks as a checklist, then a footer with the AWM marker
 * `[awm:<taskId>]` and the linked commit SHAs (task + subtasks) when there are any.
 */
export function exportBody(task: Pick<TaskDetail, 'id' | 'description' | 'subtasks' | 'commits'>): string {
  const parts: string[] = [];
  const description = task.description?.trim();
  if (description) parts.push(description);
  if (task.subtasks.length > 0) {
    parts.push(task.subtasks.map((s) => `- [${s.status === 'done' ? 'x' : ' '}] ${s.title}`).join('\n'));
  }
  const commits = [...new Set([...task.commits, ...task.subtasks.flatMap((s) => s.commits)])];
  const footer = [`---`, `Exported from AWM [awm:${task.id}]`];
  if (commits.length > 0) {
    const shown = commits.slice(0, EXPORT_COMMITS_MAX);
    const more = commits.length - shown.length;
    footer.push(`Commits: ${shown.join(' ')}${more > 0 ? ` (+${more} more)` : ''}`);
  }
  const tail = footer.join('\n');
  let head = parts.join('\n\n');
  const room = EXPORT_BODY_MAX - tail.length - 2;
  if (head.length > room) head = `${head.slice(0, Math.max(0, room - 1))}…`;
  return head ? `${head}\n\n${tail}` : tail;
}

const splitLabels = (labels: string | undefined) =>
  (labels ?? '')
    .split(',')
    .map((l) => l.trim())
    .filter(Boolean);

export type GithubService = ReturnType<typeof createGithubService>;

export function createGithubService(
  ctx: ServiceContext,
  deps: { activity: ActivityService; agents: AgentsService; projects: ProjectsService; tasks: TasksService },
  client: GitHubClient,
) {
  const { db } = ctx;
  /** Tasks with an export in flight (double click / two tabs -> 409). */
  const exporting = new Set<string>();

  const touch = (actor: Actor) => {
    if (actor?.agentId) deps.agents.touch(actor.agentId);
  };

  /** The project's repository; NotFoundError for an unknown project, ConflictError when it has none. */
  const repoOf = (projectId: string): string => {
    const repo = effectiveGithubRepo(deps.projects.mustGet(projectId));
    if (!repo) throw new ConflictError('Project has no githubRepo (set it to owner/repo, or set a github.com repoUrl)');
    return repo;
  };

  /** Task id per externalRef among `refs` in the project. */
  const linkedTasks = (projectId: string, refs: string[]): Map<string, string> => {
    if (refs.length === 0) return new Map();
    const rows = db
      .select({ id: tasks.id, ref: tasks.externalRef })
      .from(tasks)
      .where(and(eq(tasks.projectId, projectId), inArray(tasks.externalRef, refs)))
      .all();
    return new Map(rows.map((r) => [r.ref!, r.id]));
  };

  const mustGetTask = (id: string): TaskDetail => deps.tasks.mustGet(id);

  return {
    status(): Promise<GithubStatus> {
      return client.status();
    },

    /** Issues of the project's repository (no PRs), each with the task already linked to it (or null). */
    async listIssues(projectId: string, query: ListGithubIssuesQuery = {}): Promise<GithubIssueSummary[]> {
      const repo = repoOf(projectId);
      const issues = await client.listIssues(repo, {
        state: query.state ?? 'open',
        labels: splitLabels(query.labels),
        limit: Number(query.limit ?? 50),
      });
      const linked = linkedTasks(
        projectId,
        issues.map((i) => formatGithubRef(i.repo, i.number)),
      );
      return issues.map((i) => ({
        number: i.number,
        title: i.title,
        state: i.state,
        labels: i.labels,
        url: i.url,
        updatedAt: i.updatedAt,
        taskId: linked.get(formatGithubRef(i.repo, i.number)) ?? null,
      }));
    },

    /**
     * Imports issues as unassigned tasks (open -> todo, closed -> done) with `externalRef`; issues already
     * linked in the project are skipped. `numbers` fetches each issue (404 / PR / gone go to `errors`), else the
     * filtered list is used. All tasks are written in one transaction after the GitHub calls.
     */
    async importIssues(
      projectId: string,
      input: ImportGithubIssuesInput,
      actor?: Actor,
    ): Promise<ImportGithubIssuesResult> {
      const repo = repoOf(projectId);
      const errors: ImportGithubIssuesResult['errors'] = [];
      let issues: GhIssue[];
      if (input.numbers && input.numbers.length > 0) {
        issues = [];
        for (const number of [...new Set(input.numbers)]) {
          try {
            issues.push(await client.getIssue(repo, number));
          } catch (err) {
            if (err instanceof GitHubError && PER_ISSUE_CODES.has(err.code))
              errors.push({ number, error: err.message });
            else throw err;
          }
        }
      } else {
        issues = await client.listIssues(repo, {
          state: input.state ?? 'open',
          labels: input.labels ?? [],
          limit: input.limit ?? 50,
        });
      }
      const result = ctx.mutate(() => {
        deps.projects.mustGet(projectId);
        const created: ImportGithubIssuesResult['created'] = [];
        const skipped: ImportGithubIssuesResult['skipped'] = [];
        const linked = linkedTasks(
          projectId,
          issues.map((i) => formatGithubRef(i.repo, i.number)),
        );
        for (const issue of issues) {
          const ref = formatGithubRef(issue.repo, issue.number);
          const existing = linked.get(ref);
          if (existing) {
            skipped.push({ number: issue.number, taskId: existing });
            continue;
          }
          const description = importDescription(issue);
          const task = deps.tasks.create(
            {
              projectId,
              title: importTitle(issue),
              ...(description ? { description } : {}),
              status: issue.state === 'closed' ? 'done' : 'todo',
            },
            actor,
            { externalRef: ref, skipReviewGate: true }, // closed issues are `done` even under the review gate (reviewed upstream)
          );
          linked.set(ref, task.id);
          created.push({ number: issue.number, taskId: task.id });
        }
        return { created, skipped, errors };
      });
      touch(actor);
      return result;
    },

    /**
     * Creates a GitHub issue from the task and links it (`task.linked`). 409 when the task is already linked,
     * its project has no repository, or an export of it is in flight. GitHub is called before the write; if the
     * task got linked or deleted meanwhile, the new issue is left unlinked and named in the ConflictError.
     */
    async exportTask(taskId: string, actor?: Actor): Promise<TaskDetail> {
      const task = mustGetTask(taskId);
      if (task.externalRef) throw new ConflictError(`Task is already linked to ${task.externalRef}`);
      const repo = repoOf(task.projectId);
      if (exporting.has(taskId)) throw new ConflictError('An export of this task is already in progress');
      exporting.add(taskId);
      try {
        const issue = await client.createIssue(repo, { title: task.title, body: exportBody(task) });
        const ref = formatGithubRef(issue.repo, issue.number);
        ctx.mutate(() => {
          const cur = db
            .select({ externalRef: tasks.externalRef, deletedAt: tasks.deletedAt })
            .from(tasks)
            .where(eq(tasks.id, taskId))
            .get();
          if (!cur || cur.deletedAt) {
            throw new ConflictError(`Task was deleted during the export; issue ${issue.url} is not linked`);
          }
          if (cur.externalRef) {
            throw new ConflictError(
              `Task got linked to ${cur.externalRef} during the export; issue ${issue.url} is not linked`,
            );
          }
          db.update(tasks).set({ externalRef: ref, updatedAt: now() }).where(eq(tasks.id, taskId)).run();
          deps.activity.record({
            projectId: task.projectId,
            taskId,
            agentId: actor?.agentId,
            type: 'task.linked',
            payload: { externalRef: ref, url: issue.url, via: 'export' },
          });
          emitTaskChanged(ctx, task.projectId, taskId);
        });
      } finally {
        exporting.delete(taskId);
      }
      touch(actor);
      return mustGetTask(taskId);
    },

    /** Clears the task's `externalRef` (`task.unlinked`); a no-op without activity / event when not linked. */
    unlink(taskId: string, actor?: Actor): TaskDetail {
      ctx.mutate(() => {
        const cur = db
          .select({ projectId: tasks.projectId, externalRef: tasks.externalRef, deletedAt: tasks.deletedAt })
          .from(tasks)
          .where(eq(tasks.id, taskId))
          .get();
        if (!cur) throw new NotFoundError('Task', taskId);
        if (cur.deletedAt) throw new NotFoundError('Task', taskId, DELETED_TASK_HINT);

        if (!cur.externalRef) return;
        db.update(tasks).set({ externalRef: null, updatedAt: now() }).where(eq(tasks.id, taskId)).run();
        const parsed = parseExternalRef(cur.externalRef);
        deps.activity.record({
          projectId: cur.projectId,
          taskId,
          agentId: actor?.agentId,
          type: 'task.unlinked',
          payload: { externalRef: cur.externalRef, ...(parsed ? { url: parsed.url } : {}) },
        });
        emitTaskChanged(ctx, cur.projectId, taskId);
      });
      touch(actor);
      return mustGetTask(taskId);
    },
  };
}
