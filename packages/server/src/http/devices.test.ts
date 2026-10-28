import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  DEVICE_CODE_TTL_MS,
  DEVICE_COOKIE,
  DEVICE_REQUEST_COOKIE,
  DEVICE_SESSION_COOKIE,
  DEVICE_SESSION_RENEW_MS,
  type DeviceList,
  type DeviceRequestState,
  type ServerEvent,
} from '@awm/shared';
import { afterEach, describe, expect, it } from 'vitest';
import { type AwmApp, createApp } from '../app.js';
import type { AuthConfig } from '../auth/config.js';
import { AUTH_OFF } from '../auth/config.js';
import { type DeviceConfig, loadDeviceConfig } from '../auth/devices-config.js';
import { openDb } from '../db/index.js';
import { EventBus } from '../events.js';
import { createMcpHandler } from '../mcp/index.js';
import { createServices, runAsUser, type Services } from '../services/index.js';
import { loadProxyConfig } from './client-ip.js';
import { NO_LIMITS } from './limits.js';

let cleanup: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const fn of cleanup.reverse()) await fn();
  cleanup = [];
});

interface Stack {
  app: AwmApp;
  services: Services;
  clock: { t: number };
  peer: { value: string };
  events: ServerEvent[];
  sqlite: ReturnType<typeof openDb>['sqlite'];
}

function makeStack(
  opts: { auth?: AuthConfig; env?: NodeJS.ProcessEnv; trustProxy?: string; localPeers?: string } = {},
): Stack {
  const { sqlite, db } = openDb(':memory:');
  const clock = { t: Date.parse('2026-10-28T10:00:00.000Z') };
  const peer = { value: '192.168.1.50' };
  const bus = new EventBus();
  const events: ServerEvent[] = [];
  bus.subscribe((e) => events.push(e));
  const services = createServices(db, bus, { devices: { now: () => clock.t } });
  const mcp = createMcpHandler(services);
  const staticDir = mkdtempSync(path.join(tmpdir(), 'awm-devices-'));
  writeFileSync(path.join(staticDir, 'index.html'), '<!doctype html><title>AWM SPA</title>');
  const devices: DeviceConfig = loadDeviceConfig({ AWM_DEVICE_PORTAL: 'awm.home', ...opts.env });
  const app = createApp({
    services,
    bus,
    mcp,
    port: 4000,
    staticDir,
    allowedHosts: ['awm.home'],
    auth: opts.auth ?? AUTH_OFF,
    limits: NO_LIMITS,
    proxy: loadProxyConfig({ AWM_TRUST_PROXY: opts.trustProxy, AWM_LOCAL_PEERS: opts.localPeers }),
    peerAddress: () => peer.value,
    devices,
  });
  cleanup.push(async () => {
    app.ws.hub.dispose();
    await mcp.close();
    sqlite.close();
    rmSync(staticDir, { recursive: true, force: true });
  });
  return { app, services, clock, peer, events, sqlite };
}

interface Init {
  method?: string;
  body?: unknown;
  headers?: Record<string, string>;
  cookies?: Record<string, string | undefined>;
}

const call = (app: AwmApp, url: string, init: Init = {}) => {
  const headers: Record<string, string> = { host: 'awm.home', ...init.headers };
  const cookies = Object.entries(init.cookies ?? {}).filter(([, v]) => v !== undefined);
  if (cookies.length > 0) headers.cookie = cookies.map(([k, v]) => `${k}=${v}`).join('; ');
  if (init.body !== undefined) headers['content-type'] = 'application/json';
  return Promise.resolve(
    app.request(url, {
      method: init.method ?? 'GET',
      headers,
      ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
    }),
  );
};

/** The value a `Set-Cookie` of the response gives `name` (undefined when not set; '' when cleared). */
function cookieOf(res: Response, name: string): string | undefined {
  for (const line of res.headers.getSetCookie()) {
    const [pair] = line.split(';');
    const eq = pair!.indexOf('=');
    if (pair!.slice(0, eq).trim() === name) return decodeURIComponent(pair!.slice(eq + 1));
  }
  return undefined;
}

