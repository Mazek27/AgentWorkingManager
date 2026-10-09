#!/usr/bin/env node
// Collects what the /awm:awm-handoff skill needs to write a task summary: the task and its activity from AWM, and the
// git changes since the agent claimed the task. Read-only: no agent needed, nothing is written to AWM or the repo.
// Exit 0 = done (one JSON line on stdout), 1 = bad usage or input, 2 = server, network or git error.
// Dependency-free Node >= 20 ESM; shares the REST helpers (base URL, token) with the hooks.
import { UsageError, fetchProject, fetchTask, fetchTaskActivity, parseArgs, runCli } from './lib/cli.mjs';
import { claimTime, commitsSince, diffFiles, hasHead, repoRoot, resolveBase, uncommittedFiles } from './lib/git.mjs';
import { buildHandoffDraft } from './lib/handoff.mjs';

const USAGE = 'usage: node awm-handoff.mjs --task <taskId> [--base <ref>] [--cwd <dir>] [--awm-url <url>]';

/** The task's own commits followed by its subtasks' commits, de-duplicated (the order is the link order). */
function linkedCommitsOf(task) {
  const subtaskCommits = (task.subtasks ?? []).flatMap((s) => s.commits ?? []);
  return [...new Set([...(task.commits ?? []), ...subtaskCommits])];
}

/** The project's Definition of Done; [] when the project cannot be read (the handoff does not depend on it). */
async function projectDod(task) {
  if (!task.projectId) return [];
  try {
    const project = await fetchProject(task.projectId);
    return Array.isArray(project?.definitionOfDone) ? project.definitionOfDone : [];
  } catch {
    return [];
  }
}

async function run(argv) {
  const args = parseArgs(argv, { values: ['task', 'base', 'cwd', 'awm-url'] });
  if (!args.task) throw new UsageError('--task is required');
  if (args._.length > 0) throw new UsageError(`unexpected argument ${args._[0]}`);
  if (args['awm-url']) process.env.AWM_URL = args['awm-url'];
  const cwd = args.cwd || process.cwd();
  const top = repoRoot(cwd);
  if (!top) throw new UsageError('not inside a git repository');

  const task = await fetchTask(args.task);
  const activity = await fetchTaskActivity(args.task);
  const dod = await projectDod(task);
  const claimedAt = claimTime(task, activity);
  const head = hasHead(top);
  const base = resolveBase({ cwd: top, argBase: args.base, since: claimedAt, linkedCommits: linkedCommitsOf(task), head });
  const diff = diffFiles(top, base.sha, { top });
  const commits = commitsSince(top, base.sha, 50, { top, head });
  const uncommitted = uncommittedFiles(top, { top, head, untracked: diff.untracked });
  return buildHandoffDraft({ task, base, claimedAt, diff, commits, uncommitted, projectDod: dod });
}

await runCli('awm-handoff', USAGE, run);
