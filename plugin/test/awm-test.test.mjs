import { spawnSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { argv } from './helpers/command.mjs';
import {
  buildCheck,
  parseBiomeOutput,
  parseCheckOutput,
  parseCli,
  parseTscOutput,
  parseVitestJson,
  withReporter,
} from './helpers/lib.mjs';

const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), '..', 'scripts', 'awm-test.mjs');

const vitestJson = {
  testResults: [
    {
      name: '/repo/packages/server/src/a.test.ts',
      assertionResults: [
        { fullName: 'a works', status: 'passed', failureMessages: [], retryCount: 0 },
        { fullName: 'a is flaky', status: 'passed', failureMessages: [], retryCount: 1 },
        {
          fullName: 'a breaks',
          status: 'failed',
          failureMessages: ['\u001b[31mAssertionError: boom\u001b[39m'],
          retryCount: 1,
        },
        { fullName: 'a later', status: 'skipped', failureMessages: [] },
      ],
    },
  ],
};

describe('parseVitestJson', () => {
  it('collects failures and retried passes, relative to cwd', () => {
    const r = parseVitestJson(vitestJson, '/repo');
    expect(r.total).toBe(3);
    expect(r.failures).toEqual([
      { file: 'packages/server/src/a.test.ts', name: 'a breaks', message: 'AssertionError: boom' },
    ]);
    expect(r.retriedPass).toEqual([{ file: 'packages/server/src/a.test.ts', name: 'a is flaky' }]);
  });
  it('accepts a string and rejects other shapes', () => {
    expect(parseVitestJson(JSON.stringify(vitestJson), '/repo').total).toBe(3);
    expect(parseVitestJson('nope', '/repo')).toBeNull();
    expect(parseVitestJson({}, '/repo')).toBeNull();
  });
});

describe('text parsers', () => {
  it('pnpm check error lines', () => {
    expect(parseCheckOutput('ok x\nerror: migration 0080 duplicated\nwarn: y')).toEqual([
      { name: 'migration 0080 duplicated', message: 'migration 0080 duplicated' },
    ]);
  });
  it('biome diagnostics', () => {
    const out = 'packages/web/src/x.ts:12:3 lint/style/useConst ━━━━\n\n  x bad\n';
    expect(parseBiomeOutput(out)).toEqual([
      { file: 'packages/web/src/x.ts', name: 'lint/style/useConst packages/web/src/x.ts:12:3' },
    ]);
  });
  it('tsc errors in both forms', () => {
    const out = 'src/a.ts(3,4): error TS2322: Type x is not y.\nsrc/b.ts:5:6 - error TS1005: ; expected.';
    const r = parseTscOutput(out);
    expect(r.map((f) => f.name)).toEqual(['TS2322 src/a.ts:3:4', 'TS1005 src/b.ts:5:6']);
  });
});

describe('buildCheck', () => {
  it('passed run with a retried pass', () => {
    const c = buildCheck({
      kind: 'test',
      command: 'vitest',
      exitCode: 0,
      output: '',
      durationMs: 12.4,
      cwd: '/repo',
      reporterJson: JSON.stringify(vitestJson),
    });
    expect(c.status).toBe('passed');
    expect(c.retriedPass).toHaveLength(1);
    expect(c.durationMs).toBe(12);
  });
  it('failed run without parsable output gets an exit-code failure', () => {
    const c = buildCheck({ kind: 'lint', command: 'pnpm lint', exitCode: 3, output: 'weird', durationMs: 1, cwd: '/' });
    expect(c.status).toBe('failed');
    expect(c.failures).toEqual([{ name: 'exit code 3', message: 'weird' }]);
  });
});

describe('cli', () => {
  it('splits at -- and applies defaults', () => {
    expect(parseCli(['test', '--task', 't1', '--', 'b', '--c']).command).toBe('b --c');
    expect(parseCli(['lint', '--task', 't1']).command).toBe('pnpm lint');
    expect(() => parseCli(['test', '--task', 't1'])).toThrow(/command/);
    expect(() => parseCli(['test', '--no-report'])).not.toThrow(/task/);
  });
  it('adds the reporter only to vitest commands without one', () => {
    expect(withReporter('pnpm test')).toBe('pnpm test');
    expect(withReporter('vitest run --reporter=json')).toBe('vitest run --reporter=json');
    expect(withReporter('pnpm exec vitest run')).toContain('--reporter=default --reporter=');
  });
  it('passes the exit code of the command through', () => {
    const r = spawnSync(...argv(SCRIPT, 'check', '--no-report', '--', 'node', '-e', 'process.exit(3)'), {
      encoding: 'utf8',
    });
    expect(r.status).toBe(3);
    expect(r.stderr).toContain('awm-test: check failed 1 failure 0 retried passes');
  });
  // The tested command must not see the CLAUDE_PLUGIN_ROOT that awm.sh set; Claude Code's own stays.
  it.skipIf(process.platform === 'win32')('hides only the plugin root that the launcher set', () => {
    const seen = (own) =>
      spawnSync(...argv(SCRIPT, 'check', '--no-report', '--', 'echo', '[$CLAUDE_PLUGIN_ROOT$AWM_OWN_PLUGIN_ROOT]'), {
        encoding: 'utf8',
        env: { ...process.env, CLAUDE_PLUGIN_ROOT: '/plugin', AWM_OWN_PLUGIN_ROOT: own },
      }).stdout.trim();
    expect(seen('/plugin')).toBe('[]');
    expect(seen('/other')).toBe('[/plugin/other]');
  });
  it('exits 1 on bad usage', () => {
    const r = spawnSync(...argv(SCRIPT, 'bogus'), { encoding: 'utf8' });
    expect(r.status).toBe(1);
  });
});
