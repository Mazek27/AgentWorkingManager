import path from 'node:path';
import type {
  AgentControl,
  ClaimTaskResult,
  LabelWithCount,
  ProjectWithCounts,
  TaskDetail,
  TaskWithCounts,
  Worker,
} from '@awm/shared';
import { describe, expect, it, vi } from 'vitest';
import { CliError } from '../cli/client.js';
import type { WorkerApi } from './api.js';
import { type WorkerGit, worktreePath } from './git.js';
import { cleanupWorktrees, HEARTBEAT_MS, runWorker, shortHostname } from './loop.js';
import { parseWorkerOptions, type WorkerFlags } from './options.js';
import { installedPluginsPath, preflight, registryHasAwm } from './preflight.js';
import type { RunTask, RunTaskResult, WorkerDeps, WorkerOptions } from './types.js';

const ROOT = path.resolve('/repo');
const HOME = path.resolve('/home/u');
const REGISTRY = JSON.stringify({ version: 2, plugins: { 'awm@awm': [{ scope: 'user', installPath: '/x' }] } });

const NORMAL: AgentControl = {
  paused: false,
  pauseReason: null,
  pausedBy: null,
  pausedAt: null,
  stopRequested: false,
  stopReason: null,
  stopRequestedAt: null,
};
const PAUSED: AgentControl = {
  ...NORMAL,
  paused: true,
  pausedBy: 'Karol',
  pausedAt: '2026-01-01T00:00:00.000Z',
  pauseReason: 'lunch',
};
const STOP: AgentControl = {
  ...NORMAL,
  stopRequested: true,
  stopReason: 'enough',
  stopRequestedAt: '2026-01-01T00:00:00.000Z',
};

function task(id: string, over: Partial<TaskWithCounts> = {}): TaskWithCounts {
  return {
    id,
    key: null,
    title: `Task ${id}`,
    status: 'todo',
    priority: 'p2',
    position: 1,
    createdAt: '2026-01-01T00:00:00.000Z',
    assignedAgentId: null,
    assignedAgent: null,
    isReady: true,
    orphaned: false,
    archivedAt: null,
    deletedAt: null,
    ...over,
  } as TaskWithCounts;
}

interface Fake {
  deps: WorkerDeps;
  api: WorkerApi & Record<string, ReturnType<typeof vi.fn>>;
  logs: string[];
  out: string[];
  sleeps: number[];
  intervals: Array<{ ms: number; fn: () => void; stopped: boolean }>;
  signal: (sig: NodeJS.Signals) => void;
  exit: ReturnType<typeof vi.fn>;
}

interface FakeSetup {
  project?: Partial<ProjectWithCounts>;
  labels?: LabelWithCount[];
  tasks?: TaskWithCounts[] | (() => TaskWithCounts[]);
  /** Heartbeat answers in order; the last one repeats. */
  controls?: Array<AgentControl | null>;
  claim?: (agentId: string, taskId: string) => ClaimTaskResult;
  runTask?: RunTask;
  workersRoute404?: boolean;
  exec?: (cmd: string, args: string[]) => { code: number | null; stdout?: string; stderr?: string };
  registry?: string | null;
  /** `deps.fs.exists` (default: everything exists). */
  exists?: (p: string) => boolean;
  workers?: Worker[];
  git?: Partial<WorkerGit>;
  getTask?: (id: string) => TaskDetail;
}

