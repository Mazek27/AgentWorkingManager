import path from 'node:path';
import { WORKER_DEFAULTS } from '@awm/shared';
import { describe, expect, it } from 'vitest';
import { CliError } from '../cli/client.js';
import { displayConfig, parseWorkerOptions, workerSettings } from './options.js';
import { DEFAULT_DISALLOWED_TOOLS, PERMISSION_MODES } from './types.js';

const CWD = path.resolve('/repo');

function usageError(fn: () => unknown): CliError {
  try {
    fn();
  } catch (err) {
    expect(err).toBeInstanceOf(CliError);
    expect((err as CliError).exitCode).toBe(2);
    return err as CliError;
  }
  throw new Error('expected a CliError');
}

describe('parseWorkerOptions', () => {
  it('fills the defaults', () => {
    const o = parseWorkerOptions({}, null, {}, CWD);
    expect(o).toEqual({
      project: undefined,
      label: WORKER_DEFAULTS.label,
      root: CWD,
      base: 'main',
      concurrency: 1,
      model: undefined,
      permissionMode: 'auto',
      allowedTools: [],
      disallowedTools: [...DEFAULT_DISALLOWED_TOOLS],
      maxTurns: 200,
      maxBudgetUsd: undefined,
      maxAttempts: WORKER_DEFAULTS.maxAttempts,
      stepTimeoutMin: WORKER_DEFAULTS.stepTimeoutMin,
      runTimeoutMin: WORKER_DEFAULTS.runTimeoutMin,
      pollSec: WORKER_DEFAULTS.pollSec,
      pr: 'github',
      setup: undefined,
      pluginDir: undefined,
      claudeBin: 'claude',
      ghBin: 'gh',
      sandbox: 'none',
      sandboxImage: 'awm-worker:local',
      sandboxNetwork: undefined,
      sandboxProxy: undefined,
      dockerBin: 'docker',
      once: false,
      dryRun: false,
      setReviewGate: false,
    });
    expect(o.disallowedTools).toEqual(['Bash(gh pr merge:*)', 'Bash(node scripts/deploy.mjs:*)']);
  });

  it('flags win over .claude/awm.json, which wins over the defaults', () => {
    const settings = { worker: { label: 'go', concurrency: 3, poll: 10, model: 'sonnet', pr: 'none' } };
    const o = parseWorkerOptions({ concurrency: '2', permissionMode: 'acceptEdits' }, settings, {}, CWD);
    expect(o.concurrency).toBe(2);
    expect(o.label).toBe('go');
    expect(o.pollSec).toBe(10);
    expect(o.model).toBe('sonnet');
    expect(o.pr).toBe('none');
    expect(o.permissionMode).toBe('acceptEdits');
  });

  it('takes the project from the flag, then worker.project, then the top-level project, then AWM_PROJECT', () => {
    const env = { AWM_PROJECT: 'from-env' };
    expect(
      parseWorkerOptions({ project: 'flag' }, { project: 'top', worker: { project: 'w' } }, env, CWD).project,
    ).toBe('flag');
    expect(parseWorkerOptions({}, { project: 'top', worker: { project: 'w' } }, env, CWD).project).toBe('w');
    expect(parseWorkerOptions({}, { project: 'top' }, env, CWD).project).toBe('top');
    expect(parseWorkerOptions({}, null, env, CWD).project).toBe('from-env');
  });

  it('resolves --root and --plugin-dir against cwd', () => {
    const o = parseWorkerOptions({ root: '../other', pluginDir: 'plugin' }, null, {}, CWD);
    expect(o.root).toBe(path.resolve(CWD, '../other'));
    expect(o.pluginDir).toBe(path.resolve(CWD, 'plugin'));
  });

  it('splits tool lists (comma flag or settings array), trimming and de-duplicating', () => {
    const o = parseWorkerOptions(
      { allowedTools: 'Read, Edit,,Read' },
      { worker: { disallowedTools: ['Bash(rm:*)', 'WebFetch'] } },
      {},
      CWD,
    );
    expect(o.allowedTools).toEqual(['Read', 'Edit']);
    expect(o.disallowedTools).toEqual(['Bash(rm:*)', 'WebFetch']);
  });

  it('accepts every Claude permission mode', () => {
    for (const mode of PERMISSION_MODES)
      expect(parseWorkerOptions({ permissionMode: mode }, null, {}, CWD).permissionMode).toBe(mode);
  });

  it('rejects invalid values as usage errors naming the source', () => {
    expect(usageError(() => parseWorkerOptions({ concurrency: '0' }, null, {}, CWD)).message).toMatch(
      /--concurrency must be an integer 1\.\.8/,
    );
    usageError(() => parseWorkerOptions({ concurrency: '9' }, null, {}, CWD));
    usageError(() => parseWorkerOptions({ concurrency: '1.5' }, null, {}, CWD));
    usageError(() => parseWorkerOptions({ stepTimeout: '0' }, null, {}, CWD));
    usageError(() => parseWorkerOptions({ runTimeout: 'x' }, null, {}, CWD));
    usageError(() => parseWorkerOptions({ poll: '-1' }, null, {}, CWD));
    usageError(() => parseWorkerOptions({ maxBudgetUsd: '0' }, null, {}, CWD));
    expect(usageError(() => parseWorkerOptions({ permissionMode: 'yolo' }, null, {}, CWD)).message).toMatch(
      /--permission-mode must be one of auto, acceptEdits/,
    );
    expect(usageError(() => parseWorkerOptions({ pr: 'gitlab' }, null, {}, CWD)).message).toMatch(
      /--pr must be one of github, none/,
    );
    expect(usageError(() => parseWorkerOptions({}, { worker: { concurrency: 'two' } }, {}, CWD)).message).toMatch(
      /\.claude\/awm\.json worker\.concurrency/,
    );
    usageError(() => parseWorkerOptions({}, { worker: { allowedTools: 5 } }, {}, CWD));
    usageError(() => parseWorkerOptions({}, { worker: 'nope' }, {}, CWD));
    usageError(() => parseWorkerOptions({ base: '--evil' }, null, {}, CWD));
  });

  it('keeps the switches from the flags only', () => {
    const o = parseWorkerOptions(
      { once: true, dryRun: true, setReviewGate: true },
      { worker: { once: false } },
      {},
      CWD,
    );
    expect([o.once, o.dryRun, o.setReviewGate]).toEqual([true, true, true]);
  });

  it('parses a numeric max budget', () => {
    expect(parseWorkerOptions({ maxBudgetUsd: '2.5' }, null, {}, CWD).maxBudgetUsd).toBe(2.5);
  });
});

