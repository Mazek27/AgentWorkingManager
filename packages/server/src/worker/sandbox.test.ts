import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  buildDockerRun,
  containerName,
  gitConfigEnv,
  prepareSandboxDir,
  removeContainer,
  removeSandboxDir,
  resolveGhToken,
  resolvePluginDir,
  rewriteLoopbackUrl,
  type SandboxRunInput,
  sandboxDir,
} from './sandbox.js';

const ROOT = '/repo';
const WT = '/repo/.claude/worktrees/awm-worker-T1';
const SB = '/awmhome/worker/sandbox/T1';

function input(over: Partial<SandboxRunInput> = {}): SandboxRunInput {
  return {
    opts: { root: ROOT, sandboxImage: 'awm-worker:local', sandboxNetwork: undefined, sandboxProxy: undefined },
    taskId: 'T1',
    attempt: 2,
    n: 3,
    worktree: WT,
    uid: 1000,
    gid: 100,
    sandboxDir: SB,
    hostEnv: {
      PATH: '/bin',
      HOME: '/home/u',
      ANTHROPIC_API_KEY: 'sk-ant-secret',
      CLAUDE_CODE_OAUTH_TOKEN: 'oauth-secret',
      UNRELATED: 'leak',
    },
    runnerEnv: {
      AWM_AGENT_ID: 'A1',
      AWM_PROJECT_ID: 'P1',
      AWM_AGENT_NAME: 'worker-box-1',
      AWM_URL: 'http://awm.test',
      AWM_MCP_URL: 'http://awm.test/mcp',
      AWM_WORKER_RUN: 'R1',
      AWM_TASK_ID: 'T1',
      AWM_TOKEN: 'awm-token-secret',
    },
    ghToken: 'ghp_secret',
    gitObjects: `${ROOT}/.git/objects`,
    pluginDir: '/plugins/awm',
    command: ['claude', '-p', 'hello'],
    kind: 'session',
    ...over,
  };
}

const envArgs = (args: string[]) => args.flatMap((a, i) => (args[i - 1] === '-e' ? [a] : []));

