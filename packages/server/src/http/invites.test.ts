import {
  AUTH_COOKIE,
  type AuthMe,
  INVITE_TTL_MS,
  type Invite,
  type InvitePreview,
  type InviteResult,
  type User,
  type UserTokenResult,
} from '@awm/shared';
import { afterEach, describe, expect, it } from 'vitest';
import { type AwmApp, createApp } from '../app.js';
import type { AuthConfig } from '../auth/config.js';
import { openDb } from '../db/index.js';
import { EventBus } from '../events.js';
import { createMcpHandler } from '../mcp/index.js';
import { createServices, runAsUser, type Services } from '../services/index.js';
import { DEFAULT_LIMITS, INVITE_RATE_LIMIT, INVITE_RATE_WINDOW_MS, type LimitsConfig, NO_LIMITS } from './limits.js';

const TOKEN = 'server-token-abcdefghijklmnop';
const auth: AuthConfig = { token: TOKEN, source: 'flag', requireLoopback: false };

let cleanup: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const fn of cleanup.reverse()) await fn();
  cleanup = [];
});

interface Stack {
  app: AwmApp;
  services: Services;
  clock: { t: number };
  ip: { value: string };
}

/** A token-protected app seen from a remote peer; one clock drives invite expiry and the rate limiter. */
function makeStack(limits: LimitsConfig = NO_LIMITS): Stack {
  const { sqlite, db } = openDb(':memory:');
  const clock = { t: Date.parse('2026-10-13T10:00:00.000Z') };
  const ip = { value: '10.0.0.7' };
  const services = createServices(db, new EventBus(), { invites: { now: () => clock.t } });
  const mcp = createMcpHandler(services);
  const app = createApp({
    services,
    bus: new EventBus(),
    mcp,
    port: 4000,
    staticDir: '/nonexistent-awm-static-dir',
    auth,
    isLoopbackPeer: () => false,
    limits,
    now: () => clock.t,
    clientIp: () => ip.value,
  });
  cleanup.push(async () => {
    app.ws.hub.dispose();
    await mcp.close();
    sqlite.close();
  });
  return { app, services, clock, ip };
}

interface Init {
  method?: string;
  body?: unknown;
  token?: string;
  cookie?: string;
}

const call = (app: AwmApp, path: string, init: Init = {}) => {
  const headers: Record<string, string> = { host: 'localhost:4000' };
  if (init.token) headers.authorization = `Bearer ${init.token}`;
  if (init.cookie) headers.cookie = `${AUTH_COOKIE}=${init.cookie}`;
  if (init.body !== undefined) headers['content-type'] = 'application/json';
  return Promise.resolve(
    app.request(path, {
      method: init.method ?? 'GET',
      headers,
      ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
    }),
  );
};

const json = async <T>(res: Response | Promise<Response>): Promise<T> => (await res).json() as Promise<T>;

/** A restricted project owned by Olga, an open one, an admin, a plain member and a viewer (with their tokens). */
function seed(services: Services) {
  const mk = (name: string, role: User['role'] = 'member') => services.users.create({ name, role });
  const owner = mk('Olga');
  const admin = mk('Ada', 'admin');
  const member = mk('Marek');
  const viewer = mk('Wiktor', 'viewer');
  const secret = runAsUser({ id: owner.user.id, name: 'Olga', role: 'member' }, () =>
    services.projects.create({ name: 'secret' }),
  );
  services.access.setVisibility(secret.id, 'restricted');
  const open = services.projects.create({ name: 'public' });
  return { owner, admin, member, viewer, secret, open };
}

const create = (app: AwmApp, token: string, body: unknown) =>
  call(app, '/api/invites', { method: 'POST', token, body });
const accept = (app: AwmApp, token: string, name: unknown, init: Init = {}) =>
  call(app, `/api/invites/${token}/accept`, { ...init, method: 'POST', body: { name } });