describe('sandbox options', () => {
  it('defaults to none and awm-worker:local', () => {
    const o = parseWorkerOptions({}, null, {}, CWD);
    expect([o.sandbox, o.sandboxImage, o.sandboxNetwork, o.sandboxProxy, o.dockerBin]).toEqual([
      'none',
      'awm-worker:local',
      undefined,
      undefined,
      'docker',
    ]);
  });

  it('precedence: flag > .claude/awm.json worker > env > default', () => {
    const env = {
      AWM_WORKER_SANDBOX: 'docker',
      AWM_WORKER_SANDBOX_IMAGE: 'env-img',
      AWM_WORKER_SANDBOX_NETWORK: 'env-net',
      AWM_WORKER_SANDBOX_PROXY: 'http://env:1',
    };
    const fromEnv = parseWorkerOptions({}, null, env, CWD);
    expect([fromEnv.sandbox, fromEnv.sandboxImage, fromEnv.sandboxNetwork, fromEnv.sandboxProxy]).toEqual([
      'docker',
      'env-img',
      'env-net',
      'http://env:1',
    ]);
    const settings = {
      worker: { sandbox: 'none', sandboxImage: 'set-img', sandboxNetwork: 'set-net', dockerBin: 'podman' },
    };
    const fromSettings = parseWorkerOptions({}, settings, env, CWD);
    expect([
      fromSettings.sandbox,
      fromSettings.sandboxImage,
      fromSettings.sandboxNetwork,
      fromSettings.sandboxProxy,
      fromSettings.dockerBin,
    ]).toEqual(['none', 'set-img', 'set-net', 'http://env:1', 'podman']);
    const fromFlags = parseWorkerOptions(
      { sandbox: 'docker', sandboxImage: 'flag-img', dockerBin: '/usr/bin/docker' },
      settings,
      env,
      CWD,
    );
    expect([fromFlags.sandbox, fromFlags.sandboxImage, fromFlags.sandboxNetwork, fromFlags.dockerBin]).toEqual([
      'docker',
      'flag-img',
      'set-net',
      '/usr/bin/docker',
    ]);
  });

  it('rejects an invalid mode (flag, settings, env) as a usage error', () => {
    expect(usageError(() => parseWorkerOptions({ sandbox: 'vm' }, null, {}, CWD)).message).toMatch(
      /--sandbox must be one of none, docker/,
    );
    expect(usageError(() => parseWorkerOptions({}, { worker: { sandbox: 'vm' } }, {}, CWD)).message).toMatch(
      /worker\.sandbox/,
    );
    expect(usageError(() => parseWorkerOptions({}, null, { AWM_WORKER_SANDBOX: 'vm' }, CWD)).message).toMatch(
      /AWM_WORKER_SANDBOX must be one of/,
    );
  });

  it('displayConfig shows the mode only', () => {
    const cfg = displayConfig(
      parseWorkerOptions({ sandbox: 'docker', sandboxImage: 'secret-img', sandboxProxy: 'http://p' }, null, {}, CWD),
    );
    expect(cfg.sandbox).toBe('docker');
    expect(JSON.stringify(cfg)).not.toMatch(/secret-img|http:\/\/p/);
  });
});

describe('workerSettings', () => {
  it('reads only the known keys of the worker object', () => {
    expect(workerSettings({ autoClaim: true, worker: { label: 'x', bogus: 1, model: null } })).toEqual({ label: 'x' });
    expect(workerSettings(null)).toEqual({});
    expect(workerSettings([])).toEqual({});
  });
});

describe('displayConfig', () => {
  it('holds no paths or commands', () => {
    const cfg = displayConfig(parseWorkerOptions({ setup: 'pnpm i', pluginDir: '/p', model: 'opus' }, null, {}, CWD));
    expect(cfg).toMatchObject({ model: 'opus', permissionMode: 'auto', maxAttempts: 3, pr: 'github' });
    expect(JSON.stringify(cfg)).not.toMatch(/pnpm i|\/p"/);
  });
});