describe('buildDockerRun (session)', () => {
  it('names the container and sets labels, user and hardening', () => {
    const { name, args } = buildDockerRun(input());
    expect(name).toBe('awm-worker-T1-2-3');
    expect(containerName('T1', 2, 3)).toBe(name);
    expect(args.slice(0, 5)).toEqual(['run', '--rm', '--init', '--name', name]);
    expect(args).toEqual(
      expect.arrayContaining([
        '--label',
        'awm.worker.task=T1',
        '--user',
        '1000:100',
        '--cap-drop',
        'ALL',
        '--security-opt',
        'no-new-privileges',
        '--pids-limit',
        '4096',
      ]),
    );
  });

  it('mounts the worktree, .git/objects read-only, HOME and the read-only plugin at identical paths; no config / hooks / .git mounts', () => {
    const { args } = buildDockerRun(input());
    const mounts = args.filter((_a, i) => args[i - 1] === '-v');
    expect(mounts).toEqual([
      `${WT}:${WT}`,
      `${ROOT}/.git/objects:${ROOT}/.git/objects:ro`,
      `${SB}/home:/home/awm`,
      '/plugins/awm:/plugins/awm:ro',
    ]);
    expect(args[args.indexOf('-w') + 1]).toBe(WT);
    expect(envArgs(args)).toContain('HOME=/home/awm');
  });

  it('ends with the image and the command', () => {
    const { args } = buildDockerRun(input());
    expect(args.slice(-4)).toEqual(['awm-worker:local', 'claude', '-p', 'hello']);
  });

  it('keeps secret values out of argv: -e NAME, values in the CLI env, allowlist only', () => {
    const { args, env } = buildDockerRun(input());
    const text = args.join('\n');
    expect(text).not.toMatch(/sk-ant-secret|oauth-secret|awm-token-secret|ghp_secret|leak/);
    const names = envArgs(args);
    for (const n of ['AWM_TOKEN', 'ANTHROPIC_API_KEY', 'CLAUDE_CODE_OAUTH_TOKEN', 'GH_TOKEN'])
      expect(names).toContain(n);
    expect(env).toMatchObject({
      AWM_TOKEN: 'awm-token-secret',
      ANTHROPIC_API_KEY: 'sk-ant-secret',
      CLAUDE_CODE_OAUTH_TOKEN: 'oauth-secret',
      GH_TOKEN: 'ghp_secret',
      PATH: '/bin',
    });
    expect(names.some((n) => n.startsWith('UNRELATED') || n === 'PATH')).toBe(false);
    expect(names).toEqual(
      expect.arrayContaining([
        'AWM_AGENT_ID=A1',
        'AWM_PROJECT_ID=P1',
        'AWM_WORKER_RUN=R1',
        'AWM_TASK_ID=T1',
        'AWM_URL=http://awm.test',
      ]),
    );
  });

  it('skips credentials that are not set', () => {
    const { args } = buildDockerRun(input({ hostEnv: { PATH: '/bin' }, ghToken: undefined, runnerEnv: {} }));
    const names = envArgs(args);
    expect(names).not.toContain('ANTHROPIC_API_KEY');
    expect(names).not.toContain('GH_TOKEN');
    expect(names).not.toContain('AWM_TOKEN');
  });

  it('passes the git credential helper and insteadOf rules as GIT_CONFIG_* env', () => {
    const { args } = buildDockerRun(input());
    const names = envArgs(args);
    expect(names).toContain('GIT_CONFIG_COUNT=3');
    expect(names).toContain('GIT_CONFIG_KEY_0=credential.https://github.com.helper');
    expect(names).toContain('GIT_CONFIG_VALUE_0=!gh auth git-credential');
    expect(names).toContain('GIT_CONFIG_VALUE_1=git@github.com:');
    expect(names).toContain('GIT_CONFIG_VALUE_2=ssh://git@github.com/');
    expect(gitConfigEnv().GIT_CONFIG_COUNT).toBe('3');
  });

  it('rewrites a loopback board URL to host.docker.internal and adds the host entry', () => {
    const { args } = buildDockerRun(
      input({ runnerEnv: { AWM_URL: 'http://localhost:4000', AWM_MCP_URL: 'http://127.0.0.1:4000/mcp' } }),
    );
    const names = envArgs(args);
    expect(names).toContain('AWM_URL=http://host.docker.internal:4000');
    expect(names).toContain('AWM_MCP_URL=http://host.docker.internal:4000/mcp');
    expect(args).toEqual(expect.arrayContaining(['--add-host', 'host.docker.internal:host-gateway']));
  });

  it('leaves a LAN board URL alone and adds no host entry', () => {
    const { args } = buildDockerRun(input({ runnerEnv: { AWM_URL: 'http://192.168.1.22:4000' } }));
    expect(args).not.toContain('--add-host');
    expect(envArgs(args)).toContain('AWM_URL=http://192.168.1.22:4000');
  });

  it('adds --network and the proxy env when set', () => {
    const { args, env } = buildDockerRun(
      input({
        opts: {
          root: ROOT,
          sandboxImage: 'img',
          sandboxNetwork: 'awm-sandbox',
          sandboxProxy: 'http://awm-worker-egress:8888',
        },
      }),
    );
    expect(args[args.indexOf('--network') + 1]).toBe('awm-sandbox');
    const names = envArgs(args);
    for (const n of ['HTTP_PROXY', 'HTTPS_PROXY', 'http_proxy', 'https_proxy']) {
      expect(names).toContain(n);
      expect(env[n]).toBe('http://awm-worker-egress:8888');
    }
    expect(names).toEqual(expect.arrayContaining(['NO_PROXY=localhost,127.0.0.1', 'NODE_USE_ENV_PROXY=1']));
    expect(args.join('\n')).not.toContain('awm-worker-egress:8888');
  });

  it('has no proxy env or network by default', () => {
    const { args } = buildDockerRun(input());
    expect(args).not.toContain('--network');
    expect(envArgs(args).some((n) => /PROXY/i.test(n))).toBe(false);
  });
});

describe('buildDockerRun (ahead check)', () => {
  it('runs git rev-list with no network, no secrets, no proxy, no plugin, worktree and objects read-only', () => {
    const { args, name } = buildDockerRun(
      input({
        kind: 'ahead',
        n: 4,
        command: ['git', 'rev-list', '--count', 'origin/main..HEAD'],
        opts: {
          root: ROOT,
          sandboxImage: 'awm-worker:local',
          sandboxNetwork: 'awm-sandbox',
          sandboxProxy: 'http://p:1',
        },
      }),
    );
    expect(name).toBe('awm-worker-T1-2-4');
    expect(args[args.indexOf('--network') + 1]).toBe('none');
    expect(args.filter((a) => a === '--network')).toHaveLength(1);
    expect(args.filter((_a, i) => args[i - 1] === '-v')).toEqual([
      `${WT}:${WT}:ro`,
      `${ROOT}/.git/objects:${ROOT}/.git/objects:ro`,
    ]);
    const names = envArgs(args);
    expect(names).toEqual(['HOME=/home/awm']);
    expect(args.slice(-5)).toEqual(['awm-worker:local', 'git', 'rev-list', '--count', 'origin/main..HEAD']);
    expect(args.join('\n')).not.toMatch(/secret|http:\/\/p:1/);
  });
});