function fake(setup: FakeSetup = {}): Fake {
  const logs: string[] = [];
  const out: string[] = [];
  const sleeps: number[] = [];
  const intervals: Fake['intervals'] = [];
  let signalHandler: (sig: NodeJS.Signals) => void = () => {};
  const controls = [...(setup.controls ?? [NORMAL])];
  const project = {
    id: 'P1',
    name: 'proj',
    rootPath: ROOT,
    rootPaths: [],
    reviewRequired: true,
    ...setup.project,
  } as ProjectWithCounts;
  const api = {
    baseUrl: 'http://awm.test',
    token: undefined,
    health: vi.fn(async () => ({ status: 'ok', name: 'awm' })),
    listWorkers: vi.fn(async () => {
      if (setup.workersRoute404) throw new CliError('Not found', 1, 404);
      return setup.workers ?? [];
    }),
    projects: vi.fn(async () => [project]),
    labels: vi.fn(
      async () =>
        setup.labels ?? [
          { id: 'L1', projectId: 'P1', name: 'ready-for-agent', color: 'green', taskCount: 1 } as LabelWithCount,
        ],
    ),
    setReviewGate: vi.fn(async () => ({ ...project, reviewRequired: true })),
    register: vi.fn(async (input: { slot: number; host: string }) => {
      return {
        agentId: `A${input.slot}`,
        agentName: `worker-${input.host}-${input.slot}`,
        projectId: 'P1',
        reviewRequired: true,
        labelId: 'L1',
      };
    }),
    stopped: vi.fn(async () => undefined),
    heartbeat: vi.fn(async () => (controls.length > 1 ? controls.shift()! : controls[0]!)),
    stopAck: vi.fn(async () => undefined),
    listTasks: vi.fn(async () => (typeof setup.tasks === 'function' ? setup.tasks() : (setup.tasks ?? []))),
    getTask: vi.fn(async (id: string) => {
      if (setup.getTask) return setup.getTask(id);
      throw new CliError('Task not found', 1, 404);
    }),
    claim: vi.fn(async (agentId: string, taskId: string) =>
      setup.claim
        ? setup.claim(agentId, taskId)
        : ({ ...task(taskId), assignedAgentId: agentId, status: 'in_progress' } as unknown as ClaimTaskResult),
    ),
    release: vi.fn(async (_a: string, taskId: string) => ({ ...task(taskId) }) as unknown as TaskDetail),
    addNote: vi.fn(async () => undefined),
    updateTask: vi.fn(async () => ({}) as TaskDetail),
    startRun: vi.fn(),
    updateRun: vi.fn(),
    runsOf: vi.fn(async () => []),
  };
  const git: WorkerGit = {
    isRepo: async () => true,
    objectsDir: async (dir) => `${dir}/.git/objects`,
    hasRemote: async () => true,
    originUrl: async () => 'git@github.com:o/r.git',
    remoteHasBranch: async () => true,
    addWorktree: async () => {},
    removeWorktree: async () => {},
    addClone: async () => {},
    removeClone: async () => {},
    listWorkerDirs: async () => [],
    prune: async () => {},
    listWorktrees: async () => [],
    aheadCount: async () => 0,
    ...setup.git,
  };
  const exit = vi.fn();
  const deps: WorkerDeps = {
    api: api as unknown as WorkerApi,
    git,
    exec: async (cmd, args) => {
      const r = setup.exec?.(cmd, args) ?? { code: 0 };
      return { code: r.code, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
    },
    spawn: (() => {
      throw new Error('no spawn in tests');
    }) as unknown as WorkerDeps['spawn'],
    clock: () => new Date('2026-01-01T00:00:00.000Z'),
    sleep: async (ms) => {
      sleeps.push(ms);
    },
    every: (ms, fn) => {
      const entry = { ms, fn, stopped: false };
      intervals.push(entry);
      return () => {
        entry.stopped = true;
      };
    },
    log: (line) => logs.push(line),
    out: (text) => out.push(text),
    runTask: setup.runTask ?? (async () => ({ outcome: 'in_review' })),
    env: {},
    host: 'box',
    pid: 42,
    version: '0.1.0',
    homedir: HOME,
    fs: {
      exists: setup.exists ?? (() => true),
      readText: (p) =>
        p === installedPluginsPath({}, HOME) ? (setup.registry === undefined ? REGISTRY : setup.registry) : null,
    },
    onSignal: (handler) => {
      signalHandler = handler;
      return () => {
        signalHandler = () => {};
      };
    },
    exit,
  };
  return { deps, api: api as Fake['api'], logs, out, sleeps, intervals, signal: (s) => signalHandler(s), exit };
}

const opts = (flags: WorkerFlags = {}): WorkerOptions => parseWorkerOptions({ root: ROOT, ...flags }, null, {}, ROOT);

describe('runWorker --once', () => {
  it('registers one slot, skips a conflicting claim, runs the next task and exits 0 on in_review', async () => {
    const f = fake({
      tasks: [task('t1', { priority: 'p0' }), task('t2')],
      claim: (agentId, taskId) => {
        if (taskId === 't1') throw new CliError('Task is held by someone', 1, 409);
        return { ...task(taskId), assignedAgentId: agentId } as unknown as ClaimTaskResult;
      },
    });
    const runTask = vi.fn<RunTask>(async () => ({ outcome: 'in_review', prUrl: 'https://gh/pr/1' }));
    f.deps.runTask = runTask;
    const code = await runWorker(opts({ once: true, concurrency: '3' }), f.deps);
    expect(code).toBe(0);
    expect(f.api.register).toHaveBeenCalledTimes(1);
    expect(f.api.register.mock.calls[0]![0]).toMatchObject({
      project: 'P1',
      host: 'box',
      slot: 1,
      pid: 42,
      version: '0.1.0',
      label: 'ready-for-agent',
      rootPath: ROOT,
      repoUrl: 'git@github.com:o/r.git',
    });
    expect(f.api.claim.mock.calls.map((c) => c[1])).toEqual(['t1', 't2']);
    expect(runTask).toHaveBeenCalledTimes(1);
    const [slot, claimed, ctx] = runTask.mock.calls[0]!;
    expect(slot).toEqual({ slot: 1, agentId: 'A1', agentName: 'worker-box-1', projectId: 'P1', labelId: 'L1' });
    expect(claimed.id).toBe('t2');
    expect(ctx.project).toEqual({ id: 'P1', name: 'proj' });
    expect(ctx.signal.aborted).toBe(false);
    expect(ctx.control()).toEqual(NORMAL);
    expect(f.api.stopped).toHaveBeenCalledWith('A1', '--once: in_review');
    expect(f.logs.join('\n')).toMatch(/--concurrency ignored/);
  });

  it('exits 1 when the outcome is not in_review', async () => {
    const f = fake({ tasks: [task('t1')], runTask: async () => ({ outcome: 'failed', error: 'tests red' }) });
    expect(await runWorker(opts({ once: true }), f.deps)).toBe(1);
  });

  it('releases the task and exits 1 when runTask throws', async () => {
    const f = fake({ tasks: [task('t1')] });
    f.deps.runTask = async () => {
      throw new Error('POST /api/workers/A1/runs: 409 open run exists');
    };
    expect(await runWorker(opts({ once: true }), f.deps)).toBe(1);
    expect(f.api.release).toHaveBeenCalledWith(
      'A1',
      't1',
      expect.stringContaining('the run failed before it finished: POST /api/workers/A1/runs'),
    );
    expect(f.api.stopped).toHaveBeenCalledWith('A1', '--once: failed');
  });

  it('polls until a task appears, tolerating a 204 heartbeat and a failed poll', async () => {
    let polls = 0;
    const f = fake({
      controls: [null],
      tasks: () => {
        polls += 1;
        if (polls === 1) throw new CliError('AWM server not reachable', 2);
        return polls < 3 ? [] : [task('late')];
      },
    });
    expect(await runWorker(opts({ once: true, poll: '7' }), f.deps)).toBe(0);
    expect(f.sleeps).toEqual([7000, 7000]);
    expect(f.logs.join('\n')).toMatch(/poll failed: AWM server not reachable/);
  });
});

describe('runWorker control', () => {
  it('idles while paused (claims nothing), then resumes', async () => {
    const f = fake({ controls: [PAUSED, PAUSED, NORMAL], tasks: [task('t1')] });
    expect(await runWorker(opts({ once: true }), f.deps)).toBe(0);
    expect(f.api.listTasks).toHaveBeenCalledTimes(1);
    expect(f.sleeps).toHaveLength(2);
    const log = f.logs.join('\n');
    expect(log.match(/paused by Karol: lunch/g)).toHaveLength(1);
    expect(log).toMatch(/resumed/);
  });

  it('on a stop request releases what the slot holds, acknowledges and exits', async () => {
    const f = fake({
      controls: [STOP],
      tasks: [task('held', { assignedAgentId: 'A1', status: 'in_progress' }), task('free')],
    });
    const runTask = vi.fn<RunTask>();
    f.deps.runTask = runTask;
    expect(await runWorker(opts(), f.deps)).toBe(0);
    expect(runTask).not.toHaveBeenCalled();
    expect(f.api.release).toHaveBeenCalledWith('A1', 'held', 'stopped from the board: enough');
    expect(f.api.stopAck).toHaveBeenCalledWith('A1', ['held']);
    expect(f.api.stopped).toHaveBeenCalledWith('A1', 'stop requested: enough');
  });

  it('heartbeats every 60 s per slot and stops the timers on exit', async () => {
    const f = fake({ controls: [NORMAL, STOP] });
    // Two slots: each sees NORMAL / STOP in turn from the shared queue; the second ends on the repeated STOP.
    expect(await runWorker(opts({ concurrency: '2' }), f.deps)).toBe(0);
    expect(f.api.register).toHaveBeenCalledTimes(2);
    expect(f.intervals.map((i) => i.ms)).toEqual([HEARTBEAT_MS, HEARTBEAT_MS]);
    expect(f.intervals.every((i) => i.stopped)).toBe(true);
    const before = f.api.heartbeat.mock.calls.length;
    f.intervals[1]!.fn();
    await Promise.resolve();
    expect(f.api.heartbeat.mock.calls.length).toBe(before + 1);
    expect(f.api.heartbeat.mock.calls.at(-1)).toEqual(['A2']);
    expect(f.api.stopped.mock.calls.map((c) => c[0]).sort()).toEqual(['A1', 'A2']);
  });

  it('SIGTERM aborts the signal handed to runTask; a second signal exits at once', async () => {
    const f = fake({ tasks: [task('t1')] });
    f.deps.runTask = async (_slot, _task, ctx) => {
      f.signal('SIGTERM');
      expect(ctx.signal.aborted).toBe(true);
      f.signal('SIGTERM');
      return { outcome: 'interrupted' };
    };
    expect(await runWorker(opts(), f.deps)).toBe(0);
    expect(f.exit).toHaveBeenCalledWith(130);
    expect(f.api.stopped).toHaveBeenCalledWith('A1', 'SIGTERM received');
    expect(f.api.listTasks).toHaveBeenCalledTimes(1);
  });

  it('honours sleepUntil and exitWorker from the runner', async () => {
    const results: RunTaskResult[] = [
      { outcome: 'usage_limit', sleepUntil: new Date('2026-01-01T00:10:00.000Z') },
      { outcome: 'stopped', exitWorker: true },
    ];
    const f = fake({ tasks: [task('t1')], runTask: async () => results.shift()! });
    expect(await runWorker(opts(), f.deps)).toBe(0);
    expect(f.sleeps).toEqual([10 * 60_000]);
    expect(f.api.stopped).toHaveBeenCalledWith('A1', 'worker-box-1 asked the worker to exit (stopped)');
  });
});

describe('runWorker --dry-run', () => {
  it('prints the candidates of this host and writes nothing', async () => {
    const workers = [
      { host: 'box', agent: { id: 'A1' } },
      { host: 'other', agent: { id: 'B1' } },
    ] as unknown as Worker[];
    const f = fake({
      workers,
      project: { reviewRequired: false },
      tasks: [
        task('free', { key: 'AWM-1', priority: 'p1' }),
        task('mine', { key: 'AWM-2', assignedAgentId: 'A1', status: 'in_progress' }),
        task('theirs', { assignedAgentId: 'B1', status: 'in_progress' }),
      ],
    });
    expect(await runWorker(opts({ dryRun: true, setReviewGate: true }), f.deps)).toBe(0);
    const text = f.out.join('');
    expect(text).toMatch(/project proj, label ready-for-agent: 2 candidates/);
    expect(text.indexOf('AWM-2')).toBeLessThan(text.indexOf('AWM-1'));
    expect(text).toMatch(/AWM-2 .*mine/);
    expect(text).not.toMatch(/theirs/);
    expect(f.api.register).not.toHaveBeenCalled();
    expect(f.api.claim).not.toHaveBeenCalled();
    expect(f.api.setReviewGate).not.toHaveBeenCalled();
  });
});

describe('preflight', () => {
  const run = (f: Fake, flags: WorkerFlags = {}) => preflight(opts(flags), f.deps);
  const failure = async (p: Promise<unknown>) => {
    const err = await p.catch((e: unknown) => e);
    expect(err).toBeInstanceOf(CliError);
    expect((err as CliError).exitCode).toBe(2);
    return (err as CliError).message;
  };

  it('passes and returns the project and label', async () => {
    const res = await run(fake());
    expect(res.project.id).toBe('P1');
    expect(res.label.id).toBe('L1');
    expect(res.reviewGateSet).toBe(false);
  });

  it('refuses a server without the workers routes', async () => {
    expect(await failure(run(fake({ workersRoute404: true })))).toMatch(/no \/api\/workers route/);
  });

  it('refuses an unknown project and a missing label', async () => {
    expect(await failure(run(fake(), { project: 'nope' }))).toMatch(/Unknown AWM project "nope"\. Known: proj/);
    expect(await failure(run(fake({ labels: [] })))).toMatch(/Label "ready-for-agent" does not exist in project proj/);
  });

  it('refuses a project without the review gate unless --set-review-gate', async () => {
    const off = fake({ project: { reviewRequired: false } });
    expect(await failure(run(off))).toMatch(/no review gate.*--set-review-gate/);
    expect(off.api.setReviewGate).not.toHaveBeenCalled();
    const on = fake({ project: { reviewRequired: false } });
    expect((await run(on, { setReviewGate: true })).reviewGateSet).toBe(true);
    expect(on.api.setReviewGate).toHaveBeenCalledWith('P1');
  });

  it('collects the local problems into one message', async () => {
    const f = fake({
      git: { remoteHasBranch: async () => false },
      exec: (cmd) =>
        cmd === 'claude'
          ? { code: null, stderr: 'spawn claude ENOENT' }
          : { code: 1, stderr: 'You are not logged into any GitHub hosts.' },
      registry: null,
    });
    const msg = await failure(run(f));
    expect(msg).toMatch(/origin has no branch "main"/);
    expect(msg).toMatch(/"claude --version" failed: spawn claude ENOENT/);
    expect(msg).toMatch(/awm@awm\) is not installed/);
    expect(msg).toMatch(/"gh auth status" failed: You are not logged into any GitHub hosts/);
  });

  it('skips gh with --pr none and uses --plugin-dir instead of the registry', async () => {
    const execs: string[] = [];
    const f = fake({ registry: null, exec: (cmd) => (execs.push(cmd), { code: 0 }) });
    await run(f, { pr: 'none', pluginDir: '/plugins/awm' });
    expect(execs).toEqual(['claude']);
  });

  describe('docker sandbox', () => {
    const dockerFake = (over: FakeSetup = {}) => {
      const f = fake({ exec: () => ({ code: 0, stdout: 'ghp_from_gh' }), ...over });
      Object.assign(f.deps.env, { ANTHROPIC_API_KEY: 'k' });
      return f;
    };
    const sb = { sandbox: 'docker' } as const;

    it('passes, skips claude --version and gh auth status, resolves the GitHub token via gh auth token', async () => {
      const calls: string[][] = [];
      const f = dockerFake({ exec: (cmd, args) => (calls.push([cmd, ...args]), { code: 0, stdout: 'tok' }) });
      Object.assign(f.deps.env, { ANTHROPIC_API_KEY: 'k' });
      const res = await run(f, sb);
      expect(res.ghToken).toBe('tok');
      expect(calls).toEqual([
        ['docker', 'version'],
        ['docker', 'image', 'inspect', 'awm-worker:local'],
        ['gh', 'auth', 'token'],
      ]);
    });

    it('takes GH_TOKEN from the environment without calling gh', async () => {
      const calls: string[] = [];
      const f = dockerFake({ exec: (cmd) => (calls.push(cmd), { code: 0 }) });
      Object.assign(f.deps.env, { CLAUDE_CODE_OAUTH_TOKEN: 'o', GH_TOKEN: 'env-gh' });
      delete f.deps.env.ANTHROPIC_API_KEY;
      expect((await run(f, sb)).ghToken).toBe('env-gh');
      expect(calls).not.toContain('gh');
    });

    it('collects docker, image, Claude credential and GitHub token problems', async () => {
      const f = fake({
        exec: (cmd) => ({
          code: cmd === 'gh' ? 1 : 1,
          stderr: cmd === 'docker' ? 'Cannot connect to the Docker daemon' : 'nope',
        }),
      });
      const msg = await failure(run(f, sb));
      expect(msg).toMatch(/"docker version" failed: Cannot connect to the Docker daemon/);
      expect(msg).toMatch(/needs a Claude credential.*claude setup-token/);
      expect(msg).toMatch(/needs a GitHub token for --pr github/);
      expect(msg).not.toMatch(/claude --version/);
    });

    it('names the build command when the image is missing', async () => {
      const f = dockerFake({
        exec: (cmd, args) => (cmd === 'docker' && args[0] === 'image' ? { code: 1 } : { code: 0, stdout: 'tok' }),
      });
      expect(await failure(run(f, sb))).toMatch(
        /image awm-worker:local not found.*docker build -f deploy\/Dockerfile\.worker -t awm-worker:local deploy/,
      );
    });

    it('accepts a linked worktree as --root: the objects dir comes from the git common dir', async () => {
      const f = dockerFake({ git: { objectsDir: async () => '/main/checkout/.git/objects' } });
      expect((await run(f, sb)).gitObjects).toBe('/main/checkout/.git/objects');
    });

    it('fails early when --root has no resolvable object database', async () => {
      const f = dockerFake({ git: { objectsDir: async () => null } });
      expect(await failure(run(f, sb))).toMatch(/--root .* is not a git repository with an object database/);
    });

    it('needs no GitHub token with --pr none and checks --sandbox-image / --docker-bin', async () => {
      const calls: string[][] = [];
      const f = fake({ exec: (cmd, args) => (calls.push([cmd, ...args]), cmd === 'gh' ? { code: 1 } : { code: 0 }) });
      Object.assign(f.deps.env, { ANTHROPIC_API_KEY: 'k' });
      expect(
        (await run(f, { sandbox: 'docker', pr: 'none', sandboxImage: 'my/img', dockerBin: 'podman' })).ghToken,
      ).toBeUndefined();
      expect(calls[0]).toEqual(['podman', 'version']);
      expect(calls[1]).toEqual(['podman', 'image', 'inspect', 'my/img']);
    });

    it('runWorker hands the token to the runner context', async () => {
      const f = dockerFake();
      const runTask = vi.fn<RunTask>(async () => ({ outcome: 'in_review' }));
      f.deps.runTask = runTask;
      f.deps.api.claim = vi.fn(
        async (agentId: string, taskId: string) =>
          ({ ...task(taskId), assignedAgentId: agentId }) as unknown as ClaimTaskResult,
      );
      f.api.listTasks.mockResolvedValue([task('t1')]);
      expect(await runWorker(opts({ once: true, ...sb }), f.deps)).toBe(0);
      expect(runTask.mock.calls[0]![2].ghToken).toBe('ghp_from_gh');
      expect(runTask.mock.calls[0]![2].gitObjects).toBe(`${ROOT}/.git/objects`);
    });
  });

  it('reports a root that is not a git repo', async () => {
    expect(await failure(run(fake({ git: { isRepo: async () => false } })))).toMatch(/is not a git repository/);
  });

  it('reads the plugin registry format', () => {
    expect(registryHasAwm(REGISTRY)).toBe(true);
    expect(registryHasAwm('{"plugins":{}}')).toBe(false);
    expect(registryHasAwm('not json')).toBe(false);
    expect(installedPluginsPath({ CLAUDE_CONFIG_DIR: '/cfg' }, HOME)).toBe(
      path.join('/cfg', 'plugins', 'installed_plugins.json'),
    );
  });
});

