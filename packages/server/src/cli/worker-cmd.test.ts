import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { WorkerDeps, WorkerOptions } from '../worker/types.js';
import { type CliContext, CliError } from './client.js';
import { readRepoSettings, workerCommand } from './worker-cmd.js';

const CWD = path.resolve('/work/repo');
const SETTINGS = path.join(CWD, '.claude', 'awm.json');

function cli(env: Record<string, string> = {}) {
  let out = '';
  let err = '';
  const ctx: CliContext = {
    fetch: async () => {
      throw new TypeError('no network in tests');
    },
    cwd: CWD,
    env: { AWM_HOME: '/nonexistent-awm-home', ...env },
    stdout: (t) => {
      out += t;
    },
    stderr: (t) => {
      err += t;
    },
    readStdin: async () => '',
  };
  return { ctx, out: () => out, err: () => err };
}

function loader(result: number | Error = 0) {
  const runWorker = vi.fn(async (_opts: WorkerOptions, _deps: WorkerDeps) => {
    if (result instanceof Error) throw result;
    return result;
  });
  const defaultWorkerDeps = vi.fn(() => ({}) as WorkerDeps);
  return { runWorker, defaultWorkerDeps, load: async () => ({ runWorker, defaultWorkerDeps }) };
}

describe('workerCommand', () => {
  it('merges .claude/awm.json worker settings under the flags and runs the loop', async () => {
    const { ctx } = cli();
    const l = loader(0);
    const readText = vi.fn((p: string) =>
      p === SETTINGS ? JSON.stringify({ project: 'AWM', worker: { label: 'go', poll: 5 } }) : null,
    );
    const code = await workerCommand(ctx, { poll: '9', url: 'http://h:1', token: 't' }, { readText, load: l.load });
    expect(code).toBe(0);
    const opts = l.runWorker.mock.calls[0]![0];
    expect(opts).toMatchObject({ project: 'AWM', label: 'go', pollSec: 9, root: CWD, permissionMode: 'auto' });
    expect(l.defaultWorkerDeps).toHaveBeenCalledWith(ctx, { url: 'http://h:1', token: 't', project: 'AWM' });
  });

  it('reads the settings of --root', async () => {
    const { ctx } = cli();
    const l = loader(0);
    const readText = vi.fn(() => null);
    await workerCommand(ctx, { root: '../other' }, { readText, load: l.load });
    expect(readText).toHaveBeenCalledWith(path.join(path.resolve(CWD, '../other'), '.claude', 'awm.json'));
    expect(l.runWorker.mock.calls[0]![0].root).toBe(path.resolve(CWD, '../other'));
  });

  it('passes the loop exit code through', async () => {
    const { ctx } = cli();
    expect(await workerCommand(ctx, { once: true }, { readText: () => null, load: loader(1).load })).toBe(1);
  });

  it('maps a usage error to exit 2 without loading the loop', async () => {
    const { ctx, err } = cli();
    const l = loader(0);
    const load = vi.fn(l.load);
    expect(await workerCommand(ctx, { concurrency: '12' }, { readText: () => null, load })).toBe(2);
    expect(err()).toMatch(/--concurrency must be an integer 1\.\.8/);
    expect(load).not.toHaveBeenCalled();
  });

  it('maps a preflight CliError to its exit code and other errors to 1', async () => {
    const a = cli();
    expect(
      await workerCommand(
        a.ctx,
        {},
        { readText: () => null, load: loader(new CliError('Label "x" does not exist', 2)).load },
      ),
    ).toBe(2);
    expect(a.err()).toMatch(/Label "x" does not exist/);
    const b = cli();
    expect(await workerCommand(b.ctx, {}, { readText: () => null, load: loader(new Error('boom')).load })).toBe(1);
    expect(b.err()).toBe('boom\n');
  });

  it('rejects invalid JSON in .claude/awm.json', async () => {
    const { ctx, err } = cli();
    expect(await workerCommand(ctx, {}, { readText: () => '{nope', load: loader(0).load })).toBe(2);
    expect(err()).toMatch(/awm\.json: invalid JSON/);
  });
});

describe('readRepoSettings', () => {
  it('returns null for a missing file and strips a BOM', () => {
    expect(readRepoSettings(CWD, () => null)).toBeNull();
    expect(readRepoSettings(CWD, () => '﻿{"worker":{"label":"x"}}')).toEqual({ worker: { label: 'x' } });
  });
});
