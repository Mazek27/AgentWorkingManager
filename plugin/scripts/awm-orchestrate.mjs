#!/usr/bin/env node
// The /awm:awm-orchestrate helper: runs a milestone, an epic's children or a list of tasks through parallel task
// orchestrators (one awm:orchestrator subagent per ticket). It reads AWM and writes nothing there; its only write is the
// wave state file (wave-state.json next to the shared brief) that lets a new session resume the wave.
//   status  the tickets of the scope in launch groups (running, ready, needs input, waiting, ...), the free slots, the
//           parked agents (kind, target, age) and every open question of the tickets, with its age
//   next    the prompts of the ready tickets that fit the free slots (all in one message; --batch <n> limits them),
//           each flat or nested with the reason (kindDecision)
//   brief   the shared-brief skeleton every ticket orchestrator reads first
//   state   show | set | lease | deploy | resume the wave state file (`next --brief` records each launched ticket in it);
//           resume answers `parked` (with the harness agent id and the resume text), not `relaunch`, for a parked ticket
// `status --brief` also counts the merges on the main branch since the recorded batch deploy (git fetch + rev-list).
// Exit 0 = done (result on stdout), 1 = bad usage or input, 2 = server or network error.
// Dependency-free Node >= 20 ESM; shares the REST helpers (base URL, token) and the project lookup with the hooks.
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { api, findProject, projectIdentity } from '../hooks/scripts/lib.mjs';
import { fetchProject, fetchTask, parseArgs, runCli, UsageError } from './lib/cli.mjs';
import { git } from './lib/git.mjs';
import {
  AGENT_KINDS,
  applyOpusGuard,
  argsFromState,
  briefSkeleton,
  buildPrompt,
  classifyResume,
  DEFAULT_BATCH,
  DEFAULT_LOCK,
  DEFAULT_MAX,
  DEPLOY_MODES,
  findMilestone,
  findProjectByRef,
  flatModel,
  HARNESS_SUBAGENT_CAP,
  hasOpusStep,
  kindDecision,
  mergeState,
  parkedEntries,
  parseState,
  parseTaskIds,
  planWave,
  positiveInt,
  questionAge,
  renderResume,
  renderState,
  renderStatus,
  STATE_FILE,
  scopeFlags,
  scopeFromArgs,
  scopeQuestions,
  TICKET_STATUSES,
} from './lib/orchestrate.mjs';
import { repoBrief } from './lib/repo-brief.mjs';