describe('cleanupWorktrees', () => {
  it('removes worker worktrees whose task is not held by a slot of this host, keeps held and blocked ones', async () => {
    const wt = (id: string) => ({ path: worktreePath(ROOT, id), branch: `awm/${id}` });
    const removed: string[] = [];
    const tasks: Record<string, Partial<TaskDetail>> = {
      held: { status: 'in_progress', assignedAgentId: 'A1' },
      blocked: { status: 'blocked', assignedAgentId: null },
      done: { status: 'done', assignedAgentId: 'A1x' },
      other: { status: 'in_progress', assignedAgentId: 'B1' },
    };
    const f = fake({
      git: {
        listWorktrees: async () => [
          { path: ROOT, branch: 'main' },
          wt('held'),
          wt('blocked'),
          wt('done'),
          wt('other'),
          wt('gone'),
        ],
        removeWorktree: async (_root, p) => {
          removed.push(path.basename(p));
        },
      },
      getTask: (id) => {
        if (!tasks[id]) throw new CliError('Task not found', 1, 404);
        return { id, ...tasks[id] } as TaskDetail;
      },
    });
    await cleanupWorktrees(opts(), f.deps, new Set(['A1']));
    expect(removed).toEqual(['awm-worker-done', 'awm-worker-other', 'awm-worker-gone']);
  });
});