describe('public invite routes', () => {
  it('preview and accept work without credentials; accept sets the cookie that signs the new user in', async () => {
    const { app, services } = makeStack();
    const s = seed(services);
    const res = await create(app, s.owner.token, {
      role: 'viewer',
      projectIds: [s.secret.id],
      email: 'nowy@example.com',
    });
    expect(res.status).toBe(201);
    const created = (await res.json()) as InviteResult;
    expect(created).toMatchObject({
      emailed: false,
      linkPath: `/invite/${created.token}`,
      invite: { status: 'pending', role: 'viewer' },
    });

    const preview = await call(app, `/api/invites/${created.token}`);
    expect(preview.status).toBe(200);
    expect(preview.headers.get('referrer-policy')).toBe('no-referrer');
    expect(await preview.json()).toEqual({
      status: 'pending',
      role: 'viewer',
      invitedBy: 'Olga',
      expiresAt: created.invite.expiresAt,
      projects: [{ name: 'secret' }],
      email: 'nowy@example.com',
    } satisfies InvitePreview);

    const ok = await accept(app, created.token, 'Nowy');
    expect(ok.status).toBe(201);
    expect(ok.headers.get('referrer-policy')).toBe('no-referrer');
    const issued = (await ok.json()) as UserTokenResult;
    expect(issued.user).toMatchObject({ name: 'Nowy', role: 'viewer' });
    expect(issued.loginPath).toBe(`/#token=${issued.token}`);
    const cookie = ok.headers.get('set-cookie')!;
    expect(cookie).toContain(`${AUTH_COOKIE}=${issued.token}`);
    expect(cookie).toMatch(/HttpOnly/);
    expect(cookie).toMatch(/SameSite=Strict/);
    expect(cookie).toMatch(/Path=\/api/);

    const me = await json<AuthMe>(call(app, '/api/auth/me', { cookie: issued.token }));
    expect(me.user).toMatchObject({ id: issued.user.id, name: 'Nowy' });
    expect(me.canInvite).toBe(false);
    // The new user joined the restricted project.
    expect((await call(app, `/api/projects/${s.secret.id}`, { cookie: issued.token })).status).toBe(200);

    // Single use.
    const again = await accept(app, created.token, 'Drugi');
    expect(again.status).toBe(409);
    expect(await again.json()).toEqual({ error: 'This invite was already used' });
    expect(await json<InvitePreview>(call(app, `/api/invites/${created.token}`))).toMatchObject({ status: 'accepted' });
  });

  it('unknown token: 404 on preview and accept, without echoing the token', async () => {
    const { app } = makeStack();
    for (const res of [await call(app, '/api/invites/no-such-token'), await accept(app, 'no-such-token', 'Kto')]) {
      expect(res.status).toBe(404);
      expect(JSON.stringify(await res.json())).not.toContain('no-such-token');
    }
  });

  it('public routes run anonymously even with another user credential (no viewer 403, no attribution)', async () => {
    const { app, services } = makeStack();
    const s = seed(services);
    const { token } = await json<InviteResult>(create(app, s.admin.token, {}));
    // A stale cookie of a viewer: the viewer rule would 403 a POST, the public route ignores it.
    const res = await accept(app, token, 'Gosc', { cookie: s.viewer.token });
    expect(res.status).toBe(201);
    expect(((await res.json()) as UserTokenResult).user.role).toBe('member');
    // An unknown credential is no 401 either.
    expect((await call(app, `/api/invites/${token}`, { token: 'wrong-token-xxxxxxxxxxxxxxx' })).status).toBe(200);
  });

  it('name taken -> 409 and the invite stays usable; invalid name -> 400', async () => {
    const { app, services } = makeStack();
    const s = seed(services);
    const { token } = await json<InviteResult>(create(app, s.admin.token, {}));
    const taken = await accept(app, token, 'marek');
    expect(taken.status).toBe(409);
    expect((await accept(app, token, '  ')).status).toBe(400);
    expect((await call(app, `/api/invites/${token}/accept`, { method: 'POST', body: {} })).status).toBe(400);
    expect(await json<InvitePreview>(call(app, `/api/invites/${token}`))).toMatchObject({ status: 'pending' });
    expect((await accept(app, token, 'Marta')).status).toBe(201);
  });

  it('expired invite: preview says expired, accept 409; resend gives a fresh link', async () => {
    const { app, services, clock } = makeStack();
    const s = seed(services);
    const created = await json<InviteResult>(create(app, s.admin.token, { role: 'member' }));
    clock.t += INVITE_TTL_MS + 1;
    expect(await json<InvitePreview>(call(app, `/api/invites/${created.token}`))).toMatchObject({ status: 'expired' });
    const res = await accept(app, created.token, 'Spoznialski');
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: 'This invite has expired' });

    const resent = await call(app, `/api/invites/${created.invite.id}/resend`, {
      method: 'POST',
      token: s.admin.token,
    });
    expect(resent.status).toBe(200);
    const fresh = (await resent.json()) as InviteResult;
    expect(fresh).toMatchObject({ emailed: false, invite: { id: created.invite.id, status: 'pending' } });
    expect(fresh.token).not.toBe(created.token);
    // The old link is gone, the new one works.
    expect((await call(app, `/api/invites/${created.token}`)).status).toBe(404);
    expect((await accept(app, fresh.token, 'Spoznialski')).status).toBe(201);
  });
});

