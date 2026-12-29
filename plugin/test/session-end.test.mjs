// SessionEnd hook (flush of running step timers) and the SessionStart helpers added with it (dropped-writes line,
// 30-day state prune).
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { argv } from './helpers/command.mjs';

const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), '..', 'hooks', 'scripts', 'session-end.mjs');

let server;
let fakeUrl;
let requests;
let awmHome;

beforeAll(async () => {
  server = createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      requests.push({ method: req.method, url: req.url, body: raw ? JSON.parse(raw) : undefined });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{}');
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  fakeUrl = `http://127.0.0.1:${server.address().port}`;
});
afterAll(() => new Promise((r) => server.close(r)));

beforeEach(() => {
  requests = [];
  awmHome = mkdtempSync(join(tmpdir(), 'awm-session-end-test-'));
  process.env.AWM_HOME = awmHome;
  return () => rmSync(awmHome, { recursive: true, force: true });
});

function runHook(payload) {
  return new Promise((resolve, reject) => {
    const child = spawn(...argv(SCRIPT), {
      env: { ...process.env, AWM_URL: fakeUrl, AWM_HOME: awmHome, AWM_TOKEN: '', AWM_DEDUPE_MS: '0' },
      stdio: ['pipe', 'ignore', 'ignore'],
    });
    child.on('error', reject);
    child.on('close', resolve);
    child.stdin.end(JSON.stringify({ hook_event_name: 'SessionEnd', cwd: awmHome, ...payload }));
  });
}

describe('session-end', () => {
  it('sends the effort of a running step timer and removes the timer', async () => {
    const sessions = join(awmHome, 'sessions');
    mkdirSync(join(sessions, 's1.timers'), { recursive: true });
    writeFileSync(join(sessions, 's1.json'), JSON.stringify({ agentId: 'a1' }));
    const timer = join(sessions, 's1.timers', 'st1.json');
    writeFileSync(timer, JSON.stringify({ subtaskId: 'st1', startedAt: new Date(Date.now() - 120_000).toISOString() }));
    expect(await runHook({ session_id: 's1', reason: 'other' })).toBe(0);
    const patch = requests.find((r) => r.method === 'PATCH' && r.url === '/api/subtasks/st1');
    expect(patch.body.effort.seconds).toBeGreaterThanOrEqual(120);
    expect(existsSync(timer)).toBe(false);
  });

  it('does nothing without timers', async () => {
    expect(await runHook({ session_id: 's2' })).toBe(0);
    expect(requests).toHaveLength(0);
  });
});

describe('session start helpers', () => {
  it('failedWritesLine reports only entries newer than the last shown one', async () => {
    const { failedWritesLine } = await import('../hooks/scripts/outbox.mjs');
    expect(failedWritesLine()).toBe('');
    const f = join(awmHome, 'outbox.failed.jsonl');
    writeFileSync(f, `${JSON.stringify({ failedAt: '2026-01-01T00:00:00.000Z' })}\n`);
    expect(failedWritesLine()).toMatch(/1 board write/);
    expect(failedWritesLine()).toBe('');
    writeFileSync(
      f,
      `${JSON.stringify({ failedAt: '2026-01-01T00:00:00.000Z' })}\n${JSON.stringify({ failedAt: '2026-02-01T00:00:00.000Z' })}\n`,
    );
    expect(failedWritesLine()).toMatch(/1 board write/);
  });

  it('pruneSessionState deletes state files older than 30 days only', async () => {
    const { pruneSessionState } = await import('../hooks/scripts/lib.mjs');
    const dir = join(awmHome, 'sessions');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'old.json'), '{}');
    writeFileSync(join(dir, 'new.json'), '{}');
    const old = new Date(Date.now() - 31 * 86400_000);
    utimesSync(join(dir, 'old.json'), old, old);
    pruneSessionState();
    expect(existsSync(join(dir, 'old.json'))).toBe(false);
    expect(existsSync(join(dir, 'new.json'))).toBe(true);
  });
});
