#!/usr/bin/env node
// The /awm:awm-orchestrate helper: runs a milestone, an epic's children or a list of tasks through parallel task
// orchestrators (one awm:orchestrator subagent per ticket). Read-only: it reads AWM, writes nothing.
//   status  the tickets of the scope in launch groups (running, ready, needs input, waiting, ...) and the free slots
//   next    the prompts of the ready tickets that fit the free slots (all in one message; --batch <n> limits them)
//   brief   the shared-brief skeleton every ticket orchestrator reads first
// Exit 0 = done (result on stdout), 1 = bad usage or input, 2 = server or network error.
// Dependency-free Node >= 20 ESM; shares the REST helpers (base URL, token) and the project lookup with the hooks.
import { api, findProject, projectIdentity } from '../hooks/scripts/lib.mjs';
import { fetchProject, fetchTask, parseArgs, runCli, UsageError } from './lib/cli.mjs';
import {
  AGENT_KINDS,
  agentKindOf,
  applyOpusGuard,
  briefSkeleton,
  buildPrompt,
  DEFAULT_BATCH,
  DEFAULT_LOCK,
  DEFAULT_MAX,
  findMilestone,
  findProjectByRef,
  HARNESS_SUBAGENT_CAP,
  parseTaskIds,
  planWave,
  positiveInt,
  renderStatus,
} from './lib/orchestrate.mjs';

const SCOPE = '(--milestone <name|id> | --parent <taskId> | --tasks <id,id,...>) [--project <name|id>]';
const USAGE = [
  `usage: node awm-orchestrate.mjs status ${SCOPE} [--max <n>] [--running <n>] [--kind auto|flat|nested] [--json]`,
  `       node awm-orchestrate.mjs next ${SCOPE} --brief <file> [--max <n>] [--running <n>] [--batch <n>] [--branch-prefix <p>] [--kind auto|flat|nested] [--model opus|sonnet] [--confirm-opus] [--json]`,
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

function waveOptions(args) {
  try {
    const max = positiveInt(args.max, 'max', DEFAULT_MAX);
    if (max > HARNESS_SUBAGENT_CAP)
      throw new Error(`--max ${max} is above the harness cap of ${HARNESS_SUBAGENT_CAP} concurrent subagents`);
    return {
      max,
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
      'kind',
      'model',
      'awm-url',
    ],
    booleans: ['json', 'confirm-opus'],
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
  const kindFlag = args.kind || 'auto';
  if (!AGENT_KINDS.includes(kindFlag)) throw new UsageError(`--kind must be one of ${AGENT_KINDS.join(', ')}`);
  const model = args.model || 'opus';
  if (!['opus', 'sonnet'].includes(model)) throw new UsageError('--model must be opus or sonnet');
  const kindOf = (t) => agentKindOf(t, kindFlag);
  const { project, scope, tasks } = await loadScope(args);
  const plan = planWave(Array.isArray(tasks) ? tasks : [], opts);

  if (command === 'status') {
    if (!args.json) return renderStatus(plan, scope, kindOf);
    const slim = (t) => ({
      id: t.id,
      title: t.title,
      status: t.status,
      priority: t.priority ?? null,
      isReady: t.isReady !== false,
      blockedBy: t.blockedBy ?? [],
      kind: kindOf(t),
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
    };
  }

  // Each launched ticket in full (the prompt inlines its plan) and the project once (Definition of Done).
  const full = await Promise.all(plan.launch.map((t) => fetchTask(t.id)));
  const withKind = plan.launch.map((t, i) => ({ id: t.id, task: t, detail: full[i], kind: kindOf(full[i] || t) }));
  const guard = applyOpusGuard({
    launch: withKind,
    runningKinds: plan.groups.running.map(kindOf),
    model,
    confirm: Boolean(args['confirm-opus']),
  });
  const dod = guard.launch.length ? ((await fetchProject(project.id)) || {}).definitionOfDone || [] : [];
  const prompts = guard.launch.map(({ task: t, detail, kind }) => ({
    taskId: t.id,
    title: t.title,
    description: `${kind === 'flat' ? 'Implement' : 'Orchestrate'} ticket ${t.id}`,
    kind,
    subagentType: kind === 'flat' ? 'awm:implementer' : 'awm:orchestrator',
    model: kind === 'flat' ? 'sonnet' : model,
    prompt: buildPrompt({
      task: t,
      briefPath: args.brief,
      branch: branchFor(args['branch-prefix'], t.id),
      kind,
      detail,
      dod,
    }),
  }));
  if (args.json)
    return {
      scope,
      running: plan.running,
      max: plan.max,
      slots: plan.slots,
      waitingReady: plan.counts.ready - prompts.length,
      opusWarning: guard.opusWarning,
      heldForOpus: guard.heldForOpus,
      prompts,
    };
  if (prompts.length === 0) {
    return `No ticket to launch (${scope}: ${plan.counts.ready} ready, ${plan.running} running of max ${plan.max}, ${plan.slots} free slot(s)).`;
  }
  const out = [
    ...(guard.opusWarning ? [guard.opusWarning, ''] : []),
    `${prompts.length} prompt(s) for ${scope} (${plan.slots} free slot(s), ${
      plan.batch ? `at most ${plan.batch} per message` : 'launch them all in one message'
    }):`,
  ];
  for (const p of prompts)
    out.push(
      '',
      `----- ${p.taskId} ${JSON.stringify(p.title)} (${p.kind}: subagent_type "${p.subagentType}", model "${p.model}") -----`,
      p.prompt,
    );
  return out.join('\n');
}

await runCli('awm-orchestrate', USAGE, run);
