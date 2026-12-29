// The Rust client's toast.rs and statusline.rs answer like toast.mjs and format.mjs, and the statusline cache written by
// one side is served by the other. Skipped without AWM_CLIENT_PROBE (functions) / AWM_CLIENT_BIN (cache).
import { spawn, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { toastCommand, toastText } from '../hooks/scripts/toast.mjs';
import { formatSegment } from '../statusline/format.mjs';
import { PROBE, viaRust } from './helpers/client-probe.mjs';

const BIN = process.env.AWM_CLIENT_BIN ? resolve(process.env.AWM_CLIENT_BIN) : '';
const SCRIPT = join(import.meta.dirname, '..', 'statusline', 'awm-status.mjs');

async function same(name, fn, ...args) {
  const rust = await viaRust(name, args);
  expect(rust, `${name}(${JSON.stringify(args)})`).toEqual({ value: JSON.parse(JSON.stringify(fn(...args))) });
}

describe.skipIf(!PROBE)('toast', () => {
  const texts = [
    '',
    '  a\tb\r\nc\u0000\u0007\u001b[31m\u007f\u0085\u009f ',
    'a\u00a0\u2028\u2029\u3000\ufeffb',
    '-t "q" $(rm -rf /) `x`; & | <tag> zażółć',
    'x'.repeat(60),
    'x'.repeat(61),
    `${'x'.repeat(58)}😀😀`,
    `${'x'.repeat(57)}😀😀`,
    `${'x'.repeat(57)}   yyyyy`,
    'b'.repeat(500),
    '😀'.repeat(200),
  ];

  it('toastText and toastCommand on every platform', async () => {
    for (const text of texts) {
      await same('toastText', toastText, text, text);
      for (const platform of ['linux', 'darwin', 'win32', 'aix'])
        await same('toastCommand', toastCommand, platform, text, `${text} end`);
    }
  }, 60_000);
});

describe.skipIf(!PROBE)('formatSegment', () => {
  const now = Date.parse('2026-10-09T12:00:00.000Z');
  const seen = new Date(now - 4 * 60_000 - 1).toISOString();
  const holder = { id: 'ag1', name: 'co\ndex\u001b 1', lastSeenAt: seen, staleAt: null };
  const base = {
    title: 'T',
    subtaskCounts: { total: 7, done: 3 },
    openQuestions: 2,
    assignedAgent: holder,
  };

  it('every branch', async () => {
    const tasks = [
      null,
      {},
      base,
      { ...base, title: 'x'.repeat(41) },
      { ...base, title: '😀'.repeat(41) },
      { ...base, title: null, subtaskCounts: { total: 2 }, openQuestions: 0 },
      { ...base, subtaskCounts: null, assignedAgent: null },
      { ...base, assignedAgent: { ...holder, id: 'ag2' } },
      { ...base, assignedAgent: { ...holder, staleAt: seen } },
      { ...base, assignedAgent: { ...holder, lastSeenAt: 'garbage' } },
      { ...base, assignedAgent: { ...holder, lastSeenAt: new Date(now - 15 * 60_000).toISOString() } },
    ];
    for (const task of tasks)
      for (const ascii of [false, true])
        await same('formatSegment', formatSegment, { task, agentId: 'ag1', now, ascii });
  }, 60_000);
});

describe.skipIf(!BIN)('awm-doc', () => {
  const script = join(import.meta.dirname, '..', 'scripts', 'awm-doc.mjs');

  it('sends the same bytes and prints the same output and errors', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'awm-doc-cross-'));
    let bodies = [];
    const server = createServer((req, res) => {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        bodies.push([req.url, req.headers['content-type'], Buffer.concat(chunks).toString('hex')]);
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end('{"id":"d1","name":"n","noteEntries":[{"body":"x"}]}');
      });
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    try {
      const url = `http://127.0.0.1:${server.address().port}`;
      const env = { ...process.env, AWM_HOME: dir, AWM_URL: url, AWM_TOKEN: '', AWM_AGENT_ID: '' };
      const run = (exe, prefix, args) =>
        new Promise((done) => {
          bodies = [];
          const child = spawn(exe, [...prefix, ...args], { env, cwd: dir, stdio: ['ignore', 'pipe', 'pipe'] });
          let out = '';
          let err = '';
          child.stdout.on('data', (d) => (out += d));
          child.stderr.on('data', (d) => (err += d));
          child.on('close', (code) => done({ code, out, err, bodies }));
        });
      writeFileSync(join(dir, 'a ł.md'), '\ufeff\ufeff# ł 😀\r\n\t"q" \\ \u2028\u001b\r\n\r\n');
      writeFileSync(join(dir, 'bad.md'), Buffer.from([0x61, 0xe2, 0x82, 0x62, 0xf0, 0x80, 0xed, 0xa0, 0x80, 0xff]));
      writeFileSync(join(dir, 'x.md'), 'x');
      const base = ['--agent', 'a1', '--task', 'AWM 1/ł'];
      for (const args of [
        [...base, '--file', 'a ł.md', '--subtask', 's1'],
        [...base, '--file', 'bad.md', '--name', '--odd'],
        [...base, '--file', 'x.md', '--as=note'],
        [...base, '--file', 'a ł.md', '--as', 'note'],
        [...base, '--file', '.'],
        [...base, '--file', 'missing'],
        [...base, '--file', 'x.md/y'],
        [...base, '--file', '-'],
        [...base, '--file='],
        [...base, '--file'],
        [...base, 'x.md'],
      ]) {
        const node = await run(process.execPath, [script], args);
        expect(await run(BIN, ['awm-doc'], args), args.join(' ')).toEqual(node);
      }
    } finally {
      server.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);
});