const NAV = { 'x-forwarded-method': 'GET', accept: 'text/html,application/xhtml+xml', 'x-forwarded-uri': '/live?x=1' };

/** Request -> approve -> poll: returns the device id and its `awmd_` token. */
async function registerDevice(s: Stack, name = 'Phone'): Promise<{ id: string; token: string; secret: string }> {
  const req = await call(s.app, '/api/devices/request', { method: 'POST', body: { name } });
  expect(req.status).toBe(201);
  const state = (await req.json()) as DeviceRequestState;
  const secret = cookieOf(req, DEVICE_REQUEST_COOKIE)!;
  expect(secret).toBeTruthy();
  expect((await call(s.app, `/api/devices/${state.deviceId}/approve`, { method: 'POST' })).status).toBe(200);
  const poll = await call(s.app, '/api/devices/request', { cookies: { [DEVICE_REQUEST_COOKIE]: secret } });
  expect(await poll.json()).toMatchObject({ status: 'approved', connected: true, deviceId: state.deviceId });
  const token = cookieOf(poll, DEVICE_COOKIE)!;
  expect(token.startsWith('awmd_')).toBe(true);
  expect(cookieOf(poll, DEVICE_REQUEST_COOKIE)).toBe('');
  return { id: state.deviceId!, token, secret };
}

/** connect (with the device cookie) -> callback: returns the `awms_` session token for `host`. */
async function connectHost(s: Stack, token: string, host = 'kamery.home'): Promise<string> {
  const rd = `http://${host}/live?x=1`;
  const connect = await call(s.app, `/devices/connect?rd=${encodeURIComponent(rd)}`, {
    cookies: { [DEVICE_COOKIE]: token },
  });
  expect(connect.status).toBe(302);
  const loc = new URL(connect.headers.get('location')!);
  expect(loc.host).toBe(host);
  expect(loc.pathname).toBe('/__awm/callback');
  expect(loc.searchParams.get('rd')).toBe(rd);
  const cb = await call(s.app, `${loc.pathname}${loc.search}`, { headers: { 'x-awm-host': host } });
  expect(cb.status).toBe(302);
  expect(cb.headers.get('location')).toBe(rd);
  const session = cookieOf(cb, DEVICE_SESSION_COOKIE)!;
  expect(session.startsWith('awms_')).toBe(true);
  // The code is single-use.
  const again = await call(s.app, `${loc.pathname}${loc.search}`, { headers: { 'x-awm-host': host } });
  expect(again.status).toBe(400);
  return session;
}

const forwardAuth = (s: Stack, init: Init) => call(s.app, '/api/forward-auth', init);

