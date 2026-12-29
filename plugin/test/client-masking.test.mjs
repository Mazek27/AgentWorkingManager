// What the Rust client's awm-test, awm-gate and test-result send to the board has no secret in it, also none cut in
// half by a length limit; on the terminal it is all there. On purpose not as in the .mjs scripts, which send it as it
// is. Needs AWM_CLIENT_BIN; skipped without.
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { HAS_GIT, makeRepo } from './helpers/git-repo.mjs';

const BIN = process.env.AWM_CLIENT_BIN ? resolve(process.env.AWM_CLIENT_BIN) : '';
const env = { AWM_AGENT_ID: 'ag1', AWM_AGENT_SECRET: 'Wkr5agentSecret', AWM_TOKEN: 'Api7boardToken' };
const secrets = [env.AWM_AGENT_SECRET, env.AWM_TOKEN, 'abcFlagValue', 'hunterHunter2'];
// The limits below cut through the agent's secret: a value behind a name is masked also when it is cut.
const leaky = `${env.AWM_AGENT_SECRET} ${env.AWM_TOKEN} --token abcFlagValue password=hunterHunter2`;
const safe = '*** *** --token *** password=***';

describe.skipIf(!BIN)('masked for the board', () => {
  let dir, server, requests, routes;

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'awm-client-masking-'));
    requests = [];
    routes = {};
    server = createServer((req, res) => {
      let raw = '';
      req.on('data', (d) => (raw += d));
      req.on('end', () => {
        if (req.method === 'POST') requests.push({ url: req.url, raw, body: JSON.parse(raw) });
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(routes[req.url.split('?')[0]] ?? {}));
      });
    });
    await new Promise((ready) => server.listen(0, '127.0.0.1', ready));
  });
  afterEach(async () => {
    server.closeAllConnections();
    await new Promise((closed) => server.close(closed));
    rmSync(dir, { recursive: true, force: true });
  });

  /** Runs a command of the client; its one POST, checked for secrets and for the start of a cut one. */
  async function sent(args, { input = '', absent = secrets } = {}) {
    const clean = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('AWM_')));
    const child = spawn(BIN, args, {
      cwd: dir,
      env: {
        ...clean,
        ...env,
        AWM_URL: `http://127.0.0.1:${server.address().port}`,
        AWM_HOME: join(dir, 'home'),
        CLAUDE_PLUGIN_ROOT: join(import.meta.dirname, '..'),
      },
    });
    let local = '';
    child.stdout.on('data', (d) => (local += d));
    child.stderr.on('data', (d) => (local += d));
    child.stdin.end(input);
    await new Promise((closed) => child.on('close', closed));
    expect(requests, local).toHaveLength(1);
    for (const s of absent) {
      expect(requests[0].raw).not.toContain(s.slice(0, 5));
      expect(requests[0].raw).not.toContain(s.slice(-5));
    }
    return { body: requests[0].body, local };
  }
  const script = (name, code) => {
    const file = join(dir, name);
    writeFileSync(file, code);
    return file;
  };
  const says = (text) => `process.stdout.write(${JSON.stringify(text)});process.exitCode = 1;`;

  it('awm-test: the command, names, messages and retried passes of a vitest run', async () => {
    const report = {
      testResults: [
        {
          name: join(dir, 'a.test.ts'),
          status: 'failed',
          assertionResults: [
            {
              fullName: `one ${leaky}`,
              status: 'failed',
              failureMessages: [`${'m '.repeat(994)}${env.AWM_AGENT_SECRET}`],
            },
            { fullName: `${'n '.repeat(246)}${env.AWM_AGENT_SECRET}`, status: 'failed', failureMessages: [leaky] },
            { fullName: `one ${leaky}`, status: 'passed', retryCount: 1 },
          ],
        },
        { name: join(dir, 'b.test.ts'), status: 'failed', message: `import ${leaky}`, assertionResults: [] },
      ],
    };
    const file = script(
      'vitest-fake.mjs',
      `import { writeFileSync } from 'node:fs';
      writeFileSync(process.env.AWM_TEST_REPORT_FILE, ${JSON.stringify(JSON.stringify(report))});${says(leaky)}`,
    );
    const flags = ['--token', 'abcFlagValue', 'password=hunterHunter2', env.AWM_TOKEN, 'x'.repeat(1000)];
    const { body, local } = await sent(['awm-test', 'test', '--task', 't1', '--', 'node', file, ...flags]);
    expect(local).toContain(leaky);
    expect(body.command).toContain('--token *** password=*** *** xxx');
    expect(body.failures.map((f) => f.name.slice(0, 40))).toEqual([
      `one ${safe}`.slice(0, 40),
      'n '.repeat(20),
      '(test file failed to run)',
    ]);
    expect(body.failures.slice(1).map((f) => f.message)).toEqual([safe, `import ${safe}`]);
    expect(body.retriedPass).toEqual([{ file: 'a.test.ts', name: body.failures[0].name }]);
  });

  it('awm-test: names keep plain words after `auth: `, nothing that can be a secret', async () => {
    const token = `ghp_${'a1B2c3'.repeat(6)}`;
    const cases = {
      'auth: rejects x': 'auth: rejects x',
      'auth: accepts y': 'auth: accepts y',
      [`sends ${token} with ${env.AWM_TOKEN}`]: 'sends *** with ***',
      'password=hunterHunter2 as weak': 'password=*** as weak',
      'password: hunter2': 'password: ***',
      'Authorization: Basic dTpw': 'Authorization: ***',
    };
    const loose = ["'password=hunterHunter2' as weak", '{"password":"hunterHunter2","user":"x"} is refused'];
    const names = [...Object.keys(cases), ...loose];
    const assertionResults = names.map((fullName) => ({ fullName, status: 'failed', failureMessages: [] }));
    const report = { testResults: [{ name: join(dir, 'a.test.ts'), status: 'failed', assertionResults }] };
    const file = script(
      'vitest-names.mjs',
      `import { writeFileSync } from 'node:fs';
      writeFileSync(process.env.AWM_TEST_REPORT_FILE, ${JSON.stringify(JSON.stringify(report))});process.exitCode = 1;`,
    );
    const args = ['awm-test', 'test', '--task', 't1', '--', 'node', file, 'vitest'];
    const { body } = await sent(args, { absent: [token, env.AWM_TOKEN, 'hunterHunter2', 'dTpw'] });
    const sentNames = body.failures.map((f) => f.name);
    expect(sentNames.slice(0, 6)).toEqual(Object.values(cases));
    for (const name of sentNames.slice(6)) expect(name).toContain('password');

    requests = [];
    const line = script('line.mjs', says('error: auth: rejects x\n'));
    const check = await sent(['awm-test', 'check', '--task', 't1', '--', 'node', line]);
    expect(check.body.failures[0].name).toBe('auth: *** x');
  });

  it('awm-test: the lines of a check and the end of any other output', async () => {
    const lines = script('lines.mjs', says(`error: ${'e '.repeat(96)}${env.AWM_AGENT_SECRET}\nerror: ${leaky}\n`));
    const check = await sent(['awm-test', 'check', '--task', 't1', '--', 'node', lines]);
    expect(check.local).toContain(leaky);
    expect(check.body.failures[1]).toEqual({ name: safe, message: safe });

    requests = [];
    // The last 20 lines are cut inside the secret; the text before is longer than what one mask takes.
    const end = `${'l\n'.repeat(15_000)}${'t '.repeat(976)}${env.AWM_AGENT_SECRET}\n${leaky}\n`;
    const tail = await sent(['awm-test', 'check', '--task', 't1', '--', 'node', script('tail.mjs', says(end))]);
    expect(tail.local).toContain(leaky);
    expect(tail.body.failures[0].message).toContain('t t t');
  });

  it.runIf(HAS_GIT)('awm-gate: the outputs, but not the commands, which push-gate compares', async () => {
    const { base, repo, run, write, commit } = makeRepo();
    try {
      write('a.txt', '1');
      commit('2026-01-01T00:00:00Z', 'base');
      run('branch', '-M', 'main');
      // The last 4000 characters start inside the first value.
      const file = script('build.mjs', says(`password=hunterHunter2 ${'z '.repeat(1950)}${leaky}\n`));
      const buildCommand = `node "${file}" --token abcFlag`;
      const gates = { enabled: true, mode: 'warn', baseBranch: 'main', buildCommand, commandTimeoutSec: 60 };
      routes['/api/tasks/t1'] = { id: 't1', projectId: 'p1', subtasks: [] };
      routes['/api/projects/p1'] = { id: 'p1', name: 'P', gates };
      const absent = secrets.filter((s) => s !== 'abcFlagValue'); // its start is in `commands`
      const { body, local } = await sent(['awm-gate', '--task', 't1', '--cwd', repo], { absent });
      expect(body.commands.build).toBe(buildCommand);
      expect(local).toContain(leaky);
      expect(body.outputs.build.endsWith(safe)).toBe(true);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  it('test-result: the failed tests of the note, not the state file', async () => {
    const sessions = join(dir, 'home', 'sessions');
    mkdirSync(sessions, { recursive: true });
    const state = { agentId: 'ag1', agentSecret: 'Sess9stateSecret', projectId: 'p1', taskId: 't1' };
    writeFileSync(join(sessions, 's1.json'), JSON.stringify(state));
    const names = [`a.test.ts > ${leaky} Sess9stateSecret`, `b.test.ts > ${'n '.repeat(90)}${env.AWM_AGENT_SECRET}`];
    const input = JSON.stringify({
      session_id: 's1',
      hook_event_name: 'PostToolUse',
      tool_name: 'Bash',
      tool_input: { command: 'npx vitest run' },
      tool_response: { stdout: `${names.map((n) => ` FAIL  ${n}\n`).join('')}      Tests  2 failed | 3 passed (5)\n` },
    });
    const { body } = await sent(['test-result'], { input });
    expect(body.text).toContain(`- a.test.ts > ${safe} ***\n- b.test.ts > n n`);
    expect(JSON.parse(readFileSync(join(sessions, 's1.json'), 'utf8')).lastTestRun.ok).toBe(false);
  });
});