describe('cleanupWorktrees (docker sandbox)', () => {
  it('also removes unregistered awm-worker-* clone dirs by the same held / blocked rules, with their sandbox dirs', async () => {
    const removedClones: string[] = [];
    const removedWorktrees: string[] = [];
    const dirs = ['held', 'blocked', 'done', 'gone', 'reg'].map((id) => worktreePath(ROOT, id));
    const tasks: Record<string, Partial<TaskDetail>> = {
      held: { status: 'in_progress', assignedAgentId: 'A1' },
      blocked: { status: 'blocked', assignedAgentId: null },
      done: { status: 'done', assignedAgentId: 'A1x' },
      reg: { status: 'done', assignedAgentId: null },
    };
    const f = fake({
      git: {
        listWorktrees: async () => [
          { path: ROOT, branch: 'main' },
          { path: worktreePath(ROOT, 'reg'), branch: 'awm/reg' },
        ],
        listWorkerDirs: async () => dirs,
        removeClone: async (_r, p) => {
          removedClones.push(path.basename(p));
        },
        removeWorktree: async (_r, p) => {
          removedWorktrees.push(path.basename(p));
        },
      },
      getTask: (id) => {
        if (!tasks[id]) throw new CliError('Task not found', 1, 404);
        return { id, ...tasks[id] } as TaskDetail;
      },
    });
    await cleanupWorktrees(opts({ sandbox: 'docker' }), f.deps, new Set(['A1']));
    expect(removedClones).toEqual(['awm-worker-done', 'awm-worker-gone']);
    expect(removedWorktrees).toEqual(['awm-worker-reg']);
  });

  it('does not scan directories in none mode', async () => {
    const listWorkerDirs = vi.fn(async () => [worktreePath(ROOT, 'x')]);
    const f = fake({ git: { listWorkerDirs } });
    await cleanupWorktrees(opts(), f.deps, new Set());
    expect(listWorkerDirs).not.toHaveBeenCalled();
  });
});