const SCOPE = '(--milestone <name|id> | --parent <taskId> | --tasks <id,id,...>) [--project <name|id>]';
const USAGE = [
  `usage: node awm-orchestrate.mjs status ${SCOPE} [--max <n>] [--running <n>] [--kind auto|flat|nested] [--brief <file> | --state <file>] [--json]`,
  `       node awm-orchestrate.mjs next ${SCOPE} --brief <file> [--max <n>] [--running <n>] [--batch <n>] [--branch-prefix <p>] [--kind auto|flat|nested] [--model sonnet|opus] [--confirm-opus] [--orchestrator <taskId>] [--no-state] [--state <file>] [--json]`,
  `       node awm-orchestrate.mjs brief [--milestone <name> | --scope <text>] [--project <name>] [--lock <file>] [--deploy ticket|batch]`,
  '       node awm-orchestrate.mjs state show (--brief <file> | --state <file>) [--json]',
  '       node awm-orchestrate.mjs state set (--brief <file> | --state <file>) --task <id> [--status launched|done|failed|released] [--agent <id>] [--agent-name <n>] [--worktree <path>] [--branch <b>] [--note <t>]',
  '       node awm-orchestrate.mjs state lease (--brief <file> | --state <file>) (--name merge-deploy [--token <t>] [--task <id>] | --clear)',
  '       node awm-orchestrate.mjs state deploy (--brief <file> | --state <file>) --sha <sha>',
  '       node awm-orchestrate.mjs state resume (--brief <file> | --state <file>) [--json]',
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
 * The open questions of the scope's tickets (scopeQuestions), read with one request only when a ticket
 * counts any (`openQuestions`); null when the request fails, so the status still prints and says so.
 */
async function loadQuestions(project, plan) {
  const any = Object.values(plan.groups)
    .flat()
    .some((t) => (t.openQuestions || 0) > 0);
  if (!any) return [];
  try {
    return scopeQuestions(plan, await get(`/api/projects/${enc(project.id)}/questions?status=open`));
  } catch {
    return null;
  }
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

/** The state file path: `--state`, else wave-state.json next to `--brief`; throws UsageError when neither is given. */
function statePath(args) {
  if (args.state) return resolve(args.state);
  if (args.brief) return join(dirname(resolve(args.brief)), STATE_FILE);
  throw new UsageError('give --brief <file> or --state <file>');
}

/** The parsed state file, or null when it does not exist. */
function readState(file) {
  let text;
  try {
    text = readFileSync(file, 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw err;
  }
  try {
    return parseState(JSON.parse(text));
  } catch (err) {
    throw new Error(`${file}: ${err.message}`);
  }
}

/** Merges `patch` into the state file and writes it atomically (tmp file + rename). Returns the new state. */
function updateState(file, patch) {
  const next = mergeState(readState(file), patch);
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(next, null, 2)}\n`);
  renameSync(tmp, file);
  return next;
}

/** Records the returned prompts' tickets as launched in the state file; a write failure only warns. */
function recordLaunched(args, project, prompts) {
  const now = new Date().toISOString();
  const tickets = {};
  for (const p of prompts)
    tickets[p.taskId] = {
      status: 'launched',
      branch: branchFor(args['branch-prefix'], p.taskId),
      launchedAt: now,
      kind: p.kind,
      subagentType: p.subagentType,
      model: p.model,
    };
  try {
    updateState(statePath(args), {
      scope: scopeFromArgs(args),
      project: project.id,
      brief: resolve(args.brief),
      orchestratorTaskId: args.orchestrator,
      tickets,
    });
  } catch (err) {
    process.stderr.write(`awm-orchestrate: wave state not written: ${err.message}\n`);
  }
}

/**
 * The wave's last batch deploy and how many commits of the remote main branch's first-parent history (one per merge)
 * came after it; `undeployed` null when git cannot tell (not a repository, unknown sha, no origin/HEAD).
 */
function deployStatus(args) {
  const deployed = readState(statePath(args))?.deployed;
  if (!deployed) return { sha: null, at: null, undeployed: null };
  try {
    git(['fetch', '--quiet', 'origin']);
  } catch {
    process.stderr.write('awm-orchestrate: git fetch failed, the undeployed count may be old\n');
  }
  let undeployed = null;
  try {
    undeployed = Number(git(['rev-list', '--count', '--first-parent', `${deployed.sha}..origin/HEAD`]).trim());
  } catch {
    // reported as unknown
  }
  return { ...deployed, undeployed };
}

async function runState(args, sub) {
  if (!['show', 'set', 'lease', 'deploy', 'resume'].includes(sub))
    throw new UsageError(sub ? `unknown state subcommand ${sub}` : 'state needs show, set, lease, deploy or resume');
  const file = statePath(args);
  if (sub === 'set') {
    if (!args.task) throw new UsageError('state set needs --task <id>');
    if (args.status && !TICKET_STATUSES.includes(args.status))
      throw new UsageError(`--status must be one of ${TICKET_STATUSES.join(', ')}`);
    const state = updateState(file, {
      tickets: {
        [args.task]: {
          status: args.status,
          agentId: args.agent,
          agentName: args['agent-name'],
          worktree: args.worktree,
          branch: args.branch,
          note: args.note,
        },
      },
    });
    return `${file}: ${args.task} ${state.tickets[args.task].status || '(no status)'}`;
  }
  if (sub === 'lease') {
    if (args.clear) {
      updateState(file, { lease: null });
      return `${file}: lease cleared`;
    }
    if (!args.name) throw new UsageError('state lease needs --name <lease> or --clear');
    updateState(file, {
      lease: {
        name: args.name,
        ...(args.token ? { token: args.token } : {}),
        ...(args.task ? { holderTaskId: args.task } : {}),
        at: new Date().toISOString(),
      },
    });
    return `${file}: lease ${args.name} recorded`;
  }
  if (sub === 'deploy') {
    // Validated here: the value later reaches a git argument list.
    if (!/^[0-9a-f]{7,40}$/i.test(args.sha || '')) throw new UsageError('state deploy needs --sha <commit sha>');
    updateState(file, { deployed: { sha: args.sha, at: new Date().toISOString() } });
    return `${file}: deployed ${args.sha} recorded`;
  }
  const state = readState(file);
  if (!state) throw new UsageError(`no wave state at ${file}`);
  if (sub === 'show') return args.json ? state : renderState(state);
  const { project, scope, tasks } = await loadScope(argsFromState(state));
  // The list items lack the resume text and the harness agent id: read the detail of the recorded parked tickets.
  const full = await Promise.all(
    tasks.map(async (t) =>
      state.tickets[t.id] && t.parked?.length ? { ...t, parked: (await fetchTask(t.id)).parked } : t,
    ),
  );
  const rows = classifyResume(state, full);
  if (args.json)
    return {
      project: { id: project.id, name: project.name },
      scope,
      scopeFlags: scopeFlags(state),
      brief: state.brief,
      rows,
    };
  return renderResume(state, rows);
}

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
      'state',
      'orchestrator',
      'task',
      'status',
      'agent',
      'agent-name',
      'worktree',
      'branch',
      'note',
      'name',
      'token',
      'deploy',
      'sha',
    ],
    booleans: ['json', 'confirm-opus', 'no-state', 'clear'],
  });
  const [command, ...rest] = args._;
  if (!['status', 'next', 'brief', 'state'].includes(command))
    throw new UsageError(command ? `unknown command ${command}` : 'a command is required');
  if (command !== 'state' && rest.length > 0) throw new UsageError(`unexpected argument ${rest[0]}`);
  if (command === 'state' && rest.length > 1) throw new UsageError(`unexpected argument ${rest[1]}`);
  if (args['awm-url']) process.env.AWM_URL = args['awm-url'];

  if (command === 'brief') {
    if (args.milestone && args.scope) throw new UsageError('use either --milestone or --scope, not both');
    const scope = args.milestone ? `milestone "${args.milestone}"` : args.scope;
    const deploy = args.deploy || 'ticket';
    if (!DEPLOY_MODES.includes(deploy)) throw new UsageError(`--deploy must be one of ${DEPLOY_MODES.join(', ')}`);
    const skeleton = briefSkeleton({
      scope,
      lock: args.lock || DEFAULT_LOCK,
      project: args.project || '<project>',
      deploy,
    });
    return [skeleton, repoBrief()].filter(Boolean).join('\n\n');
  }

  if (command === 'state') return runState(args, rest[0]);

  if (command === 'next' && !args.brief)
    throw new UsageError('next needs --brief <file> (write it with the brief command first)');
  const opts = waveOptions(args);
  const kindFlag = args.kind || 'auto';
  if (!AGENT_KINDS.includes(kindFlag)) throw new UsageError(`--kind must be one of ${AGENT_KINDS.join(', ')}`);
  const model = args.model || 'sonnet';
  if (!['opus', 'sonnet'].includes(model)) throw new UsageError('--model must be opus or sonnet');
  const decide = (t) => kindDecision(t, kindFlag);
  const kindOf = (t) => decide(t).kind;
  const { project, scope, tasks } = await loadScope(args);
  const plan = planWave(Array.isArray(tasks) ? tasks : [], opts);

  if (command === 'status') {
    const questions = await loadQuestions(project, plan);
    const deploy = args.brief || args.state ? deployStatus(args) : null;
    if (!args.json) return renderStatus(plan, scope, { questions, kindOf, deploy });
    const slim = (t) => ({
      id: t.id,
      title: t.title,
      status: t.status,
      priority: t.priority ?? null,
      isReady: t.isReady !== false,
      blockedBy: t.blockedBy ?? [],
      ...decide(t),
    });
    const parked = parkedEntries(plan);
    return {
      project: { id: project.id, name: project.name },
      scope,
      max: plan.max,
      running: plan.running,
      slots: plan.slots,
      counts: plan.counts,
      ...(deploy ? { deploy } : {}),
      ...(parked.length ? { parked } : {}),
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

  // Each launched ticket in full (the prompt inlines its plan) and the project once (Definition of Done).
  const full = await Promise.all(plan.launch.map((t) => fetchTask(t.id)));
  const withKind = plan.launch.map((t, i) => {
    const { kind, reason } = decide(full[i] || t);
    const agentModel = kind === 'nested' ? model : flatModel(full[i] || t);
    return { id: t.id, task: t, detail: full[i], kind, reason, model: agentModel };
  });
  const guard = applyOpusGuard({
    launch: withKind,
    runningKinds: plan.groups.running.map(kindOf),
    runningFlatOpus: plan.groups.running.filter((t) => kindOf(t) === 'flat' && hasOpusStep(t)).length,
    model,
    confirm: Boolean(args['confirm-opus']),
  });
  const dod = guard.launch.length ? ((await fetchProject(project.id)) || {}).definitionOfDone || [] : [];
  const prompts = guard.launch.map(({ task: t, detail, kind, reason, model: agentModel }) => ({
    taskId: t.id,
    title: t.title,
    description: `${kind === 'flat' ? 'Implement' : 'Orchestrate'} ticket ${t.id}`,
    kind,
    reason,
    subagentType: kind === 'flat' ? 'awm:implementer' : 'awm:orchestrator',
    model: agentModel,
    prompt: buildPrompt({
      task: t,
      briefPath: args.brief,
      branch: branchFor(args['branch-prefix'], t.id),
      kind,
      detail,
      dod,
    }),
  }));
  if (prompts.length > 0 && !args['no-state']) recordLaunched(args, project, prompts);
  const onSonnet = prompts.filter((p) => p.kind === 'nested' && p.model === 'sonnet').map((p) => p.taskId);
  const modelWarning = onSonnet.length
    ? `Warning: nested ticket(s) ${onSonnet.join(', ')} launch their orchestrator on sonnet, which ends unfinished more often than opus (9.1% vs 2.1%); rerun \`next\` with \`--model opus\`.`
    : null;
  if (args.json)
    return {
      scope,
      running: plan.running,
      max: plan.max,
      slots: plan.slots,
      waitingReady: plan.counts.ready - prompts.length,
      opusWarning: guard.opusWarning,
      heldForOpus: guard.heldForOpus,
      modelWarning,
      prompts,
    };
  if (prompts.length === 0) {
    return `No ticket to launch (${scope}: ${plan.counts.ready} ready, ${plan.running} running of max ${plan.max}, ${plan.slots} free slot(s)).`;
  }
  const out = [
    ...(guard.opusWarning ? [guard.opusWarning, ''] : []),
    ...(modelWarning ? [modelWarning, ''] : []),
    `${prompts.length} prompt(s) for ${scope} (${plan.slots} free slot(s), ${
      plan.batch ? `at most ${plan.batch} per message` : 'launch them all in one message'
    }):`,
  ];
  for (const p of prompts)
    out.push(
      '',
      `----- ${p.taskId} ${JSON.stringify(p.title)} (${p.kind}, ${p.reason}: subagent_type "${p.subagentType}", model "${p.model}") -----`,
      p.prompt,
    );
  return out.join('\n');
}

await runCli('awm-orchestrate', USAGE, run);
