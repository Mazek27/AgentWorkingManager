#!/usr/bin/env node
// The /awm:awm-orchestrate helper: runs a milestone, an epic's children or a list of tasks through parallel task
// orchestrators (one awm:orchestrator subagent per ticket). Read-only: it reads AWM, writes nothing.
//   status  the tickets of the scope in launch groups (running, ready, needs input, waiting, ...), the free slots and
//           every open question of the tickets not finished, with its age
//   next    the prompts of the ready tickets that fit the free slots (all in one message; --batch <n> limits them)
//   brief   the shared-brief skeleton every ticket orchestrator reads first
// Exit 0 = done (result on stdout), 1 = bad usage or input, 2 = server or network error.
// Dependency-free Node >= 20 ESM; shares the REST helpers (base URL, token) and the project lookup with the hooks.
import { api, findProject, projectIdentity } from '../hooks/scripts/lib.mjs';
import { parseArgs, runCli, UsageError } from './lib/cli.mjs';
import {
  briefSkeleton,
  buildPrompt,
  DEFAULT_BATCH,
  DEFAULT_LOCK,
  DEFAULT_MAX,
  findMilestone,
  findProjectByRef,
  parseTaskIds,
  planWave,
  positiveInt,
  questionAge,
  renderStatus,
  scopeQuestions,
} from './lib/orchestrate.mjs';

const SCOPE = '(--milestone <name|id> | --parent <taskId> | --tasks <id,id,...>) [--project <name|id>]';
const USAGE = [
  `usage: node awm-orchestrate.mjs status ${SCOPE} [--max <n>] [--running <n>] [--json]`,
  `       node awm-orchestrate.mjs next ${SCOPE} --brief <file> [--max <n>] [--running <n>] [--batch <n>] [--branch-prefix <p>] [--json]`,
  `       node awm-orchestrate.mjs brief [--milestone <name> | --scope <text>] [--project <name>] [--lock <file>]`,
].join('\n');

const get = (path) => api(path, { timeoutMs: 10000 });
const enc = encodeURIComponent;

/** The project: `--project` (id or name) or the cwd's repository, resolved like the hooks do. */
async function resolveProject(ref) {
  const projects = await get('/api/projects');
  if (ref) {
    const p = findProjectByRef(projects, ref);
    if (!p) throw new UsageError(`unknown project ${ref}`);
    return p;
  }
  const cwd = process.cwd();
  const p = findProject(projects, projectIdentity(cwd), cwd);
  if (!p) throw new UsageError(`no AWM project for ${cwd}: pass --project <name|id>`);
  return p;
}

/** The tickets of the scope (`TaskWithCounts[]`, archived ones included) and a short label of the scope. */
async function loadScope(args) {
  const scopes = ['milestone', 'parent', 'tasks'].filter((k) => args[k]);
  if (scopes.length !== 1) throw new UsageError('give exactly one of --milestone, --parent, --tasks');
  const project = await resolveProject(args.project);
  const base = `/api/projects/${enc(project.id)}/tasks?includeArchived=true`;
  if (args.milestone) {
    const milestone = findMilestone(await get(`/api/projects/${enc(project.id)}/milestones`), args.milestone);
    if (!milestone) throw new UsageError(`unknown milestone ${args.milestone} in project ${project.name}`);
    return {
      project,
      scope: `milestone "${milestone.name}"`,
      tasks: await get(`${base}&milestone=${enc(milestone.id)}`),
    };
  }
  if (args.parent)
    return { project, scope: `children of #${args.parent}`, tasks: await get(`${base}&parent=${enc(args.parent)}`) };
  const ids = parseTaskIds(args.tasks);
  if (ids.length === 0) throw new UsageError('--tasks needs at least one task id');
  const all = await get(base);
  const byId = new Map((Array.isArray(all) ? all : []).map((t) => [t.id, t]));
  const missing = ids.filter((id) => !byId.has(id));
  if (missing.length) throw new UsageError(`not a live task of project ${project.name}: ${missing.join(', ')}`);
  return { project, scope: `tasks ${ids.join(', ')}`, tasks: ids.map((id) => byId.get(id)) };
}

/**
 * The open questions of the scope's unfinished tickets (scopeQuestions), read with one request only when a ticket
 * counts any (`openQuestions`); null when the request fails, so the status still prints and says so.
 */