describe('device flow (auth off)', () => {
  it('request, approve, token, connect, callback and forward-auth on a host', async () => {
    const s = makeStack();
    // No credential: a navigation bounces to the portal, anything else is 401.
    const nav = await forwardAuth(s, { headers: { 'x-awm-host': 'kamery.home', ...NAV } });
    expect(nav.status).toBe(302);
    expect(nav.headers.get('location')).toBe(
      `http://awm.home/devices/connect?rd=${encodeURIComponent('http://kamery.home/live?x=1')}`,
    );
    expect((await forwardAuth(s, { headers: { 'x-awm-host': 'kamery.home' } })).status).toBe(401);

    const { id, token, secret } = await registerDevice(s);
    // The token is issued once.
    const second = await call(s.app, '/api/devices/request', { cookies: { [DEVICE_REQUEST_COOKIE]: secret } });
    expect(await second.json()).toEqual({ status: 'none' });

    const session = await connectHost(s, token);
    const ok = await forwardAuth(s, {
      headers: { 'x-awm-host': 'kamery.home', ...NAV },
      cookies: { [DEVICE_SESSION_COOKIE]: session },
    });
    expect(ok.status).toBe(200);
    expect(ok.headers.get('x-awm-device')).toBe('Phone');
    // The session is bound to its host.
    const other = await forwardAuth(s, {
      headers: { 'x-awm-host': 'nas.home' },
      cookies: { [DEVICE_SESSION_COOKIE]: session },
    });
    expect(other.status).toBe(401);
    // The device token works on every host.
    const bearer = await forwardAuth(s, { headers: { authorization: `Bearer ${token}`, 'x-awm-host': 'nas.home' } });
    expect(bearer.status).toBe(200);

    const list = (await (await call(s.app, '/api/devices')).json()) as DeviceList;
    expect(list.devices[0]).toMatchObject({ id, status: 'approved', sessions: [{ host: 'kamery.home' }] });
    expect(s.events.some((e) => e.type === 'device.changed' && e.deviceId === id)).toBe(true);
  });

  it('revoke blocks the token and every host session at once', async () => {
    const s = makeStack();
    const { id, token } = await registerDevice(s);
    const kamery = await connectHost(s, token, 'kamery.home');
    const nas = await connectHost(s, token, 'nas.home');
    expect((await call(s.app, `/api/devices/${id}/revoke`, { method: 'POST' })).status).toBe(200);
    for (const [host, session] of [
      ['kamery.home', kamery],
      ['nas.home', nas],
    ] as const) {
      const res = await forwardAuth(s, {
        headers: { 'x-awm-host': host },
        cookies: { [DEVICE_SESSION_COOKIE]: session },
      });
      expect(res.status).toBe(401);
    }
    expect((await forwardAuth(s, { headers: { authorization: `Bearer ${token}` } })).status).toBe(401);
    // connect clears the stale device cookie and serves the SPA.
    const connect = await call(s.app, '/devices/connect', { cookies: { [DEVICE_COOKIE]: token } });
    expect(connect.status).toBe(200);
    expect(await connect.text()).toContain('AWM SPA');
    expect(cookieOf(connect, DEVICE_COOKIE)).toBe('');
  });

  it('renews an old session by a bounce on navigation only', async () => {
    const s = makeStack();
    const { token } = await registerDevice(s);
    const session = await connectHost(s, token);
    s.clock.t += DEVICE_SESSION_RENEW_MS + 1000;
    const cookies = { [DEVICE_SESSION_COOKIE]: session };
    const xhr = await forwardAuth(s, { headers: { 'x-awm-host': 'kamery.home' }, cookies });
    expect(xhr.status).toBe(200);
    const nav = await forwardAuth(s, { headers: { 'x-awm-host': 'kamery.home', ...NAV }, cookies });
    expect(nav.status).toBe(302);
    // The bounce issues a new session that is not due.
    const fresh = await connectHost(s, token);
    const after = await forwardAuth(s, {
      headers: { 'x-awm-host': 'kamery.home', ...NAV },
      cookies: { [DEVICE_SESSION_COOKIE]: fresh },
    });
    expect(after.status).toBe(200);
    expect((await forwardAuth(s, { headers: { 'x-awm-host': 'kamery.home' }, cookies })).status).toBe(401);
  });

  it('refuses an rd outside the device domains (no open redirect)', async () => {
    const s = makeStack();
    for (const rd of [
      'http://evil.com/',
      '/relative',
      'javascript:alert(1)',
      'http://user@kamery.home/',
      'http://awm.home/',
    ]) {
      const res = await call(s.app, `/devices/connect?rd=${encodeURIComponent(rd)}`);
      expect(res.status).toBe(400);
    }
    const spa = await call(s.app, '/devices/connect');
    expect(spa.status).toBe(200);
    expect((await call(s.app, '/__awm/other')).status).toBe(404);
  });

  it('rejects: the poll answers rejected and clears the request cookie', async () => {
    const s = makeStack();
    const req = await call(s.app, '/api/devices/request', { method: 'POST', body: { name: 'Tablet' } });
    const { deviceId } = (await req.json()) as DeviceRequestState;
    const secret = cookieOf(req, DEVICE_REQUEST_COOKIE);
    expect((await call(s.app, `/api/devices/${deviceId}/reject`, { method: 'POST' })).status).toBe(200);
    const poll = await call(s.app, '/api/devices/request', { cookies: { [DEVICE_REQUEST_COOKIE]: secret } });
    expect(await poll.json()).toMatchObject({ status: 'rejected' });
    expect(cookieOf(poll, DEVICE_REQUEST_COOKIE)).toBe('');
    expect((await call(s.app, `/api/devices/${deviceId}/approve`, { method: 'POST' })).status).toBe(409);
  });
});