describe('buildDockerRun (setup)', () => {
  it('runs the command with HOME, git and GH_TOKEN only: no Claude or board credentials, no plugin', () => {
    const { args, env } = buildDockerRun(input({ kind: 'setup', n: 0, command: ['sh', '-c', 'pnpm install'] }));
    expect(args.slice(-4)).toEqual(['awm-worker:local', 'sh', '-c', 'pnpm install']);
    const names = envArgs(args);
    expect(names).toContain('GH_TOKEN');
    expect(names).not.toContain('ANTHROPIC_API_KEY');
    expect(names).not.toContain('AWM_TOKEN');
    expect(names.some((n) => n.startsWith('AWM_'))).toBe(false);
    expect(args.some((a) => a.includes('/plugins/awm'))).toBe(false);
    expect(args.join('\n')).not.toMatch(/secret/);
    expect(env.GH_TOKEN).toBe('ghp_secret');
    expect(args).toContain('awm-worker-T1-2-0');
  });
});

describe('rewriteLoopbackUrl', () => {
  it('rewrites localhost, 127.0.0.1 and [::1]; keeps path and port', () => {
    expect(rewriteLoopbackUrl('http://localhost:4000')).toEqual({
      url: 'http://host.docker.internal:4000',
      rewritten: true,
    });
    expect(rewriteLoopbackUrl('http://127.0.0.1:4000/mcp')).toEqual({
      url: 'http://host.docker.internal:4000/mcp',
      rewritten: true,
    });
    expect(rewriteLoopbackUrl('http://[::1]:4000/')).toEqual({
      url: 'http://host.docker.internal:4000/',
      rewritten: true,
    });
  });
  it('leaves other hosts and invalid URLs', () => {
    expect(rewriteLoopbackUrl('http://awm.test:4000')).toEqual({ url: 'http://awm.test:4000', rewritten: false });
    expect(rewriteLoopbackUrl('not a url')).toEqual({ url: 'not a url', rewritten: false });
  });
});

describe('sandbox dir', () => {
  let tmp: string;
  beforeEach(() => {
    tmp = mkdtempSync(path.join(os.tmpdir(), 'awm-sandbox-'));
  });
  afterEach(() => rmSync(tmp, { recursive: true, force: true }));

  it('lives under $AWM_HOME/worker/sandbox/<taskId>, default ~/.awm', () => {
    expect(sandboxDir({ env: { AWM_HOME: '/h' }, homedir: '/u' }, 'T1')).toBe(
      path.join('/h', 'worker', 'sandbox', 'T1'),
    );
    expect(sandboxDir({ env: {}, homedir: '/u' }, 'T1')).toBe(path.join('/u', '.awm', 'worker', 'sandbox', 'T1'));
  });

  it('prepare creates HOME; remove deletes the dir', () => {
    const dir = path.join(tmp, 'sb');
    prepareSandboxDir(dir);
    expect(existsSync(path.join(dir, 'home'))).toBe(true);
    removeSandboxDir(dir);
    expect(existsSync(dir)).toBe(false);
  });
});

describe('helpers', () => {
  it('removeContainer runs docker rm -f and never throws', async () => {
    const exec = vi.fn(async () => ({ code: 0, stdout: '', stderr: '' }));
    await removeContainer(exec, 'docker', 'c1');
    expect(exec).toHaveBeenCalledWith('docker', ['rm', '-f', 'c1'], expect.anything());
    await expect(removeContainer(async () => Promise.reject(new Error('x')), 'docker', 'c1')).resolves.toBeUndefined();
  });

  it('resolveGhToken: GH_TOKEN, then GITHUB_TOKEN, then gh auth token', async () => {
    const exec = vi.fn(async () => ({ code: 0, stdout: 'from-gh\n', stderr: '' }));
    expect(await resolveGhToken({ GH_TOKEN: ' a ' }, exec, 'gh')).toBe('a');
    expect(await resolveGhToken({ GITHUB_TOKEN: 'b' }, exec, 'gh')).toBe('b');
    expect(exec).not.toHaveBeenCalled();
    expect(await resolveGhToken({}, exec, 'gh')).toBe('from-gh');
    expect(exec).toHaveBeenCalledWith('gh', ['auth', 'token'], expect.anything());
    expect(await resolveGhToken({}, async () => ({ code: 1, stdout: '', stderr: 'no' }), 'gh')).toBeUndefined();
  });

  it('resolvePluginDir: --plugin-dir, else the registry install path', () => {
    const registry = JSON.stringify({ plugins: { 'awm@awm': [{ installPath: '/inst/awm' }] } });
    const deps = { env: {}, homedir: '/u', fs: { exists: () => true, readText: () => registry } };
    expect(resolvePluginDir({ pluginDir: '/x' }, deps)).toBe('/x');
    expect(resolvePluginDir({ pluginDir: undefined }, deps)).toBe('/inst/awm');
    expect(
      resolvePluginDir({ pluginDir: undefined }, { ...deps, fs: { exists: () => true, readText: () => null } }),
    ).toBeNull();
  });
});
