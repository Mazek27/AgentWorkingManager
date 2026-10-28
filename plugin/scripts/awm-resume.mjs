#!/usr/bin/env node
// Helper of the /awm:awm-resume skill: a digest of a task for picking it up again (handoff, subtasks, notes, questions,
// the files to open and `git show --stat` of the linked commits). Read-only: it never claims or changes anything.
//   --task <id>   the task to resume
//   --latest      the newest task of this project in the AWM session state (the skill confirms it with the user)
//   --recover     only the Recovery report (orphaned tasks and worktrees with uncommitted work); no --task needed.
//                 Without it the report is printed before the digest (when there is anything to recover).
//   --json        the structured digest instead of Markdown (with a `recovery` object)
// Exit 0 = done (Markdown or one JSON line on stdout), 1 = bad usage or input, 2 = server, network or git error.
// Dependency-free Node >= 20 ESM; shares the REST helpers (base URL, token) and the session-state folder with the hooks.
import { realpathSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { api, findProject, normalizePath, projectIdentity, stateDir } from '../hooks/scripts/lib.mjs';
import { fetchTask, parseArgs, runCli, UsageError } from './lib/cli.mjs';
import { git, linkedCommitsOf, repoRoot } from './lib/git.mjs';
import {
  buildRecovery,
  LIMITS,
  latestSessionTask,
  nextStep,
  pickFilesToOpen,
  renderRecovery,
  renderResume,
} from './lib/resume.mjs';

const USAGE =
  'usage: node awm-resume.mjs (--task <id> | --latest | --recover) [--json] [--cwd <dir>] [--awm-url <url>]';
const SHA_RE = /^[0-9a-f]{4,64}$/i;

/** `git show --stat` of one commit (the format line, then the file stat), or null when git cannot show it. */
function showCommit(sha, cwd) {
  if (!SHA_RE.test(sha)) return null;
  try {
    return git(['show', '--no-color', '--no-show-signature', '--stat', '--format=%h %s (%an, %ar)', sha, '--'], {
      cwd,
      timeoutMs: 5000,
    }).replace(/\s+$/, '');
  } catch {
    return null;
  }
}

/**
 * The linked commits newest first by commit time (ties keep the list position), then the ones this clone does not
 * have in their list order. One `git show -s` for all of them; if it fails (an unknown sha), one call per sha.
 */
function orderByCommitTime(shas, cwd) {
  const valid = shas.filter((sha) => SHA_RE.test(sha));
  const times = new Map(); // linked sha (as given) -> commit time (seconds)
  // Printed full sha -> commit time, keyed by the `%H` git printed (never by output position).
  const timesOf = (list) => {
    try {
      const out = git(['show', '-s', '--no-color', '--no-show-signature', '--format=%H%x09%ct', ...list, '--'], {
        cwd,
        timeoutMs: 5000,
      });
      return new Map([...out.matchAll(/^([0-9a-f]{40,64})\t(\d+)$/gm)].map((m) => [m[1], Number(m[2])]));
    } catch {
      return null;
    }
  };
  /** The time of `sha` (full or abbreviated) in `printed`, or undefined. */
  const lookup = (printed, sha) => {
    const want = sha.toLowerCase();
    if (printed.has(want)) return printed.get(want);
    for (const [full, t] of printed) if (full.startsWith(want)) return t;
    return undefined;
  };
  const batch = valid.length > 0 ? timesOf(valid) : null;
  for (const sha of valid) {
    const printed = batch ?? timesOf([sha]);
    const t = printed ? lookup(printed, sha) : undefined;
    if (t !== undefined) times.set(sha, t);
  }
  const known = shas.filter((sha) => times.has(sha)).sort((a, b) => times.get(b) - times.get(a));
  return [...known, ...shas.filter((sha) => !times.has(sha))];
}

/** The Recovery report of the project at `cwd`; any failure (board, project, git) leaves the missing part out. */
async function recoveryOf(cwd) {
  let tasks = [];
  try {
    const projects = await api('/api/projects', { timeoutMs: 5000 });
    const project = findProject(projects, projectIdentity(cwd), cwd);
    if (project) tasks = await api(`/api/projects/${encodeURIComponent(project.id)}/tasks`, { timeoutMs: 8000 });
  } catch {
    tasks = [];
  }
  return buildRecovery(tasks, repoRoot(cwd) ?? cwd);
}

async function run(argv) {
  const args = parseArgs(argv, { values: ['task', 'cwd', 'awm-url'], booleans: ['latest', 'json', 'recover'] });
  if (args._.length > 0) throw new UsageError(`unexpected argument ${args._[0]}`);
  if (args.task && args.latest) throw new UsageError('use either --task or --latest, not both');
  if (!args.task && !args.latest && !args.recover)
    throw new UsageError('--task <id>, --latest or --recover is required');
  if (args['awm-url']) process.env.AWM_URL = args['awm-url'];
  const cwd = args.cwd || process.cwd();
  if (args.recover && !args.task && !args.latest) {
    const recovery = await recoveryOf(cwd);
    return args.json ? { recovery } : renderRecovery(recovery) || '## Recovery\nNothing to recover.';
  }

  let taskId = args.task;
  let picked = null;
  if (args.latest) {
    picked = latestSessionTask(stateDir(), projectIdentity(cwd).name);
    if (!picked) throw new UsageError('no recent task for this project in the AWM session state');
    taskId = picked.taskId;
  }

  const task = await fetchTask(taskId);
  const recovery = await recoveryOf(cwd);
  const root = repoRoot(cwd) ?? cwd;
  // Only regular files that really live inside the repository: a symlink (or a symlinked folder in the path) that
  // leads out of it, or one that cannot be resolved, is not offered for reading.
  let realRoot = null;
  try {
    realRoot = normalizePath(realpathSync(root));
  } catch {
    realRoot = null;
  }
  const exists = (rel) => {
    if (realRoot === null) return false;
    try {
      const real = realpathSync(join(root, rel));
      if (!normalizePath(real).startsWith(`${realRoot}/`)) return false;
      const st = statSync(real);
      return st.isFile() ? { size: st.size } : false;
    } catch {
      return false;
    }
  };
  const files = pickFilesToOpen(task, { exists });

  const linked = linkedCommitsOf(task);
  const commits = orderByCommitTime(linked, root)
    .slice(0, LIMITS.commits)
    .map((sha) => ({ sha, text: showCommit(sha, root) }));

  const digest = {
    task,
    picked: picked ? { updatedAt: picked.updatedAt, agentName: picked.agentName } : null,
    nextStep: nextStep(task.subtasks),
    files,
    commits,
    commitsTotal: linked.length,
    recovery,
  };
  if (args.json) return digest;
  const head = renderRecovery(recovery);
  return head ? `${head}\n\n${renderResume(digest)}` : renderResume(digest);
}

await runCli('awm-resume', USAGE, run);