describe('managing invites', () => {
  it('list and create need a credential (401) and an inviter (403 for a plain member, viewer rule for a viewer)', async () => {
    const { app, services } = makeStack();
    const s = seed(services);
    expect((await call(app, '/api/invites')).status).toBe(401);
    expect((await call(app, '/api/invites', { method: 'POST', body: {} })).status).toBe(401);
    expect((await call(app, '/api/invites/x', { method: 'DELETE' })).status).toBe(401);
    expect((await call(app, '/api/invites/x/resend', { method: 'POST' })).status).toBe(401);

    expect((await call(app, '/api/invites', { token: s.member.token })).status).toBe(403);
    expect((await create(app, s.member.token, { projectIds: [s.open.id] })).status).toBe(403);
    const viewer = await create(app, s.viewer.token, {});
    expect(viewer.status).toBe(403);
    expect(await viewer.json()).toEqual({ error: 'Forbidden: viewers have read-only access' });

    expect((await json<AuthMe>(call(app, '/api/auth/me', { token: s.member.token }))).canInvite).toBe(false);
    expect((await json<AuthMe>(call(app, '/api/auth/me', { token: s.owner.token }))).canInvite).toBe(true);
    expect((await json<AuthMe>(call(app, '/api/auth/me', { token: s.admin.token }))).canInvite).toBe(true);
    expect((await json<AuthMe>(call(app, '/api/auth/me', { token: TOKEN }))).canInvite).toBe(true);
  });

  it('a project owner invites members / viewers into projects they own only; lists only their own', async () => {
    const { app, services } = makeStack();
    const s = seed(services);
    expect((await create(app, s.owner.token, { projectIds: [s.secret.id] })).status).toBe(201);
    expect((await create(app, s.owner.token, { role: 'admin', projectIds: [s.secret.id] })).status).toBe(403);
    expect((await create(app, s.owner.token, { projectIds: [s.open.id] })).status).toBe(403);
    expect((await create(app, s.owner.token, {})).status).toBe(403);
    expect((await create(app, s.owner.token, { projectIds: ['nope'] })).status).toBe(404);
    expect((await create(app, s.admin.token, { role: 'superuser' })).status).toBe(400);

    const adminInvite = await json<InviteResult>(create(app, s.admin.token, { role: 'admin' }));
    expect(adminInvite.invite.role).toBe('admin');

    const ownList = await json<Invite[]>(call(app, '/api/invites', { token: s.owner.token }));
    expect(ownList).toHaveLength(1);
    expect(ownList[0]).toMatchObject({ createdBy: { name: 'Olga' }, projects: [{ id: s.secret.id, name: 'secret' }] });
    const all = await json<Invite[]>(call(app, '/api/invites', { token: s.admin.token }));
    // Newest first (same clock: the later insert first).
    expect(all.map((i) => i.id)).toEqual([adminInvite.invite.id, ownList[0]!.id]);
    // Someone else's invite is hidden from an owner.
    expect(
      (await call(app, `/api/invites/${adminInvite.invite.id}`, { method: 'DELETE', token: s.owner.token })).status,
    ).toBe(404);
    expect(
      (await call(app, `/api/invites/${adminInvite.invite.id}/resend`, { method: 'POST', token: s.owner.token }))
        .status,
    ).toBe(404);
  });

  it('revoke: pending only; the link then answers revoked / 409', async () => {
    const { app, services } = makeStack();
    const s = seed(services);
    const created = await json<InviteResult>(create(app, s.owner.token, { projectIds: [s.secret.id] }));
    const del = await call(app, `/api/invites/${created.invite.id}`, { method: 'DELETE', token: s.owner.token });
    expect(del.status).toBe(200);
    expect(await del.json()).toMatchObject({ id: created.invite.id, status: 'revoked' });
    const again = await call(app, `/api/invites/${created.invite.id}`, { method: 'DELETE', token: s.owner.token });
    expect(again.status).toBe(409);
    expect(await json<InvitePreview>(call(app, `/api/invites/${created.token}`))).toMatchObject({ status: 'revoked' });
    const res = await accept(app, created.token, 'Nikt');
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: 'This invite was revoked' });
    expect(
      (await call(app, `/api/invites/${created.invite.id}/resend`, { method: 'POST', token: s.owner.token })).status,
    ).toBe(409);
    expect((await call(app, '/api/invites/unknown-id', { method: 'DELETE', token: s.admin.token })).status).toBe(404);
  });

  it('resend of an accepted invite -> 409', async () => {
    const { app, services } = makeStack();
    const s = seed(services);
    const created = await json<InviteResult>(create(app, TOKEN, {}));
    expect(created.invite.createdBy).toBeNull();
    expect((await accept(app, created.token, 'Ktos')).status).toBe(201);
    expect(
      (await call(app, `/api/invites/${created.invite.id}/resend`, { method: 'POST', token: s.admin.token })).status,
    ).toBe(409);
  });
});

