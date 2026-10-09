#!/usr/bin/env node
// Collects what the /awm:awm-handoff skill needs to write a task summary: the task and its activity from AWM, and the
// git changes since the agent claimed the task. Read-only: no agent needed, nothing is written to AWM or the repo.
// Exit 0 = done (one JSON line on stdout), 1 = bad usage or input, 2 = server, network or git error.
// Dependency-free Node >= 20 ESM; shares the REST helpers (base URL, token) with the hooks.
import { UsageError, fetchTask, fetchTaskActivity, parseArgs, runCli } from './lib/cli.mjs';
import { claimTime, commitsSince, diffFiles, repoRoot, resolveBase, uncommittedFiles } from './lib/git.mjs';
import { buildHandoffDraft } from './lib/handoff.mjs';

const USAGE = 'usage: node awm-handoff.mjs --task <taskId> [--base <ref>] [--cwd <dir>] [--awm-url <url>]';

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
  const claimedAt = claimTime(task, activity);
  const base = resolveBase({ cwd: top, argBase: args.base, since: claimedAt, linkedCommits: task.commits });
  const diff = diffFiles(top, base.sha);
  const commits = commitsSince(top, base.sha);
  const uncommitted = uncommittedFiles(top);
  return buildHandoffDraft({ task, base, claimedAt, diff, commits, uncommitted });
}

await runCli('awm-handoff', USAGE, run);
