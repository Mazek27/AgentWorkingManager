import { expect, it } from 'vitest';
import { WebSocket } from 'ws';
import { startTarget } from './harness.js';

// Graceful shutdown closes every socket with 1012 (service restart). It needs its own server (the signal ends it), so
// it is a plain test, not a snapshot scenario: the checklist line is in the title like the other scenarios. The sockets
// are raw (not target.ws()): target.stop() terminates the sockets it opened before it sends SIGTERM.
it('SIGTERM closes open sockets with 1012 [ws:close:1012 | ws:hello]', async () => {
  const target = await startTarget();
  try {
    const open = () =>
      new Promise<WebSocket>((resolve, reject) => {
        const ws = new WebSocket(`${target.baseURL.replace('http', 'ws')}/api/ws`, 'awm.v1', {
          headers: { authorization: `Bearer ${target.token}` },
        });
        ws.once('error', reject);
        ws.once('message', () => resolve(ws)); // hello
      });
    const closed = (ws: WebSocket) => new Promise<number>((r) => ws.once('close', (code) => r(code)));
    const a = await open();
    const b = await open();
    a.send(JSON.stringify({ type: 'subscribe', projects: '*', hints: false }));
    const codes = Promise.all([closed(a), closed(b)]);
    await target.stop();
    expect(await codes).toEqual([1012, 1012]);
  } finally {
    await target.dispose();
  }
});