describe.skipIf(!BIN)('statusline cache', () => {
  const node = [process.execPath, [SCRIPT]];
  const rust = [BIN, ['awm-status']];

  it('is served across Node and Rust in both directions', () => {
    const home = mkdtempSync(join(tmpdir(), 'awm-statusline-cross-'));
    try {
      mkdirSync(join(home, 'sessions'), { recursive: true });
      // A port nothing listens on: a run that misses the cache finds the board down and prints nothing.
      const env = { ...process.env, AWM_HOME: home, AWM_URL: 'http://127.0.0.1:1', AWM_TOKEN: '' };
      const run = ([exe, args], sid) => {
        const input = JSON.stringify({ session_id: sid });
        const r = spawnSync(exe, args, { env, input, encoding: 'utf8', timeout: 20_000 });
        expect([r.status, r.stderr]).toEqual([0, '']);
        return r.stdout;
      };
      const cacheFile = (name) => join(home, 'statusline', `${name}.json`);
      const session = (sid, taskId) =>
        writeFileSync(
          join(home, 'sessions', `${sid.replace(/[^A-Za-z0-9_.-]/g, '_')}.json`),
          JSON.stringify({ agentId: 'ag1', ...(taskId ? { taskId } : {}) }),
        );
      for (const [writer, reader, sid] of [
        [node, rust, 'n ó'],
        [rust, node, 'r ó'],
      ]) {
        session(sid);
        expect(run(writer, sid)).toBe('AWM ▸ no task\n');
        const file = cacheFile(sid.replace(/[^A-Za-z0-9_.-]/g, '_'));
        const written = readFileSync(file, 'utf8');
        expect(written).toMatch(/^\{"fetchedAt":\d+,"taskId":null,"task":null,"down":false\}$/);
        const task = { id: 't1', title: 'Cached', assignedAgent: null };
        writeFileSync(file, JSON.stringify({ fetchedAt: Date.now(), taskId: null, task, down: false }));
        expect(run(reader, sid)).toBe('AWM ▸ Cached\n');
      }
      // The same bytes for an unreachable board.
      const down = [node, rust].map((cmd, i) => {
        session(`d${i}`, 't1');
        expect(run(cmd, `d${i}`)).toBe('');
        return readFileSync(cacheFile(`d${i}`), 'utf8').replace(/\d{13}/, 'N');
      });
      expect(down[1]).toBe(down[0]);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  }, 60_000);
});
