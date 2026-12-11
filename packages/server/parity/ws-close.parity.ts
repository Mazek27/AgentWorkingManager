import { expect } from 'vitest';
import { WebSocket } from 'ws';
import { parity, useTarget } from './scenario.js';

const target = useTarget();

/** A raw socket: the caller decides on subprotocol and credentials. Resolves with the close code once the server closes it. */
function rawClose(
  baseURL: string,
  opts: { protocol?: string; token?: string } = {},
): Promise<{ code: number; reason: string; protocol: string }> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(
      `${baseURL.replace('http', 'ws')}/api/ws`,
      opts.protocol === undefined ? [] : opts.protocol,
      { headers: opts.token === undefined ? {} : { authorization: `Bearer ${opts.token}` } },
    );
    ws.once('error', reject);
    ws.once('close', (code, reason) => resolve({ code, reason: reason.toString(), protocol: ws.protocol }));
  });
}

parity(target, ['ws:close:4401', 'GET /api/ws'], 'no credential closes the socket with 4401', async (s) => {
  // The upgrade succeeds and the socket is closed at once: a browser cannot read a refused handshake's status.
  const bare = await rawClose(s.target.baseURL, { protocol: 'awm.v1' });
  s.record('no token', bare);
  expect(bare.code).toBe(4401);
  const wrong = await rawClose(s.target.baseURL, { protocol: 'awm.v1', token: 'not-the-token-not-the-token-0000' });
  s.record('wrong token', wrong);
  expect(wrong.code).toBe(4401);
});

parity(target, ['ws:close:1002', 'GET /api/ws'], 'missing subprotocol closes the socket with 1002', async (s) => {
  const none = await rawClose(s.target.baseURL, { token: s.target.token });
  s.record('no subprotocol', none);
  expect(none.code).toBe(1002);
  const other = await rawClose(s.target.baseURL, { token: s.target.token, protocol: 'something.else' });
  s.record('other subprotocol', other);
  expect(other.code).toBe(1002);
});

parity(target, ['ws:close:4429', 'ws:hello', 'GET /api/ws'], 'the ninth socket is closed with 4429', async (s) => {
  const open = [];
  for (let i = 0; i < 8; i++) {
    const ws = await s.ws();
    await ws.waitFor((f) => f.type === 'hello');
    open.push(ws);
  }
  const ninth = await s.ws();
  const closed = await ninth.closed;
  s.record('ninth socket', closed);
  expect(closed.code).toBe(4429);
  expect(ninth.frames.filter((f) => f.type === 'hello')).toHaveLength(0);
  // The first eight are unaffected.
  open[0]?.send({ type: 'ping' });
  s.record('first socket still works', (await open[0]?.waitFor((f) => f.type === 'pong'))?.type);
  // Closing one frees a slot.
  open[1]?.close();
  await open[1]?.closed;
  const again = await s.ws();
  s.record('after a close', (await again.waitFor((f) => f.type === 'hello')).type);
  for (const w of [...open, again]) w.close();
});
