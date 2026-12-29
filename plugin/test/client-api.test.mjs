// api.rs and hook.rs against api(), acquireOnce() and main() of lib.mjs.
import { spawn } from 'node:child_process';
import { mkdtempSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PROBE, viaNode, viaRust } from './helpers/client-probe.mjs';

const LIB = pathToFileURL(join(import.meta.dirname, '../hooks/scripts/lib.mjs')).href;
// The shape of the probe's `api` answer (node-probe.mjs keeps only the message).
const NODE_API = `
  const lib = await import(${JSON.stringify(LIB)});
  const [path, init] = JSON.parse(process.argv[1]);
  let out;
  try {
    out = { value: await lib.api(path, init) };
  } catch (e) {
    out = { error: e.message, status: e.status ?? null, retryAfter: e.retryAfter ?? null,
      unknownAgent: lib.isUnknownAgent(e) };
  }
  process.stdout.write(JSON.stringify(out));
`;

const NODE_LOCK = `
  const lib = await import(${JSON.stringify(LIB)});
  const input = JSON.parse(process.argv[1]);
  process.stdout.write(JSON.stringify(lib.acquireOnce(input, ['node', '/x/session-start.mjs'])));
`;

const homes = [];
const home = () => {
  const dir = mkdtempSync(join(tmpdir(), 'awm-client-api-'));
  homes.push(dir);
  return dir;
};
const clean = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('AWM_')));

/** Runs a child and resolves to {code, stdout, stderr}. */
function exec(exe, args, { env = {}, input, closeStdout } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(exe, args, { env: { ...clean, ...env }, stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    if (closeStdout) child.stdout.destroy();
    else child.stdout.on('data', (d) => (stdout += d));
    child.stderr.on('data', (d) => (stderr += d));
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, stdout, stderr }));
    child.stdin.on('error', () => {});
    child.stdin.end(input ?? '');
  });
}

