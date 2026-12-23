#!/usr/bin/env node
// Counts or a few rows of a project's tasks, so a large board never lands in an agent's context. Read only.
// Exit 0 = done (text on stdout), 1 = bad usage or input, 2 = server or network error.
// Dependency-free Node >= 20 ESM; shares the REST helpers (base URL, token) and the project lookup with the hooks.
import { agentHeaders, api, findProject, projectIdentity } from '../hooks/scripts/lib.mjs';
import { parseArgs, runCli, UsageError } from './lib/cli.mjs';
import { findMilestone, findProjectByRef } from './lib/orchestrate.mjs';
import { byAssignee, DEFAULT_LIMIT, renderCounts, renderList } from './lib/tasks.mjs';

const USAGE =
  'usage: node awm-tasks.mjs [--project <name|id>] [--list] [--status <s,s>] [--priority <p,p>] [--milestone <name|id|none>] [--assignee <name|id|none>] [--q <text>] [--limit <n>] [--archived] [--agent <agentId>]';
const FILTERS = ['status', 'priority', 'milestone', 'assignee', 'q', 'limit'];
const enc = encodeURIComponent;

async function run(argv) {
  const args = parseArgs(argv, { values: ['project', 'agent', ...FILTERS], booleans: ['list', 'archived'] });
  if (args._.length) throw new UsageError(`unknown argument ${args._[0]}`);
  const limit = args.limit === undefined ? DEFAULT_LIMIT : Number(args.limit);
  if (!Number.isInteger(limit) || limit < 1) throw new UsageError('--limit must be a positive integer');

  const headers = agentHeaders(args.agent || process.env.AWM_AGENT_ID || '');
  const get = (path) => api(path, { headers, timeoutMs: 10000 });

  const projects = await get('/api/projects');
  const cwd = process.cwd();
  const project = args.project
    ? findProjectByRef(projects, args.project)
    : findProject(projects, projectIdentity(cwd), cwd);
  if (!project) throw new UsageError(`no AWM project for ${args.project || cwd}: pass --project <name|id>`);
  const base = `/api/projects/${enc(project.id)}`;

  const list = args.list || FILTERS.some((f) => args[f] !== undefined);
  const milestones = !list || args.milestone ? await get(`${base}/milestones`) : [];

  const query = new URLSearchParams({ view: 'card' });
  if (args.archived) query.set('includeArchived', 'true');
  for (const f of ['status', 'priority', 'q']) if (args[f]) query.set(f, args[f]);
  if (args.milestone) {
    const none = args.milestone.toLowerCase() === 'none';
    const id = none ? 'none' : findMilestone(milestones, args.milestone)?.id;
    if (!id) throw new UsageError(`unknown milestone ${args.milestone} in project ${project.name}`);
    query.set('milestone', id);
  }
  const tasks = await get(`${base}/tasks?${query}`);

  const opts = { limit, archived: args.archived };
  return list
    ? renderList(project, byAssignee(tasks, args.assignee), opts)
    : renderCounts(project, tasks, milestones, opts);
}

await runCli('awm-tasks', USAGE, run);
