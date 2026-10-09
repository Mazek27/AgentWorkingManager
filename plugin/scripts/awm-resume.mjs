#!/usr/bin/env node
// Helper of the /awm:awm-resume skill: a digest of a task for picking it up again (handoff, subtasks, notes, questions,
// the files to open and `git show --stat` of the linked commits). Read-only: it never claims or changes anything.
//   --task <id>   the task to resume
//   --latest      the newest task of this project in the AWM session state (the skill confirms it with the user)
//   --json        the structured digest instead of Markdown
// Exit 0 = done (Markdown or one JSON line on stdout), 1 = bad usage or input, 2 = server, network or git error.
// Dependency-free Node >= 20 ESM; shares the REST helpers (base URL, token) and the session-state folder with the hooks.
import { statSync } from 'node:fs';
import { join } from 'node:path';
import { projectIdentity, stateDir } from '../hooks/scripts/lib.mjs';
import { UsageError, fetchTask, parseArgs, runCli } from './lib/cli.mjs';
import { git, linkedCommitsOf, repoRoot } from './lib/git.mjs';
import { LIMITS, latestSessionTask, nextStep, pickFilesToOpen, renderResume } from './lib/resume.mjs';

const USAGE = 'usage: node awm-resume.mjs (--task <id> | --latest) [--json] [--cwd <dir>] [--awm-url <url>]';
const SHA_RE = /^[0-9a-f]{4,64}$/i;

/** `git show --stat` of one commit (the format line, then the file stat), or null when git cannot show it. */
function showCommit(sha, cwd) {
  if (!SHA_RE.test(sha)) return null;
  try {
    return git(['show', '--no-color', '--no-show-signature', '--stat', '--format=%h %s (%an, %ar)', sha, '--'], { cwd, timeoutMs: 5000 }).replace(/\s+$/, '');
  } catch {
    return null;
  }
}

async function run(argv) {
  const args = parseArgs(argv, { values: ['task', 'cwd', 'awm-url'], booleans: ['latest', 'json'] });
  if (args._.length > 0) throw new UsageError(`unexpected argument ${args._[0]}`);
  if (args.task && args.latest) throw new UsageError('use either --task or --latest, not both');
  if (!args.task && !args.latest) throw new UsageError('--task <id> or --latest is required');
  if (args['awm-url']) process.env.AWM_URL = args['awm-url'];
  const cwd = args.cwd || process.cwd();

  let taskId = args.task;
  let picked = null;
  if (args.latest) {
    picked = latestSessionTask(stateDir(), projectIdentity(cwd).name);
    if (!picked) throw new UsageError('no recent task for this project in the AWM session state');
    taskId = picked.taskId;
  }

  const task = await fetchTask(taskId);
  const root = repoRoot(cwd) ?? cwd;
  const exists = (rel) => {
    try {
      const st = statSync(join(root, rel));
      return st.isFile() ? { size: st.size } : false;
    } catch {
      return false;
    }
  };
  const files = pickFilesToOpen(task, { exists });

  const linked = linkedCommitsOf(task); // oldest first: the newest is last
  const commits = linked
    .slice(-LIMITS.commits)
    .reverse()
    .map((sha) => ({ sha, text: showCommit(sha, root) }));

  const digest = {
    task,
    picked: picked ? { updatedAt: picked.updatedAt, agentName: picked.agentName } : null,
    nextStep: nextStep(task.subtasks),
    files,
    commits,
    commitsTotal: linked.length,
  };
  return args.json ? digest : renderResume(digest);
}

await runCli('awm-resume', USAGE, run);
