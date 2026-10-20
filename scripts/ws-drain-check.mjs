#!/usr/bin/env node
// Checks that a WebSocket client survives a blue/green switch: connect to /api/ws, wait until the socket is
// closed with 1012 (run `node scripts/deploy.mjs` meanwhile), reconnect and expect `hello` from another instance.
//   node scripts/ws-drain-check.mjs [url]   (default ws://127.0.0.1:$AWM_PORT/api/ws)
// Needs the `ws` package (resolved from packages/server, so run `pnpm install` first).
import { createRequire } from 'node:module';

const require = createRequire(new URL('../packages/server/package.json', import.meta.url));
const { WebSocket } = require('ws');

const url = process.argv[2] ?? `ws://127.0.0.1:${process.env.AWM_PORT || '4000'}/api/ws`;
const t0 = Date.now();
const log = (m) => console.log(`[ws-check +${((Date.now() - t0) / 1000).toFixed(1)}s] ${m}`);

function connect() {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, 'awm.v1', { headers: { Origin: new URL(url.replace(/^ws/, 'http')).origin } });
    ws.once('error', reject);
    ws.on('open', () => ws.send(JSON.stringify({ type: 'subscribe', projects: '*', hints: false })));
    ws.on('message', (d) => {
      const m = JSON.parse(String(d));
      if (m.type === 'hello') resolve({ ws, hello: m });
    });
  });
}

const first = await connect();
log(
  `hello #1 instanceId=${first.hello.instanceId} (subprotocol ${first.ws.protocol}); waiting for close (run deploy.mjs now)`,
);
const code = await new Promise((r) => first.ws.once('close', (c) => r(c)));
log(`closed with ${code}`);
let second;
for (let i = 0; i < 60 && !second; i++) {
  try {
    second = await connect();
  } catch {
    await new Promise((r) => setTimeout(r, 500));
  }
}
if (!second) {
  log('FAIL: no reconnect');
  process.exit(1);
}
log(`hello #2 instanceId=${second.hello.instanceId}`);
second.ws.close();
const ok = code === 1012 && second.hello.instanceId !== first.hello.instanceId;
log(ok ? 'OK' : 'FAIL');
process.exit(ok ? 0 : 1);