describe.skipIf(!PROBE)('api()', () => {
  let server;
  let other;
  let port;
  let otherPort;
  let seen = [];
  const HEADERS = [
    'accept',
    'authorization',
    'content-type',
    'content-length',
    'x-awm-agent-id',
    'x-awm-agent-secret',
    'user-agent',
  ];

  const handle = (req, res) => {
    const chunks = [];
    req.on('data', (d) => chunks.push(d));
    req.on('end', () => {
      const headers = Object.fromEntries(HEADERS.filter((h) => h in req.headers).map((h) => [h, req.headers[h]]));
      seen.push({ method: req.method, url: req.url, headers, body: Buffer.concat(chunks).toString() });
      Object.defineProperty(seen.at(-1), 'all', { value: req.headers }); // not enumerable: Node's fetch sends more
      const url = new URL(req.url, 'http://x');
      const status = Number(url.searchParams.get('status') || 200);
      const send = (code, body, extra = {}) => {
        res.writeHead(code, extra);
        res.end(body);
      };
      switch (url.pathname) {
        case '/ok':
          return send(status, '{"b":1,"a":["ä","\\ud83d"]}');
        case '/big':
          return send(200, JSON.stringify('x'.repeat(11_000_000)));
        case '/empty':
          return send(status, '');
        case '/bom':
          return send(200, '﻿[1]');
        case '/bad':
          return send(200, '{"a":');
        case '/error':
          return send(status, '{"error":"Agent not found: x"}');
        case '/plain':
          return send(status, '<html>nope</html>');
        case '/odd-error':
          return send(status, '{"error":{"a":1}}');
        case '/retry':
          return send(429, '{"error":"slow down"}', { 'retry-after': '7' });
        case '/slow':
          return setTimeout(() => send(200, '{}'), 2000);
        case '/stall':
          res.writeHead(status, { 'content-type': 'application/json' });
          res.write('{"a":');
          return setTimeout(() => res.end('1}'), 2000);
        case '/redirect':
          return send(status, '', { location: url.searchParams.get('to') });
        case '/nowhere':
          return send(302, '{"error":"no location"}');
        case '/loop':
          return send(307, '', { location: '/loop' });
        default:
          return send(404, '');
      }
    });
  };

  beforeAll(async () => {
    server = createServer(handle);
    other = createServer(handle);
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    await new Promise((r) => other.listen(0, '127.0.0.1', r));
    port = server.address().port;
    otherPort = other.address().port;
  });
  afterAll(() => {
    for (const s of [server, other]) {
      s.closeAllConnections();
      s.close();
    }
    for (const dir of homes.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  /** Same call on both sides; returns Node's answer and requests after comparing Rust's with them. */
  async function same(path, init = {}, env = {}) {
    const dir = home();
    const e = { AWM_HOME: dir, HOME: dir, AWM_URL: `http://127.0.0.1:${port}/mcp`, ...env };
    const args = ['--input-type=module', '-e', NODE_API, '--', JSON.stringify([path, init])];
    seen = [];
    const nodeRun = await exec(process.execPath, args, { env: e });
    const nodeSeen = seen;
    seen = [];
    const rust = await viaRust('api', [path, init], { env: e });
    const rustSeen = seen;
    const { responded, ...answer } = rust.value;
    const expected = JSON.parse(nodeRun.stdout);
    // JSON.parse keeps half an emoji, the client reads it as U+FFFD.
    const want = JSON.parse(JSON.stringify(expected).replaceAll('\\ud83d', '�'));
    if (want.status === null && want.error?.startsWith('Unexpected')) expect(answer.error).toMatch(/^Unexpected/);
    else expect(answer).toEqual(want);
    expect(rustSeen).toEqual(nodeSeen);
    return { ...expected, responded, seen: rustSeen };
  }

  it('reads 200, 204, empty, BOM and more than 10 MB', async () => {
    const ok = await same('/ok');
    expect(ok.responded).toBe(true);
    expect(ok.seen[0].headers['user-agent']).toBe('node');
    expect((await same('/empty')).value).toBe(null);
    expect((await same('/empty?status=204')).value).toBe(null);
    expect((await same('/bom')).value).toEqual([1]);
    expect((await same('/big')).value).toHaveLength(11_000_000);
    await same('/bad');
  });

  it('sends the body and the headers as fetch does', async () => {
    const agent = { 'x-awm-agent-id': 'a1', 'x-awm-agent-secret': 's' };
    await same('/ok', { method: 'POST', body: { a: 'ä', n: 1.0 }, headers: agent });
    await same('/ok', { method: 'PATCH', body: null });
    await same('/ok', { method: 'POST', body: 'raw text' });
    await same('/ok', { method: 'POST', body: '{}', headers: { 'content-type': 'application/json' } });
    await same('/ok', { method: 'POST' });
    await same('/ok', { method: 'PUT' });
    await same('/ok', { method: 'DELETE' });
    await same('/ok', { method: 'DELETE', body: { a: 1 } });
    await same(`/ok?q=a b&x={"ä"}'^#frag`, { headers: { accept: 'text/plain' } });
    await same(`/ok/{ä}\`^'"<>`);
    const token = await same('/ok', { headers: { authorization: 'mine' } }, { AWM_TOKEN: ' tok ' });
    expect(token.seen[0].headers.authorization).toBe('Bearer tok');
  });

  it('turns error statuses into the same messages', async () => {
    const err = await same('/error?status=404');
    expect(err.unknownAgent).toBe(true);
    expect(err.error).toBe('GET /error?status=404 -> HTTP 404: Agent not found: x');
    await same('/plain?status=500', { method: 'POST', body: {} });
    await same('/odd-error?status=400');
    await same('/empty?status=503');
    await same('/nowhere');
    expect((await same('/retry')).retryAfter).toBe('7');
  });

  it('times out before the headers and inside the body', async () => {
    expect((await same('/slow', { timeoutMs: 200 })).responded).toBe(false);
    expect((await same('/stall', { timeoutMs: 300 })).responded).toBe(true);
    const failed = await same('/stall?status=500', { timeoutMs: 300 });
    expect(failed.error).toBe('GET /stall?status=500 -> HTTP 500');
  });

  it('fails on a refused connection, a proxy variable notwithstanding', async () => {
    const refused = await same('/ok', {}, { AWM_URL: 'http://127.0.0.1:1' });
    expect(refused.error).toBe('fetch failed');
    expect(refused.responded).toBe(false);
    const direct = await same('/ok', {}, { HTTP_PROXY: 'http://127.0.0.1:1', http_proxy: 'http://127.0.0.1:1' });
    expect(direct.value).toBeDefined();
  });

  it('follows redirects as fetch does', async () => {
    const headers = { 'x-awm-agent-id': 'a1' };
    const env = { AWM_TOKEN: 'tok' };
    for (const status of [301, 302, 303, 307, 308]) {
      for (const method of ['GET', 'POST', 'PATCH']) {
        const init = { method, headers, ...(method === 'GET' ? {} : { body: { a: 1 } }) };
        await same(`/redirect?status=${status}&to=/ok`, init, env);
      }
    }
    await same('/redirect?status=302&to=ok', {}, env);
    expect((await same('/loop')).error).toBe('fetch failed');
  });

  // On purpose not as lib.mjs: its fetch drops only `authorization` and sends the agent's id, secret and body on.
  it('gives another origin nothing that identifies the agent', async () => {
    const dir = home();
    const env = { AWM_HOME: dir, HOME: dir, AWM_URL: `http://127.0.0.1:${port}`, AWM_TOKEN: 'tok' };
    const headers = { 'x-awm-agent-id': 'a1', 'x-awm-agent-secret': 's3', 'x-other': 'x' };
    const to = encodeURIComponent(`http://127.0.0.1:${otherPort}/ok`);
    const cross = async (status, init) => {
      seen = [];
      const { value } = await viaRust('api', [`/redirect?status=${status}&to=${to}`, { headers, ...init }], { env });
      expect(seen[0].headers).toMatchObject({ authorization: 'Bearer tok', 'x-awm-agent-secret': 's3' });
      return { value, second: seen.slice(1) };
    };
    for (const status of [301, 302, 303, 307, 308]) {
      const { second } = await cross(status, {});
      expect(second).toHaveLength(1);
      expect(Object.keys(second[0].all).sort()).toEqual(['accept', 'host', 'user-agent']);
    }
    const body = { agentId: 'a1.s3' };
    // The redirect turns this POST into a GET without a body.
    const asGet = await cross(302, { method: 'POST', body });
    expect(asGet.second).toMatchObject([{ method: 'GET', body: '' }]);
    expect(JSON.stringify(asGet.second)).not.toContain('s3');
    for (const status of [307, 308]) {
      const kept = await cross(status, { method: 'POST', body });
      expect(kept.second).toEqual([]);
      expect(kept.value.error).toMatch(/^redirect to another origin refused/);
    }
  });

  it('serves two threads', async () => {
    const dir = home();
    const env = { AWM_HOME: dir, HOME: dir, AWM_URL: `http://127.0.0.1:${port}` };
    const out = await viaRust('apiParallel', ['/empty'], { env });
    expect(out.value).toEqual([{ value: null }, { value: null }]);
  });

  it('refuses a token with a line break without showing it', async () => {
    const dir = home();
    writeFileSync(join(dir, 'token'), 'sec\nret\n');
    const env = { AWM_HOME: dir, HOME: dir, AWM_URL: `http://127.0.0.1:${port}`, AWM_DEBUG: '1' };
    const r = await exec(PROBE, ['api', '["/ok"]'], { env });
    expect(r.code).toBe(0);
    expect(r.stdout).toContain('invalid header value for authorization');
    expect(r.stdout + r.stderr).not.toContain('sec');
  });
});

describe.skipIf(!PROBE)('dedupe', () => {
  afterAll(() => {
    for (const dir of homes.splice(0)) rmSync(dir, { recursive: true, force: true });
  });
  const envOf = (dir, extra = {}) => ({ AWM_HOME: dir, HOME: dir, AWM_URL: 'http://127.0.0.1:1', ...extra });
  const node = (input, env) =>
    viaNode('lib.mjs', 'acquireOnce', [input, ['node', '/x/session-start.mjs']], { env }).then((r) => r.value);
  const rust = (input, env) => viaRust('acquireOnce', [input, 'session-start'], { env }).then((r) => r.value);
  const locks = (dir) => readdirSync(join(dir, 'locks'));

  // Raw text: the numbers have to reach both parsers as written.
  const PAYLOADS = [
    '{"session_id":"s1"}',
    '{"session_id":"s1","hook_event_name":"SessionStart","source":"startup","prompt":"ä 😀 \\" \\\\ \\u0001 \\u2028\\n"}',
    '{"session_id":"s1","tool_use_id":null,"stop_hook_active":false,"agent_id":"a","notification_type":"idle","trigger":0}',
    '{"session_id":5,"prompt":[1.0,-0,0.000001,1e-7,1e21,123456789012345678,-1.5,{"b":1,"10":2,"2":3,"01":4,"a":null}]}',
  ];

  it('one lock for Node and Rust, whoever comes first', async () => {
    for (const raw of PAYLOADS) {
      for (const [first, second] of [
        [node, rust],
        [rust, node],
      ]) {
        const dir = home();
        const send = async (side) => {
          if (side === rust) {
            const r = await exec(PROBE, ['acquireOnce', `[${raw},"session-start"]`], { env: envOf(dir) });
            return JSON.parse(r.stdout).value;
          }
          const args = ['--input-type=module', '-e', NODE_LOCK, '--', raw];
          return JSON.parse((await exec(process.execPath, args, { env: envOf(dir) })).stdout);
        };
        expect([raw, await send(first), await send(second)]).toEqual([raw, true, false]);
        expect(locks(dir)).toHaveLength(1);
      }
    }
  });

  it('takes over an old lock, and runs without a session or with the window off', async () => {
    const dir = home();
    const input = { session_id: 's' };
    for (const side of [node, rust]) {
      expect(await side({ session_id: '' }, envOf(dir))).toBe(true);
      expect(await side({}, envOf(dir))).toBe(true);
    }
    expect(await node(input, envOf(dir))).toBe(true);
    const old = new Date(Date.now() - 60_000);
    utimesSync(join(dir, 'locks', locks(dir)[0]), old, old);
    expect(await rust(input, envOf(dir))).toBe(true);
    expect(await node(input, envOf(dir))).toBe(false);
    expect(await rust(input, envOf(dir, { AWM_DEDUPE_MS: '0' }))).toBe(true);
    const blocked = home();
    writeFileSync(join(blocked, 'locks'), 'a file');
    expect(await node(input, envOf(blocked))).toBe(true);
    expect(await rust(input, envOf(blocked))).toBe(true);
  });

  it('reads AWM_DEDUPE_MS as Number() does', async () => {
    const dir = home();
    for (const raw of [
      '',
      ' ',
      '0',
      '-0',
      '-1',
      '12.5',
      ' 7 ',
      '1e3',
      '0x10',
      '0b11',
      '5px',
      'Infinity',
      'nan',
      '.5',
    ]) {
      const env = envOf(dir, { AWM_DEDUPE_MS: raw });
      const n = raw.trim() === '' ? 5000 : Number(raw);
      // + 0: JSON has no -0.
      const want = Number.isFinite(n) && n >= 0 ? n + 0 : 5000;
      expect([raw, (await viaRust('dedupeWindowMs', [], { env })).value]).toEqual([raw, want]);
    }
  });
});

describe.skipIf(!PROBE)('run()', () => {
  afterAll(() => {
    for (const dir of homes.splice(0)) rmSync(dir, { recursive: true, force: true });
  });
  const hook = (mode, input, opts = {}) => {
    const dir = opts.dir ?? home();
    const env = { AWM_HOME: dir, HOME: dir, AWM_URL: 'http://127.0.0.1:1', ...opts.env };
    return exec(PROBE, ['run', JSON.stringify(['session-start', mode])], { ...opts, env, input });
  };

  it('hands the body the payload, {} for anything that is not an object', async () => {
    const ok = await hook('emit', '﻿ {"b":1,"a":"ä"} \n');
    expect([ok.code, ok.stdout]).toEqual([0, '{"b":1,"a":"ä"}']);
    for (const input of ['', '  \n', 'not json', '[1]', '"x"', '5', 'null']) {
      const r = await hook('emit', input);
      expect([input, r.code, r.stdout]).toEqual([input, 0, '{}']);
    }
  });

  it('exits 0 when the body fails or panics, silent without AWM_DEBUG', async () => {
    for (const [mode, message] of [
      ['fail', 'body failed'],
      ['panic', 'body panicked'],
      ['threadPanic', 'thread panicked'],
    ]) {
      expect(await hook(mode, '{}')).toEqual({ code: 0, stdout: '', stderr: '' });
      const debug = await hook(mode, '{}', { env: { AWM_DEBUG: '1' } });
      expect(debug.code).toBe(0);
      expect(debug.stderr).toContain(message);
    }
  });

  it('survives a closed stdout and skips a duplicate', async () => {
    const big = JSON.stringify({ x: 'y'.repeat(1_000_000) });
    const closed = await hook('emit', big, { closeStdout: true, env: { AWM_DEBUG: '1' } });
    expect([closed.code, closed.stderr]).toEqual([0, '[awm] body done\n']);
    const dir = home();
    expect((await hook('emit', '{"session_id":"s"}', { dir })).stdout).toBe('{"session_id":"s"}');
    const second = await hook('emit', '{"session_id":"s"}', { dir, env: { AWM_DEBUG: '1' } });
    expect([second.code, second.stdout, second.stderr]).toEqual([0, '', '[awm] duplicate hook invocation skipped\n']);
  });
});