describe('shortHostname', () => {
  it('keeps the part before the first dot', () => {
    expect(shortHostname('box.local')).toBe('box');
    expect(shortHostname('box')).toBe('box');
  });
});

describe('runWorker: slot credentials', () => {
  it('keeps an issued secret, asks for a new one when registration withheld it, and hands it to the slot', async () => {
    for (const credential of ['issued', 'withheld', 'withheld-denied'] as const) {
      const f = fake({
        tasks: [task('t1')],
        claim: (agentId, taskId) => ({ ...task(taskId), assignedAgentId: agentId }) as unknown as ClaimTaskResult,
      });
      f.api.register.mockImplementation(async () => ({
        agentId: 'A1',
        agentName: 'worker-box-1',
        projectId: 'P1',
        reviewRequired: true,
        labelId: 'L1',
        ...(credential === 'issued'
          ? { credential, agentSecret: 'S1', agentCredential: 'A1.S1' }
          : { credential: 'withheld' }),
      }));
      const used: Array<[string, string]> = [];
      (f.api as WorkerApi).useAgentSecret = (agentId, secret) => {
        used.push([agentId, secret]);
      };
      (f.api as WorkerApi).rotateAgentSecret = vi.fn(async (agentId: string) => {
        if (credential === 'withheld-denied')
          throw new CliError('Forbidden: only an admin can issue an agent secret', 1, 403);
        return { agentId, agentSecret: 'S2', agentCredential: `${agentId}.S2` };
      });
      const runTask = vi.fn<RunTask>(async () => ({ outcome: 'in_review' }));
      f.deps.runTask = runTask;
      expect(await runWorker(opts({ once: true }), f.deps)).toBe(0);
      const slot = runTask.mock.calls[0]![0];
      if (credential === 'issued') {
        expect(slot.agentSecret).toBe('S1');
        expect(used).toEqual([['A1', 'S1']]);
        expect((f.api as WorkerApi).rotateAgentSecret).not.toHaveBeenCalled();
      } else if (credential === 'withheld') {
        expect(slot.agentSecret).toBe('S2');
        expect(used).toEqual([['A1', 'S2']]);
      } else {
        expect(slot.agentSecret).toBeUndefined();
        expect(used).toEqual([]);
        expect(f.logs.join('\n')).toContain(
          'worker-box-1: the board withheld the agent secret and issuing a new one failed: Forbidden',
        );
      }
    }
  });
});
