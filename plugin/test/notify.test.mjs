// hooks/scripts/toast.mjs (pure: text, per-platform command, showToast) and scripts/awm-notify.mjs as a child
// process. Never shows a real toast: showToast gets a fake spawnFn or AWM_TOAST_LOG, the CLI runs with AWM_TOAST_LOG.
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { showToast, toastCommand, toastText } from '../hooks/scripts/toast.mjs';
import { argv } from './helpers/command.mjs';

const PLUGIN = join(dirname(fileURLToPath(import.meta.url)), '..');
const SCRIPT = join(PLUGIN, 'scripts', 'awm-notify.mjs');

let dir;
let savedEnv;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'awm-notify-test-'));
  savedEnv = { AWM_NOTIFY: process.env.AWM_NOTIFY, AWM_TOAST_LOG: process.env.AWM_TOAST_LOG };
  delete process.env.AWM_NOTIFY;
  delete process.env.AWM_TOAST_LOG;
});
afterEach(() => {
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  rmSync(dir, { recursive: true, force: true });
});

const readLog = (file) =>
  readFileSync(file, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l));

describe('toastText', () => {
  it('strips control characters and collapses whitespace', () => {
    expect(toastText('  AWM:\tinput\r\nneeded \u0007 ', 'a\u0000b\n\n  c\u001b[31m d\u007f')).toEqual({
      title: 'AWM: input needed',
      body: 'a b c [31m d',
    });
  });

  it('clips the title to 60 and the body to 240 characters with an ellipsis', () => {
    const { title, body } = toastText('t'.repeat(100), 'b'.repeat(500));
    expect(title).toHaveLength(60);
    expect(title.endsWith('…')).toBe(true);
    expect(body).toHaveLength(240);
    expect(body.endsWith('…')).toBe(true);
    expect(toastText('x'.repeat(60), 'y'.repeat(240))).toEqual({ title: 'x'.repeat(60), body: 'y'.repeat(240) });
  });

  it('never splits a surrogate pair when clipping, and accepts non-strings', () => {
    const { title } = toastText(`${'x'.repeat(58)}😀😀`, '');
    expect(title).toBe(`${'x'.repeat(58)}…`);
    expect(toastText(undefined, null)).toEqual({ title: '', body: '' });
  });
});

describe('toastCommand', () => {
  const title = 'AWM: "q" $(rm -rf /) `x`';
  const body = "it's; & | <tag> zażółć";

  it('win32: powershell -EncodedCommand with a fixed script; the text only in env vars', () => {
    const cmd = toastCommand('win32', title, body);
    expect(cmd.command).toBe('powershell.exe');
    expect(cmd.args.slice(0, 5)).toEqual([
      '-NoProfile',
      '-NonInteractive',
      '-ExecutionPolicy',
      'Bypass',
      '-EncodedCommand',
    ]);
    expect(cmd.args).toHaveLength(6);
    const script = Buffer.from(cmd.args[5], 'base64').toString('utf16le');
    expect(script).toContain('CreateTextNode($env:AWM_TOAST_TITLE)');
    expect(script).toContain('CreateTextNode($env:AWM_TOAST_BODY)');
    expect(script).toContain('ToastText02');
    expect(script).toContain(
      "CreateToastNotifier('{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\\WindowsPowerShell\\v1.0\\powershell.exe')",
    );
    expect(script).not.toContain('rm -rf');
    expect(script).not.toContain('zażółć');
    expect(cmd.env).toEqual({ AWM_TOAST_TITLE: title, AWM_TOAST_BODY: body });
    // the same script whatever the text
    expect(toastCommand('win32', 'other', 'text').args).toEqual(cmd.args);
  });

  it('darwin: osascript reads the text through system attribute', () => {
    const cmd = toastCommand('darwin', title, body);
    expect(cmd).toEqual({
      command: 'osascript',
      args: [
        '-e',
        'display notification (system attribute "AWM_TOAST_BODY") with title (system attribute "AWM_TOAST_TITLE")',
      ],
      env: { AWM_TOAST_TITLE: title, AWM_TOAST_BODY: body },
    });
  });

  it('linux: notify-send with the text as separate arguments after --', () => {
    expect(toastCommand('linux', '-t x', body)).toEqual({
      command: 'notify-send',
      args: ['--app-name=AWM', '--', '-t x', body],
      env: { AWM_TOAST_TITLE: '-t x', AWM_TOAST_BODY: body },
    });
  });

  it('cleans the text and returns null for other platforms', () => {
    expect(toastCommand('linux', 'a\nb', 'c\u0000d').env).toEqual({ AWM_TOAST_TITLE: 'a b', AWM_TOAST_BODY: 'c d' });
    expect(toastCommand('aix', 'a', 'b')).toBeNull();
    expect(toastCommand('freebsd', 'a', 'b')).toBeNull();
  });
});

