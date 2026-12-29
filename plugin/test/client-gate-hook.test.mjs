// A denial must reach Claude Code through the whole command: the `push-gate` string of hooks.json, run by sh, through
// client/awm.sh, into the binary. A copy of the plugin's client folder pins the local binary. PATH has no node.
// Skipped without AWM_CLIENT_BIN=<awm-client binary>.
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { HAS_GIT, makeRepo } from './helpers/git-repo.mjs';

const BIN = process.env.AWM_CLIENT_BIN ? resolve(process.env.AWM_CLIENT_BIN) : '';
const PLUGIN = resolve(import.meta.dirname, '..');
const DATE = '2026-01-01T00:00:00Z';
const COMMANDS = ['git push', 'gh pr create --fill', 'gh pr merge 12 --merge'];
const FILE = `awm-client-${process.platform === 'darwin' ? 'macos' : 'linux'}-${process.arch === 'arm64' ? 'arm64' : 'x86_64'}`;

const TASK = {
  id: 't1',
  title: 'Build',
  status: 'in_progress',
  projectId: 'p1',
  openQuestions: 0,
  subtasks: [],
  summary: { changed: 'x' },
  dodCheck: null,
  criteria: [],
  gateCheck: null,
  prs: [],
};

describe.skipIf(!BIN || !HAS_GIT || process.platform === 'win32')('push-gate through the hooks.json command', () => {
  let base, repo, plugin, path, command, server, url, maxLines, home;

  beforeAll(async () => {
    base = realpathSync(mkdtempSync(join(tmpdir(), 'awm gate hook ')));
    const git = makeRepo({ parent: base });
    repo = git.repo;
    git.run('checkout', '-q', '-b', 'main');
    git.write('README.md', 'x\n');
    git.commit(DATE, 'init');
    git.run('checkout', '-q', '-b', 'feat/x');
    git.write('a.js', 'a\nb\nc\nd\ne\n');
    git.commit(DATE, 'a');

    plugin = join(base, 'plugin copy');
    mkdirSync(join(plugin, 'client'), { recursive: true });
    mkdirSync(join(plugin, 'hooks'));
    for (const f of ['client/awm.sh', 'client/awm.ps1', 'hooks/hooks.json'])
      copyFileSync(join(PLUGIN, f), join(plugin, f));
    const sum = createHash('sha256').update(readFileSync(BIN)).digest('hex');
    writeFileSync(join(plugin, 'client/manifest.txt'), `tag client-vtest\n${sum}  ${FILE}\n`);

    path = join(base, 'bin');
    mkdirSync(path);
    for (const tool of ['sh', 'uname', 'git', 'sha256sum', 'shasum', 'cat']) {
      const found = spawnSync('sh', ['-c', `command -v ${tool}`], { encoding: 'utf8' }).stdout.trim();
      if (found) symlinkSync(found, join(path, tool));
    }
    expect(existsSync(join(path, 'node'))).toBe(false);

    const { hooks } = JSON.parse(readFileSync(join(plugin, 'hooks/hooks.json'), 'utf8'));
    command = hooks.PreToolUse.flatMap((g) => g.hooks)
      .map((h) => h.command)
      .find((c) => c.includes('push-gate'));

    server = createServer((req, res) => {
      const gates = {
        enabled: true,
        mode: 'block',
        steps: ['push', 'pr-create', 'pr-merge'],
        maxLines,
        ignorePaths: [],
        protectedPaths: [],
      };
      const body = { '/api/tasks/t1': TASK, '/api/projects/p1': { id: 'p1', gates } }[req.url] ?? {};
      req.resume().on('end', () => {
        res.writeHead(req.method === 'POST' ? 201 : 200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(body));
      });
    });
    await new Promise((done) => server.listen(0, '127.0.0.1', done));
    url = `http://127.0.0.1:${server.address().port}`;
  });
  afterAll(() => {
    server?.close();
    if (base) rmSync(base, { recursive: true, force: true });
  });
  beforeEach(() => {
    maxLines = 3;
    rmSync(join(base, 'home'), { recursive: true, force: true });
    home = join(base, 'home');
    mkdirSync(join(home, 'client/client-vtest'), { recursive: true });
    mkdirSync(join(home, 'sessions'));
    copyFileSync(BIN, join(home, 'client/client-vtest', FILE));
    chmodSync(join(home, 'client/client-vtest', FILE), 0o755);
    state({});
  });

  const state = (more) =>
    writeFileSync(
      join(home, 'sessions/s.json'),
      JSON.stringify({ agentId: 'a1', taskId: 't1', projectId: 'p1', ...more }),
    );
  const run = (cmd) =>
    new Promise((done, fail) => {
      const env = { PATH: path, HOME: home, AWM_HOME: home, AWM_URL: url, CLAUDE_PLUGIN_ROOT: plugin };
      const child = spawn(join(path, 'sh'), ['-c', command], { env });
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (d) => (stdout += d));
      child.stderr.on('data', (d) => (stderr += d));
      child.on('error', fail);
      child.on('close', (code) => done({ code, stdout, stderr }));
      child.stdin.end(
        JSON.stringify({
          session_id: 's',
          hook_event_name: 'PreToolUse',
          tool_name: 'Bash',
          tool_input: { command: cmd },
          cwd: repo,
        }),
      );
    });
  const denial = (r) => {
    expect(r.code, r.stderr).toBe(0);
    const out = JSON.parse(r.stdout).hookSpecificOutput;
    expect(out.permissionDecision).toBe('deny');
    return out.permissionDecisionReason;
  };

  it.each(COMMANDS)('gates mode block: %s is denied', async (cmd) => {
    expect(denial(await run(cmd))).toContain('gate size: ');
  });

  it.each(COMMANDS)('a paused agent: %s is denied', async (cmd) => {
    maxLines = 99;
    const control = { paused: true, pauseReason: 'wrong branch', pausedBy: 'Karol', stopRequested: false };
    state({ agentControls: { a1: { control, checkedAt: new Date().toISOString() } } });
    expect(denial(await run(cmd))).toContain('you were paused by Karol (wrong branch)');
  });

  it.each(COMMANDS)('a clean task: %s gives no output', async (cmd) => {
    maxLines = 99;
    const r = await run(cmd);
    expect([r.code, r.stdout], r.stderr).toEqual([0, '']);
  });

  // By design: a hook never blocks because the client could not be installed.
  it('no client: exit 0, the user is told the push went unchecked, the reason on stderr', async () => {
    rmSync(join(home, 'client'), { recursive: true });
    const r = await run('git push');
    expect(r.code).toBe(0);
    expect(JSON.parse(r.stdout).systemMessage).toMatch(/^The AWM push gate did not check this command: /);
    expect(r.stderr).toBe(
      'awm: hooks are off: the AWM client is not installed; a new Claude Code session downloads it.\n',
    );
  });
});