/** The raw `Set-Cookie` line for `name`. */
const rawCookie = (res: Response, name: string) => res.headers.getSetCookie().find((l) => l.startsWith(`${name}=`));

/** connect -> the callback URL (path + query) on `host` and its code, without following it. */
async function connectTo(s: Stack, token: string, rd: string) {
  const res = await call(s.app, `/devices/connect?rd=${encodeURIComponent(rd)}`, {
    cookies: { [DEVICE_COOKIE]: token },
  });
  expect(res.status).toBe(302);
  const loc = new URL(res.headers.get('location')!);
  return { res, loc, url: `${loc.pathname}${loc.search}`, code: loc.searchParams.get('code')! };
}

const callback = (s: Stack, url: string, host: string) => call(s.app, url, { headers: { 'x-awm-host': host } });

describe('trusted IPs never grant access', () => {
  it('forward-auth: loopback, AWM_LOCAL_PEERS and spoofed client-ip headers still bounce a browser and 401 the rest', async () => {
    const s = makeStack({ localPeers: '172.17.0.1', trustProxy: '10.0.0.0/8' });
    const portal = `http://awm.home/devices/connect?rd=${encodeURIComponent('http://kamery.home/live?x=1')}`;
    const spoof = { 'x-forwarded-for': '127.0.0.1', 'x-awm-client-ip': '127.0.0.1', 'x-real-ip': '127.0.0.1' };
    for (const peer of ['127.0.0.1', '::1', '172.17.0.1', '10.1.2.3', '192.168.1.50']) {
      s.peer.value = peer;
      for (const extra of [{}, spoof]) {
        const nav = await forwardAuth(s, { headers: { 'x-awm-host': 'kamery.home', ...NAV, ...extra } });
        expect(nav.status).toBe(302);
        expect(nav.headers.get('location')).toBe(portal);
        const api = await forwardAuth(s, { headers: { 'x-awm-host': 'kamery.home', ...extra } });
        expect(api.status).toBe(401);
      }
    }
  });

  it('admin guard with AWM_DEVICE_ADMIN_IPS: CIDR range, other IP, forged header from a non-local peer, spoofed X-Forwarded-For', async () => {
    const s = makeStack({ env: { AWM_DEVICE_ADMIN_IPS: '10.20.0.0/16' } });
    const get = (headers: Record<string, string> = {}) => call(s.app, '/api/devices', { headers });
    s.peer.value = '10.20.3.4';
    expect((await get()).status).toBe(200);
    s.peer.value = '10.21.3.4';
    expect((await get()).status).toBe(403);
    expect((await get({ 'x-awm-client-ip': '10.20.3.4', 'x-forwarded-for': '10.20.3.4' })).status).toBe(403);
    expect(
      (await call(s.app, '/api/devices/x/approve', { method: 'POST', headers: { 'x-awm-client-ip': '10.20.3.4' } }))
        .status,
    ).toBe(403);
  });
});