describe('invite rate limit', () => {
  const limits: LimitsConfig = { ...DEFAULT_LIMITS, rateLimit: 600, rateLimitLoopback: false };

  it('20 public requests per IP per 10 minutes, then 429 + Retry-After; guarded invite routes are not counted', async () => {
    const { app, services, clock, ip } = makeStack(limits);
    const s = seed(services);
    const { token } = await json<InviteResult>(create(app, s.admin.token, {}));
    for (let i = 0; i < INVITE_RATE_LIMIT; i++) {
      const res = await call(app, `/api/invites/${i % 2 ? token : 'guess-' + i}`);
      expect(res.status, `request ${i + 1}`).not.toBe(429);
      expect(res.headers.get('ratelimit-limit')).toBe(String(INVITE_RATE_LIMIT));
    }
    const limited = await accept(app, token, 'Za-duzo');
    expect(limited.status).toBe(429);
    expect(limited.headers.get('retry-after')).toBe(String(INVITE_RATE_WINDOW_MS / 1000));
    expect(await limited.json()).toEqual({
      error: 'Too many requests',
      details: { retryAfterSec: INVITE_RATE_WINDOW_MS / 1000 },
    });
    expect((await call(app, `/api/invites/${token}`)).status).toBe(429);

    // List / create share only the global /api budget.
    expect((await call(app, '/api/invites', { token: s.admin.token })).status).toBe(200);
    expect((await create(app, s.admin.token, {})).status).toBe(201);
    // Another IP has its own budget; the window ends after 10 minutes.
    ip.value = '10.0.0.8';
    expect((await call(app, `/api/invites/${token}`)).status).toBe(200);
    ip.value = '10.0.0.7';
    clock.t += INVITE_RATE_WINDOW_MS;
    expect((await accept(app, token, 'Cierpliwy')).status).toBe(201);
  });

  it('loopback peers are exempt unless rateLimitLoopback; off when rate limiting is off', async () => {
    const loop = makeStack(limits);
    loop.ip.value = '127.0.0.1';
    for (let i = 0; i <= INVITE_RATE_LIMIT; i++) expect((await call(loop.app, '/api/invites/x')).status).toBe(404);

    const strict = makeStack({ ...limits, rateLimitLoopback: true });
    strict.ip.value = '127.0.0.1';
    for (let i = 0; i < INVITE_RATE_LIMIT; i++) await call(strict.app, '/api/invites/x');
    expect((await call(strict.app, '/api/invites/x')).status).toBe(429);

    const off = makeStack(NO_LIMITS);
    for (let i = 0; i <= INVITE_RATE_LIMIT; i++) expect((await call(off.app, '/api/invites/x')).status).toBe(404);
  });
});