describe('showToast', () => {
  const fakeSpawn = () => {
    const calls = [];
    const fn = (command, args, opts) => {
      const child = { handlers: {}, unrefCalled: false };
      child.on = (ev, h) => {
        child.handlers[ev] = h;
        return child;
      };
      child.unref = () => {
        child.unrefCalled = true;
      };
      calls.push({ command, args, opts, child });
      return child;
    };
    fn.calls = calls;
    return fn;
  };

  it('AWM_NOTIFY=0 shows nothing', () => {
    process.env.AWM_NOTIFY = '0';
    const spawnFn = fakeSpawn();
    expect(showToast('t', 'b', { platform: 'linux', spawnFn })).toBe(false);
    expect(spawnFn.calls).toHaveLength(0);
  });

  it('AWM_TOAST_LOG appends one JSON line per toast and spawns nothing', () => {
    const log = join(dir, 'toasts.log');
    process.env.AWM_TOAST_LOG = log;
    const spawnFn = fakeSpawn();
    expect(showToast('Title\n1', 'Body', { platform: 'win32', spawnFn })).toBe(true);
    expect(showToast('Title 2', 'Body 2', { platform: 'win32', spawnFn })).toBe(true);
    expect(readLog(log)).toEqual([
      { title: 'Title 1', body: 'Body' },
      { title: 'Title 2', body: 'Body 2' },
    ]);
    expect(spawnFn.calls).toHaveLength(0);
  });

  it('spawns the platform command detached and hidden with the text in env, ignores errors and unrefs', () => {
    const spawnFn = fakeSpawn();
    expect(showToast('Hi', 'there', { platform: 'linux', spawnFn })).toBe(true);
    expect(spawnFn.calls).toHaveLength(1);
    const { command, args, opts, child } = spawnFn.calls[0];
    expect(command).toBe('notify-send');
    expect(args).toEqual(['--app-name=AWM', '--', 'Hi', 'there']);
    expect(opts).toMatchObject({ detached: true, stdio: 'ignore', windowsHide: true });
    expect(opts.env).toMatchObject({ AWM_TOAST_TITLE: 'Hi', AWM_TOAST_BODY: 'there' });
    expect(opts.env.PATH ?? opts.env.Path).toBe(process.env.PATH ?? process.env.Path);
    expect(typeof child.handlers.error).toBe('function');
    expect(() => child.handlers.error(new Error('ENOENT'))).not.toThrow();
    expect(child.unrefCalled).toBe(true);
  });

  it('never throws: a throwing spawnFn or an unknown platform gives false', () => {
    const boom = () => {
      throw new Error('spawn failed');
    };
    expect(showToast('a', 'b', { platform: 'linux', spawnFn: boom })).toBe(false);
    const spawnFn = fakeSpawn();
    expect(showToast('a', 'b', { platform: 'aix', spawnFn })).toBe(false);
    expect(spawnFn.calls).toHaveLength(0);
    process.env.AWM_TOAST_LOG = join(dir, 'missing-dir', 'sub', 'toasts.log');
    expect(showToast('a', 'b')).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// awm-notify.mjs (CLI of the awm-ask skill)
// ---------------------------------------------------------------------------

let server;
let fakeUrl;
let routes; // { 'GET /api/tasks/t1?activityLimit=0': () => [status, json] }
let requests;

beforeAll(async () => {
  server = createServer((req, res) => {
    requests.push({ method: req.method, url: req.url });
    const handler = routes[`${req.method} ${req.url}`];
    const [status, json] = handler ? handler() : [404, { error: 'Task not found' }];
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(json));
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  fakeUrl = `http://127.0.0.1:${server.address().port}`;
});

afterAll(
  () =>
    new Promise((r) => {
      server.closeAllConnections();
      server.close(r);
    }),
);

beforeEach(() => {
  routes = {};
  requests = [];
});

function runNotify(args, env = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(...argv(SCRIPT, ...args), {
      env: {
        ...process.env,
        AWM_URL: fakeUrl,
        AWM_HOME: dir,
        AWM_TOKEN: '',
        AWM_AGENT_ID: '',
        AWM_NOTIFY: '',
        AWM_TOAST_LOG: join(dir, 'cli.log'),
        ...env,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => (stdout += d));
    child.stderr.on('data', (d) => (stderr += d));
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, stdout, stderr }));
  });
}

describe('awm-notify.mjs', () => {
  it('shows the toast and prints {"shown":true}', async () => {
    const r = await runNotify(['--title', 'AWM test', '--message=zażółć [a / b]']);
    expect(r.code).toBe(0);
    expect(r.stdout).toBe('{"shown":true}\n');
    expect(readLog(join(dir, 'cli.log'))).toEqual([{ title: 'AWM test', body: 'zażółć [a / b]' }]);
  });

  it('prints {"shown":false} with exit 0 when toasts are off', async () => {
    const r = await runNotify(['--title', 'T', '--message', 'M'], { AWM_NOTIFY: '0' });
    expect(r.code).toBe(0);
    expect(r.stdout).toBe('{"shown":false}\n');
  });

  it('exit 1 with the usage line on missing, unknown or mixed arguments', async () => {
    for (const args of [
      [],
      ['--title', 'T'],
      ['--message', 'M'],
      ['--title', 'T', '--message', 'M', '--nope'],
      ['--title', 'T', '--message', 'M', 'extra'],
      ['--task', 't1'],
      ['--question', 'q1'],
      ['--task', 't1', '--question', 'q1', '--title', 'T'],
      ['--task', 't1', '--question', 'q1', '--title', 'T', '--message', 'M'],
    ]) {
      const r = await runNotify(args);
      expect(r.code, args.join(' ')).toBe(1);
      expect(r.stdout).toBe('');
      expect(r.stderr).toContain(
        'usage: node awm-notify.mjs (--task <id> --question <id> | --title <text> --message <text>) [--awm-url <url>]',
      );
    }
    expect(requests).toHaveLength(0);
  });
});

describe('awm-notify.mjs --task/--question', () => {
  // A question text that would run commands if it ever reached a shell command line.
  const nasty = 'Should I run `git push --force` or $(rm -rf x) and $HOME?';
  const taskWith = (questions) => ({ id: 't1', title: 'T', status: 'in_progress', questions });
  const question = (over = {}) => ({
    id: 'q1',
    taskId: 't1',
    question: nasty,
    options: ['a', 'b', 'c'],
    status: 'open',
    ...over,
  });

  it('reads the question from the board and toasts it with its options', async () => {
    routes['GET /api/tasks/t1?activityLimit=0'] = () => [
      200,
      taskWith([question({ id: 'q0', question: 'other' }), question()]),
    ];
    const r = await runNotify(['--task', 't1', '--question', 'q1']);
    expect(r.code).toBe(0);
    expect(r.stdout).toBe('{"shown":true}\n');
    expect(readLog(join(dir, 'cli.log'))).toEqual([{ title: 'AWM: question on #t1', body: `${nasty} [a / b / c]` }]);
    expect(requests).toEqual([{ method: 'GET', url: '/api/tasks/t1?activityLimit=0' }]);
  });

  it('no options: the body is the question alone; --awm-url overrides AWM_URL', async () => {
    routes['GET /api/tasks/t1?activityLimit=0'] = () => [200, taskWith([question({ options: null })])];
    const r = await runNotify(['--task=t1', '--question=q1', '--awm-url', fakeUrl], { AWM_URL: 'http://127.0.0.1:1' });
    expect(r.code).toBe(0);
    expect(r.stdout).toBe('{"shown":true}\n');
    expect(readLog(join(dir, 'cli.log'))).toEqual([{ title: 'AWM: question on #t1', body: nasty }]);
  });

  it('question not found: {"shown":false}, exit 0, no toast', async () => {
    routes['GET /api/tasks/t1?activityLimit=0'] = () => [200, taskWith([question({ id: 'other' })])];
    const r = await runNotify(['--task', 't1', '--question', 'q1']);
    expect(r.code).toBe(0);
    expect(r.stdout).toBe('{"shown":false}\n');
    expect(r.stderr).toBe('');
    expect(existsSync(join(dir, 'cli.log'))).toBe(false);
  });

  it('unknown task or server down: {"shown":false}, exit 0', async () => {
    const unknown = await runNotify(['--task', 'nope', '--question', 'q1']);
    expect(unknown.code).toBe(0);
    expect(unknown.stdout).toBe('{"shown":false}\n');
    const down = await runNotify(['--task', 't1', '--question', 'q1'], { AWM_URL: 'http://127.0.0.1:1' });
    expect(down.code).toBe(0);
    expect(down.stdout).toBe('{"shown":false}\n');
    expect(existsSync(join(dir, 'cli.log'))).toBe(false);
  });

  it('AWM_NOTIFY=0: {"shown":false} without asking the server', async () => {
    routes['GET /api/tasks/t1?activityLimit=0'] = () => [200, taskWith([question()])];
    const r = await runNotify(['--task', 't1', '--question', 'q1'], { AWM_NOTIFY: '0' });
    expect(r.code).toBe(0);
    expect(r.stdout).toBe('{"shown":false}\n');
    expect(requests).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// awm-ask skill
// ---------------------------------------------------------------------------

describe('awm-ask skill', () => {
  const text = readFileSync(join(PLUGIN, 'skills', 'awm-ask', 'SKILL.md'), 'utf8');

  it('has the frontmatter, LF endings and the trigger phrases', () => {
    expect(text).toMatch(/^---\nname: awm-ask\ndescription: This skill should be used when .+\n---\n/);
    expect(text).not.toContain('\r');
    for (const phrase of [
      'awm ask',
      'ask the human and wait',
      'wait for my answer',
      "I'll answer on the board",
      'ask me on the AWM board',
    ]) {
      expect(text).toContain(`"${phrase}"`);
    }
  });

  it('documents the arguments, the limits, the single wait and the still-open path; no protocol number', () => {
    expect(text).toContain(
      '[--timeout <minutes>] [--options "a|b|c"] [--recommended <option>] [--subtask <id>] <question>',
    );
    expect(text).toContain('**Wait once:**');
    expect(text).toContain('1..240');
    expect(text).toContain('Ask once');
    expect(text).toContain('end the turn with the question repeated in chat');
    expect(text).toContain('No answer yet to <questionId>:');
    expect(text).toContain('leave the task `in_progress`');
    // A cancel carries a reason naming the decision, who made it and where.
    expect(text).toContain('cancel_question { questionId, reason, agentId }');
    expect(text).toContain('decided by <who>, in <where>');
    expect(text).toContain('ask_human');
    expect(text).toContain('wait_for_answer');
    expect(text).toContain('timeoutSec: 50');
    expect(text).toContain('cancel_question');
    expect(text).toContain('get_task');
    expect(text).toContain('awm-doc.mjs');
    // The question text never goes on a command line: the script reads it from the board by id.
    expect(text).toContain('awm-notify.mjs" --task <taskId> --question <questionId>');
    expect(text).not.toContain('--message="');
    expect(text).not.toContain('--title=');
    expect(text).not.toMatch(/awm-notify\.mjs"? --title/);
    expect(text).toContain('Still waiting for an answer to <questionId> (<elapsed> of <timeout> min).');
    expect(text).toContain('/awm:awm-start');
    expect(text).toContain('AWM_NOTIFY=0');
    expect(text).toContain('hooks.notify');
    expect(text).not.toMatch(/protocolVersion|protocol (v|version )?\d/i);
  });
});