describe('device lifecycle details', () => {
  it('new device end to end on two hosts: session per host, X-Awm-User, a second callback replaces the first', async () => {
    const s = makeStack();
    const user = runAsUser(null, () => s.services.users.create({ name: 'Anna', role: 'member' }));
    const req = await call(s.app, '/api/devices/request', { method: 'POST', body: { name: 'Phone' } });
    const state = (await req.json()) as DeviceRequestState;
    const secret = cookieOf(req, DEVICE_REQUEST_COOKIE)!;
    // pending: no token yet.
    const pending = await call(s.app, '/api/devices/request', { cookies: { [DEVICE_REQUEST_COOKIE]: secret } });
    expect(await pending.json()).toMatchObject({ status: 'pending' });
    expect(cookieOf(pending, DEVICE_COOKIE)).toBeUndefined();
    const approve = await call(s.app, `/api/devices/${state.deviceId}/approve`, {
      method: 'POST',
      body: { userId: user.user.id },
    });
    expect(approve.status).toBe(200);
    const poll = await call(s.app, '/api/devices/request', { cookies: { [DEVICE_REQUEST_COOKIE]: secret } });
    const token = cookieOf(poll, DEVICE_COOKIE)!;

    const a1 = await connectHost(s, token, 'kamery.home');
    const ok = await forwardAuth(s, {
      headers: { 'x-awm-host': 'kamery.home', ...NAV },
      cookies: { [DEVICE_SESSION_COOKIE]: a1 },
    });
    expect(ok.status).toBe(200);
    expect(ok.headers.get('x-awm-device')).toBe('Phone');
    expect(ok.headers.get('x-awm-user')).toBe('Anna');

    // Host B: bounce to connect, which redirects straight to B's callback (no form), then B works.
    const bounce = await forwardAuth(s, { headers: { 'x-awm-host': 'nas.home', ...NAV, 'x-forwarded-uri': '/files' } });
    expect(bounce.status).toBe(302);
    const connectLoc = new URL(bounce.headers.get('location')!);
    expect(connectLoc.pathname).toBe('/devices/connect');
    const viaConnect = await call(s.app, `${connectLoc.pathname}${connectLoc.search}`, {
      cookies: { [DEVICE_COOKIE]: token },
    });
    expect(viaConnect.status).toBe(302);
    const cbLoc = new URL(viaConnect.headers.get('location')!);
    expect(cbLoc.host).toBe('nas.home');
    expect(cbLoc.pathname).toBe('/__awm/callback');
    const cbB = await callback(s, `${cbLoc.pathname}${cbLoc.search}`, 'nas.home');
    expect(cbB.headers.get('location')).toBe('http://nas.home/files');
    const b = cookieOf(cbB, DEVICE_SESSION_COOKIE)!;
    expect(
      (await forwardAuth(s, { headers: { 'x-awm-host': 'nas.home' }, cookies: { [DEVICE_SESSION_COOKIE]: b } })).status,
    ).toBe(200);

    // One live session per (device, host): a second callback on A replaces the first.
    const a2 = await connectHost(s, token, 'kamery.home');
    const headersA = { 'x-awm-host': 'kamery.home' };
    expect((await forwardAuth(s, { headers: headersA, cookies: { [DEVICE_SESSION_COOKIE]: a1 } })).status).toBe(401);
    expect((await forwardAuth(s, { headers: headersA, cookies: { [DEVICE_SESSION_COOKIE]: a2 } })).status).toBe(200);
    const list = (await (await call(s.app, '/api/devices')).json()) as DeviceList;
    const live = list.devices[0]!.sessions.filter((x) => x.revokedAt === null);
    expect(live.map((x) => x.host).sort()).toEqual(['kamery.home', 'nas.home']);
  });

  it('never asked again: an old session is bounced transparently and awm_device is re-set with Max-Age', async () => {
    const s = makeStack();
    const { token } = await registerDevice(s);
    const old = await connectHost(s, token);
    s.clock.t += DEVICE_SESSION_RENEW_MS + 1000;
    const nav = await forwardAuth(s, {
      headers: { 'x-awm-host': 'kamery.home', ...NAV },
      cookies: { [DEVICE_SESSION_COOKIE]: old },
    });
    expect(nav.status).toBe(302);
    const connectLoc = new URL(nav.headers.get('location')!);
    const connect = await call(s.app, `${connectLoc.pathname}${connectLoc.search}`, {
      cookies: { [DEVICE_COOKIE]: token },
    });
    // Straight back with a code, no form; the device cookie is renewed.
    expect(connect.status).toBe(302);
    expect(new URL(connect.headers.get('location')!).pathname).toBe('/__awm/callback');
    const line = rawCookie(connect, DEVICE_COOKIE)!;
    expect(decodeURIComponent(line.split(';')[0]!.split('=')[1]!)).toBe(token);
    expect(line).toMatch(/Max-Age=\d+/i);
    const cb = await callback(
      s,
      `${new URL(connect.headers.get('location')!).pathname}${new URL(connect.headers.get('location')!).search}`,
      'kamery.home',
    );
    const fresh = cookieOf(cb, DEVICE_SESSION_COOKIE)!;
    expect(rawCookie(cb, DEVICE_SESSION_COOKIE)).toMatch(/Max-Age=\d+/i);
    const after = await forwardAuth(s, {
      headers: { 'x-awm-host': 'kamery.home', ...NAV },
      cookies: { [DEVICE_SESSION_COOKIE]: fresh },
    });
    expect(after.status).toBe(200);
  });

  it('revoking one session blocks only that host; the device token and other hosts keep working', async () => {
    const s = makeStack();
    const { id, token } = await registerDevice(s);
    const kamery = await connectHost(s, token, 'kamery.home');
    const nas = await connectHost(s, token, 'nas.home');
    const list = (await (await call(s.app, '/api/devices')).json()) as DeviceList;
    const sessionId = list.devices[0]!.sessions.find((x) => x.host === 'kamery.home')!.id;
    const del = await call(s.app, `/api/devices/${id}/sessions/${sessionId}`, { method: 'DELETE' });
    expect(del.status).toBe(200);
    const status = async (host: string, session: string) =>
      (await forwardAuth(s, { headers: { 'x-awm-host': host }, cookies: { [DEVICE_SESSION_COOKIE]: session } })).status;
    expect(await status('kamery.home', kamery)).toBe(401);
    expect(await status('nas.home', nas)).toBe(200);
    expect((await forwardAuth(s, { headers: { authorization: `Bearer ${token}` } })).status).toBe(200);
    // The device can connect that host again.
    const again = await connectHost(s, token, 'kamery.home');
    expect(await status('kamery.home', again)).toBe(200);
  });

  it('stores hashes only: no raw token, session, request secret or code in the tables', async () => {
    const s = makeStack();
    const { token, secret } = await registerDevice(s);
    const rd = 'http://kamery.home/live?x=1';
    const { url, code } = await connectTo(s, token, rd);
    const cb = await callback(s, url, 'kamery.home');
    const session = cookieOf(cb, DEVICE_SESSION_COOKIE)!;
    const dump = JSON.stringify(
      ['devices', 'device_sessions', 'device_codes'].map((t) => s.sqlite.prepare(`SELECT * FROM ${t}`).all()),
    );
    expect(dump).toContain('kamery.home');
    for (const raw of [token, session, secret, code]) {
      expect(raw.length).toBeGreaterThan(20);
      expect(dump).not.toContain(raw);
      expect(dump).not.toContain(raw.replace(/^awm[ds]_/, ''));
    }
  });

  it('codes are one-time, expire after the TTL, and bound to host and rd', async () => {
    const s = makeStack();
    const { token } = await registerDevice(s);
    const rd = 'http://kamery.home/live?x=1';

    // Expiry.
    const expired = await connectTo(s, token, rd);
    s.clock.t += DEVICE_CODE_TTL_MS + 1;
    expect((await callback(s, expired.url, 'kamery.home')).status).toBe(400);

    // Bound to the host (the code minted for kamery.home presented on nas.home with a nas rd).
    const forHost = await connectTo(s, token, rd);
    const nasUrl = `/__awm/callback?code=${encodeURIComponent(forHost.code)}&rd=${encodeURIComponent('http://nas.home/live?x=1')}`;
    expect((await callback(s, nasUrl, 'nas.home')).status).toBe(400);
    // And the host header must match the rd host.
    expect((await callback(s, forHost.url, 'nas.home')).status).toBe(400);

    // Bound to the exact rd.
    const forRd = await connectTo(s, token, rd);
    const otherPath = `/__awm/callback?code=${encodeURIComponent(forRd.code)}&rd=${encodeURIComponent('http://kamery.home/other')}`;
    expect((await callback(s, otherPath, 'kamery.home')).status).toBe(400);

    // The untouched code still works once (failed attempts did not burn it), then never again.
    expect((await callback(s, forRd.url, 'kamery.home')).status).toBe(302);
    expect((await callback(s, forRd.url, 'kamery.home')).status).toBe(400);
    expect((await callback(s, '/__awm/callback', 'kamery.home')).status).toBe(400);
  });

  it('bearer: only awmd_ device tokens count; anything else is ignored', async () => {
    const s = makeStack();
    const { token } = await registerDevice(s);
    const session = await connectHost(s, token);
    const withBearer = (value: string) =>
      forwardAuth(s, { headers: { authorization: value, 'x-awm-host': 'nas.home' } });
    expect((await withBearer(`Bearer ${token}`)).status).toBe(200);
    expect((await withBearer(`Bearer ${token.slice(5)}`)).status).toBe(401);
    expect((await withBearer(`Bearer awmd_${'x'.repeat(43)}`)).status).toBe(401);
    expect((await withBearer(`Bearer ${session}`)).status).toBe(401);
    expect((await withBearer('Bearer something-else')).status).toBe(401);
    expect((await withBearer(`Basic ${token}`)).status).toBe(401);
    // A garbage bearer does not mask a valid session cookie.
    const both = await forwardAuth(s, {
      headers: { authorization: 'Bearer something-else', 'x-awm-host': 'kamery.home' },
      cookies: { [DEVICE_SESSION_COOKIE]: session },
    });
    expect(both.status).toBe(200);
  });
});

