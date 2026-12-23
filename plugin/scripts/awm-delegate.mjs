#!/usr/bin/env node
// Prints the AWM header of a delegated subagent's prompt for the /awm:awm-delegate skill: the `AWM-Delegate:` marker
// line (the SubagentStart hook registers the subagent with its role and binds it to the task / subtask) and how the
// subagent reports on the board. Read-only: it reads the task (and project) from AWM, writes nothing.
// Exit 0 = done (the header on stdout), 1 = bad usage or input, 2 = server or network error.
// Dependency-free Node >= 20 ESM; shares the REST helpers (base URL, token) with the hooks.
import { fetchProject, fetchTask, parseArgs, runCli, UsageError } from './lib/cli.mjs';
import { AGENT_ROLES, buildBrief, formatContext, normalizeRole, pickSubtask } from './lib/delegate.mjs';
import { repoBrief } from './lib/repo-brief.mjs';

const USAGE = `usage: node awm-delegate.mjs brief --task <taskId> [--subtask <subtaskId>] --role <${AGENT_ROLES.join('|')}> [--full] [--bare] [--awm-url <url>]`;

/** The project (`{}` when it cannot be read: the header then names no project, the context no Definition of Done). */
async function readProject(task) {
  if (!task.projectId) return {};
  try {
    return (await fetchProject(task.projectId)) || {};
  } catch {
    return {};
  }
}

async function run(argv) {
  const args = parseArgs(argv, { values: ['task', 'subtask', 'role', 'awm-url'], booleans: ['full', 'bare'] });
  const [command, ...rest] = args._;
  if (command !== 'brief') throw new UsageError(command ? `unknown command ${command}` : 'a command is required');
  if (rest.length > 0) throw new UsageError(`unexpected argument ${rest[0]}`);
  if (!args.task) throw new UsageError('--task is required');
  if (!args.role) throw new UsageError('--role is required');
  const role = normalizeRole(args.role);
  if (!role) throw new UsageError(`--role must be one of ${AGENT_ROLES.join(', ')}`);
  if (args['awm-url']) process.env.AWM_URL = args['awm-url'];

  const task = await fetchTask(args.task);
  let subtask;
  try {
    subtask = pickSubtask(task, args.subtask);
  } catch (err) {
    throw new UsageError(err.message);
  }
  const project = await readProject(task);
  try {
    const header = buildBrief({
      task: { id: task.id, title: task.title },
      subtask,
      role,
      project: typeof project.name === 'string' ? project.name : '',
      full: Boolean(args.full),
    });
    const context = args.bare
      ? ''
      : formatContext(task, { dod: project.definitionOfDone, subtaskId: subtask ? subtask.id : null });
    return [header, context, repoBrief()].filter(Boolean).join('\n\n');
  } catch (err) {
    throw new UsageError(err.message);
  }
}

await runCli('awm-delegate', USAGE, run);