async function loadQuestions(project, plan) {
  const any = Object.entries(plan.groups).some(
    ([key, list]) => key !== 'finished' && list.some((t) => (t.openQuestions || 0) > 0),
  );
  if (!any) return [];
  try {
    return scopeQuestions(plan, await get(`/api/projects/${enc(project.id)}/questions?status=open`));
  } catch {
    return null;
  }
}

function waveOptions(args) {
  try {
    return {
      max: positiveInt(args.max, 'max', DEFAULT_MAX),
      batch: positiveInt(args.batch, 'batch', DEFAULT_BATCH),
      running: args.running === undefined ? undefined : args.running === '0' ? 0 : positiveInt(args.running, 'running'),
    };
  } catch (err) {
    throw new UsageError(err.message);
  }
}

/** A branch name for a ticket: `<prefix><id>` with the id made git-safe. */
const branchFor = (prefix, id) => (prefix ? `${prefix}${String(id).replace(/[^A-Za-z0-9._-]/g, '-')}` : '');

async function run(argv) {
  const args = parseArgs(argv, {
    values: [
      'milestone',
      'parent',
      'tasks',
      'project',
      'max',
      'running',
      'batch',
      'brief',
      'branch-prefix',
      'lock',
      'scope',
      'awm-url',
    ],
    booleans: ['json'],
  });
  const [command, ...rest] = args._;
  if (!['status', 'next', 'brief'].includes(command))
    throw new UsageError(command ? `unknown command ${command}` : 'a command is required');
  if (rest.length > 0) throw new UsageError(`unexpected argument ${rest[0]}`);
  if (args['awm-url']) process.env.AWM_URL = args['awm-url'];

  if (command === 'brief') {
    if (args.milestone && args.scope) throw new UsageError('use either --milestone or --scope, not both');
    const scope = args.milestone ? `milestone "${args.milestone}"` : args.scope;
    return briefSkeleton({ scope, lock: args.lock || DEFAULT_LOCK, project: args.project || '<project>' });
  }

  if (command === 'next' && !args.brief)
    throw new UsageError('next needs --brief <file> (write it with the brief command first)');
  const opts = waveOptions(args);
  const { project, scope, tasks } = await loadScope(args);
  const plan = planWave(Array.isArray(tasks) ? tasks : [], opts);

  if (command === 'status') {
    const questions = await loadQuestions(project, plan);
    if (!args.json) return renderStatus(plan, scope, { questions });
    const slim = (t) => ({
      id: t.id,
      title: t.title,
      status: t.status,
      priority: t.priority ?? null,
      isReady: t.isReady !== false,
      blockedBy: t.blockedBy ?? [],
    });
    return {
      project: { id: project.id, name: project.name },
      scope,
      max: plan.max,
      running: plan.running,
      slots: plan.slots,
      counts: plan.counts,
      groups: Object.fromEntries(Object.entries(plan.groups).map(([k, list]) => [k, list.map(slim)])),
      launch: plan.launch.map((t) => t.id),
      questions:
        questions === null
          ? null
          : questions.map((q) => ({
              id: q.id,
              taskId: q.taskId,
              subtaskId: q.subtaskId ?? null,
              question: q.question,
              options: q.options ?? null,
              askedByName: q.askedByName ?? null,
              createdAt: q.createdAt,
              age: questionAge(q.createdAt),
            })),
    };
  }

  const prompts = plan.launch.map((t) => ({
    taskId: t.id,
    title: t.title,
    description: `Orchestrate ticket ${t.id}`,
    prompt: buildPrompt({ task: t, briefPath: args.brief, branch: branchFor(args['branch-prefix'], t.id) }),
  }));
  if (args.json)
    return {
      scope,
      running: plan.running,
      max: plan.max,
      slots: plan.slots,
      waitingReady: plan.counts.ready - prompts.length,
      prompts,
    };
  if (prompts.length === 0) {
    return `No ticket to launch (${scope}: ${plan.counts.ready} ready, ${plan.running} running of max ${plan.max}, ${plan.slots} free slot(s)).`;
  }
  const out = [
    `${prompts.length} prompt(s) for ${scope} (${plan.slots} free slot(s), ${
      plan.batch ? `at most ${plan.batch} per message` : 'launch them all in one message'
    }):`,
  ];
  for (const p of prompts) out.push('', `----- ${p.taskId} ${JSON.stringify(p.title)} -----`, p.prompt);
  return out.join('\n');
}

await runCli('awm-orchestrate', USAGE, run);
