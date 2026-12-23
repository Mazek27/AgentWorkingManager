#!/usr/bin/env node
import { headSha, isDirty, openReviewSubtasks, reviewGateState } from '../hooks/scripts/gates.mjs';
// Collects what the /awm:awm-handoff skill needs to write a task summary: the task and its activity from AWM, and the
// git changes since the agent claimed the task. Read-only: no agent needed, nothing is written to AWM or the repo.
// Exit 0 = done (one JSON line on stdout), 1 = bad usage or input, 2 = server, network or git error.
// Dependency-free Node >= 20 ESM; shares the REST helpers (base URL, token) with the hooks.
import {
  fetchProject,
  fetchTask,
  fetchTaskActivity,
  fetchToolCalls,
  parseArgs,
  runCli,
  UsageError,
} from './lib/cli.mjs';
import {
  claimTime,
  commitsSince,
  diffFiles,
  hasHead,
  linkedCommitsOf,
  repoRoot,
  resolveBase,
  uncommittedFiles,
  unpushedCommits,
} from './lib/git.mjs';
import { buildHandoffDraft } from './lib/handoff.mjs';

const USAGE = 'usage: node awm-handoff.mjs --task <taskId> [--base <ref>] [--cwd <dir>] [--awm-url <url>]';

/** The project (Definition of Done, gates); null when it cannot be read (the handoff does not depend on it). */
async function readProject(task) {
  if (!task.projectId) return null;
  try {
    return (await fetchProject(task.projectId)) ?? null;
  } catch {
    return null;
  }
}

/** The assignee's traced tool calls; [] without one, with the trace off or unreadable (only drafts friction lines). */
async function readToolCalls(task) {
  if (!task.assignedAgentId) return [];
  try {
    return (await fetchToolCalls(task.assignedAgentId))?.calls ?? [];
  } catch {
    return [];
  }
}

/** `{required, state, model?, problem?}` of the second-model review gate: required = gates.enabled && gates.review.enabled; the rest per reviewGateState (HEAD from the repo, null without one). */
function reviewGate(project, task, cwd) {
  const gates = project?.gates;
  const required = Boolean(gates && gates.enabled === true && gates.review && gates.review.enabled === true);
  let sha = null;
  let dirty = false;
  try {
    sha = headSha(cwd);
    dirty = isDirty(cwd);
  } catch {
    sha = null;
  }
  const record = task.gateCheck ? task.gateCheck.review : null;
  // a forced model only binds when the gate is required
  const review = required ? gates.review : null;
  return { required, ...reviewGateState(review, record, openReviewSubtasks(task), sha, dirty) };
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
  const project = await readProject(task);
  const dod = Array.isArray(project?.definitionOfDone) ? project.definitionOfDone : [];
  const claimedAt = claimTime(task, activity);
  const head = hasHead(top);
  const base = resolveBase({
    cwd: top,
    argBase: args.base,
    since: claimedAt,
    linkedCommits: linkedCommitsOf(task),
    head,
  });
  const diff = diffFiles(top, base.sha, { top });
  const commits = commitsSince(top, base.sha, 50, { top, head });
  const uncommitted = uncommittedFiles(top, { top, head, untracked: diff.untracked });
  let unpushed = null;
  try {
    unpushed = unpushedCommits(top, 50, { top, head });
  } catch {
    unpushed = null; // unknown: the handoff does not depend on it
  }
  const toolCalls = await readToolCalls(task);
  return {
    ...buildHandoffDraft({ task, base, claimedAt, diff, commits, uncommitted, projectDod: dod, unpushed, toolCalls }),
    reviewGate: reviewGate(project, task, top),
  };
}

await runCli('awm-handoff', USAGE, run);