describe('canManageDevices', () => {
  it('auth on: only an admin user, not an anonymous local peer', async () => {
    const auth: AuthConfig = { token: 'server-token-abcdefghijklmnop', source: 'flag', requireLoopback: false };
    const s = makeStack({ auth });
    s.peer.value = '127.0.0.1';
    expect((await call(s.app, '/api/devices')).status).toBe(403);
    const admin = runAsUser(null, () => s.services.users.create({ name: 'boss', role: 'admin' }));
    const member = runAsUser(null, () => s.services.users.create({ name: 'joe', role: 'member' }));
    s.peer.value = '192.168.1.50';
    const as = (t: string) => call(s.app, '/api/devices', { headers: { authorization: `Bearer ${t}` } });
    expect((await as(admin.token)).status).toBe(200);
    expect((await as(member.token)).status).toBe(403);
    // The public request API needs no credential.
    expect((await call(s.app, '/api/devices/request', { method: 'POST', body: { name: 'P' } })).status).toBe(201);
  });

  it('auth off with AWM_DEVICE_ADMIN_IPS: only listed IPs and loopback; a forged X-Awm-Client-Ip is ignored', async () => {
    const s = makeStack({ env: { AWM_DEVICE_ADMIN_IPS: '192.168.1.22' }, localPeers: '172.17.0.1' });
    s.peer.value = '192.168.1.50';
    expect((await call(s.app, '/api/devices')).status).toBe(403);
    const forged = await call(s.app, '/api/devices', { headers: { 'x-awm-client-ip': '192.168.1.22' } });
    expect(forged.status).toBe(403);
    s.peer.value = '192.168.1.22';
    expect((await call(s.app, '/api/devices')).status).toBe(200);
    s.peer.value = '127.0.0.1';
    expect((await call(s.app, '/api/devices')).status).toBe(200);
    // Through the proxy on the host (a local peer): X-Awm-Client-Ip names the real client.
    s.peer.value = '172.17.0.1';
    expect((await call(s.app, '/api/devices', { headers: { 'x-awm-client-ip': '192.168.1.50' } })).status).toBe(403);
    expect((await call(s.app, '/api/devices', { headers: { 'x-awm-client-ip': '192.168.1.22' } })).status).toBe(200);
    expect((await call(s.app, '/api/devices')).status).toBe(403);
  });

  it('forward-auth never allows by IP', async () => {
    const s = makeStack({ localPeers: '172.17.0.1' });
    s.peer.value = '127.0.0.1';
    expect((await forwardAuth(s, { headers: { 'x-awm-host': 'kamery.home' } })).status).toBe(401);
    s.peer.value = '172.17.0.1';
    expect((await forwardAuth(s, { headers: { 'x-awm-host': 'kamery.home' } })).status).toBe(401);
  });
});
