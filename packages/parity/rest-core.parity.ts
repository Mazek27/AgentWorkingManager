import {
  AuthMeSchema,
  DeviceRequestStateSchema,
  DeviceSchema,
  HealthDetailsSchema,
  InviteResultSchema,
  InviteSchema,
  MetaSchema,
  ServerConfigSchema,
  TipsReportListSchema,
  UserSchema,
  UserTokenResultSchema,
} from '@awm/shared';
import { z } from 'zod';
import { bearer, mkProject, mkUser, quiet, st } from './rest-a-util.js';
import { parity, useTarget } from './scenario.js';

const target = useTarget();

/** Attributes of a Set-Cookie header without its value or date (the value is a secret, the date a clock). */
const cookieAttrs = (h: Headers) =>
  h
    .getSetCookie()
    .map((c) => c.split(';').map((p, i) => (i === 0 ? p.split('=')[0] : p.trim().replace(/^Expires=.*/i, 'Expires'))));

parity(target, ['GET /metrics'], 'metrics endpoint answers prometheus text', async (s) => {
  await s.target.rest('GET', '/api/health');
  const r = await s.target.rest('GET', '/metrics');
  const text = String(r.body);
  s.record('metrics', {
    status: r.status,
    contentType: r.headers.get('content-type')?.split(';')[0],
    hasRequestHistogram: text.includes('awm_http_request_duration_seconds'),
    hasTypeLines: text.includes('# TYPE '),
  });
  const anon = await fetch(`${s.target.baseURL}/metrics`);
  s.record('metrics without a token', { status: anon.status });
});

parity(target, ['POST /api/auth', 'DELETE /api/auth', 'GET /api/auth/me'], 'auth login logout and me', async (s) => {
  st(await s.rest('GET', '/api/auth/me', undefined, { schema: AuthMeSchema }), 200);
  st(await s.rest('POST', '/api/auth', {}), 400);
  st(await s.rest('POST', '/api/auth', { token: 'not-a-token' }), 401);
  const ok = st(await s.target.rest('POST', '/api/auth', { token: s.target.token }), 204);
  s.record('POST /api/auth with the server token', { status: ok.status, cookies: cookieAttrs(ok.headers) });
  const out = st(await s.rest('DELETE', '/api/auth'), 204);
  s.record('DELETE /api/auth cookies', cookieAttrs(out.headers));
  const viewer = await mkUser(s, 'Auth Viewer', 'viewer');
  const me = st(await s.rest('GET', '/api/auth/me', undefined, { headers: bearer(viewer.token) }), 200);
  AuthMeSchema.parse(me.body);
  const login = await s.target.rest('POST', '/api/auth', { token: viewer.token });
  s.record('POST /api/auth with a user token', { status: login.status });
  const anon = await fetch(`${s.target.baseURL}/api/auth/me`);
  s.record('GET /api/auth/me without a token', { status: anon.status, body: await anon.json() });
});

parity(
  target,
  [
    'GET /api/users',
    'POST /api/users',
    'PATCH /api/users/:id',
    'POST /api/users/:id/token',
    'GET /api/users/memberships',
  ],
  'users lifecycle and permissions',
  async (s) => {
    const list = st(await s.rest('GET', '/api/users', undefined, { schema: z.array(UserSchema) }), 200);
    const bootstrap = (list.body as { id: string; isBootstrap: boolean }[]).find((u) => u.isBootstrap);
    if (!bootstrap) throw new Error('no bootstrap user');
    const ann = st(
      await s.rest(
        'POST',
        '/api/users',
        { name: 'Ann', role: 'member', email: 'Ann@Example.com' },
        { schema: UserTokenResultSchema },
      ),
      201,
    );
    const annId = (ann.body as { user: { id: string } }).user.id;
    const annToken = (ann.body as { token: string }).token;
    const viewer = await mkUser(s, 'Vic', 'viewer');
    const defaulted = st(await s.rest('POST', '/api/users', { name: 'Default Role' }), 201);
    st(await s.rest('POST', '/api/users', { name: '' }), 400);
    st(await s.rest('POST', '/api/users', { name: 'Bad Role', role: 'god' }), 400);
    st(await s.rest('POST', '/api/users', { name: 'Bad Mail', email: 'nope' }), 400);

    // Non-admins cannot manage users.
    st(await s.rest('POST', '/api/users', { name: 'Nope' }, { headers: bearer(annToken) }), 403);
    st(await s.rest('PATCH', `/api/users/${annId}`, { name: 'Ann2' }, { headers: bearer(annToken) }), 403);
    st(await s.rest('POST', `/api/users/${annId}/token`, undefined, { headers: bearer(viewer.token) }), 403);

    st(await s.rest('PATCH', `/api/users/${annId}`, { name: 'Annie', email: null }, { schema: UserSchema }), 200);
    st(await s.rest('PATCH', `/api/users/${annId}`, { role: 'admin' }, { schema: UserSchema }), 200);
    st(await s.rest('PATCH', `/api/users/${annId}`, {}), 400);
    st(await s.rest('PATCH', '/api/users/nosuchuser0', { name: 'x' }), 404);
    // Deactivated: the token stops working; reactivated: it works again.
    st(await s.rest('PATCH', `/api/users/${annId}`, { active: false }, { schema: UserSchema }), 200);
    st(await s.rest('GET', '/api/auth/me', undefined, { headers: bearer(annToken) }), 401);
    st(await s.rest('PATCH', `/api/users/${annId}`, { active: true }), 200);
    st(await s.rest('GET', '/api/auth/me', undefined, { headers: bearer(annToken) }), 200);

    // A new login token invalidates the old one.
    const fresh = st(
      await s.rest('POST', `/api/users/${annId}/token`, undefined, { schema: UserTokenResultSchema }),
      200,
    );
    st(await s.rest('GET', '/api/auth/me', undefined, { headers: bearer(annToken) }), 401);
    st(
      await s.rest('GET', '/api/auth/me', undefined, { headers: bearer((fresh.body as { token: string }).token) }),
      200,
    );
    st(await s.rest('POST', '/api/users/nosuchuser0/token'), 404);
    const defaultedId = (defaulted.body as { user: { id: string } }).user.id;
    st(await s.rest('PATCH', `/api/users/${defaultedId}`, { name: 'Renamed Default' }), 200);

    const project = await mkProject(s, 'Users Project');
    st(await s.rest('PATCH', `/api/projects/${project}/access`, { visibility: 'restricted' }), 200);
    st(await s.rest('PUT', `/api/projects/${project}/members/${annId}`, { role: 'member' }), 200);
    st(await s.rest('GET', '/api/users/memberships', undefined, { schema: z.array(z.unknown()) }), 200);
    st(await s.rest('GET', '/api/users/memberships', undefined, { headers: bearer(viewer.token) }), 200);
    st(await s.rest('GET', '/api/users'), 200);
    s.db(['users']);
  },
  { volatile: ['loginPath'] },
);

parity(
  target,
  [
    'GET /api/invites',
    'POST /api/invites',
    'DELETE /api/invites/:id',
    'POST /api/invites/:id/resend',
    'GET /api/invites/:token',
    'POST /api/invites/:token/accept',
  ],
  'invites create preview accept revoke',
  async (s) => {
    const project = await mkProject(s, 'Invite Project');
    st(await s.rest('POST', '/api/invites', { role: 'god' }), 400);
    st(await s.rest('POST', '/api/invites', { role: 'member', projectIds: ['nosuchproject'] }), 404);
    const created = st(
      await s.rest('POST', '/api/invites', { role: 'member', projectIds: [project] }, { schema: InviteResultSchema }),
      201,
    );
    const first = created.body as { invite: { id: string }; token: string };
    const second = st(await s.rest('POST', '/api/invites', { role: 'viewer', email: 'invitee@example.com' }), 201);
    const secondBody = second.body as { invite: { id: string }; token: string };
    st(await s.rest('GET', '/api/invites', undefined, { schema: z.array(InviteSchema) }), 200);

    const member = await mkUser(s, 'Invite Member', 'member');
    st(await s.rest('GET', '/api/invites', undefined, { headers: bearer(member.token) }), 403);
    st(await s.rest('POST', '/api/invites', { role: 'member' }, { headers: bearer(member.token) }), 403);

    // The token is a secret in the URL: those calls are recorded under a placeholder.
    await quiet(s, 'GET /api/invites/:token', 'GET', `/api/invites/${first.token}`);
    await quiet(s, 'GET /api/invites/:token (unknown)', 'GET', '/api/invites/not-a-real-invite-token');
    await quiet(s, 'POST /api/invites/:token/accept (bad body)', 'POST', `/api/invites/${first.token}/accept`, {});
    await quiet(s, 'POST /api/invites/:token/accept', 'POST', `/api/invites/${first.token}/accept`, {
      name: 'Invitee',
    });
    await quiet(s, 'POST /api/invites/:token/accept (used)', 'POST', `/api/invites/${first.token}/accept`, {
      name: 'Again',
    });
    await quiet(s, 'GET /api/invites/:token (used)', 'GET', `/api/invites/${first.token}`);
    await quiet(s, 'POST /api/invites/:token/accept (unknown)', 'POST', '/api/invites/not-a-real-invite-token/accept', {
      name: 'Ghost',
    });

    const resent = st(
      await s.rest('POST', `/api/invites/${secondBody.invite.id}/resend`, undefined, { schema: InviteResultSchema }),
      200,
    );
    // The old link of a resent invite stops working, the new one works.
    await quiet(s, 'GET /api/invites/:token (replaced by resend)', 'GET', `/api/invites/${secondBody.token}`);
    await quiet(
      s,
      'GET /api/invites/:token (resent)',
      'GET',
      `/api/invites/${(resent.body as { token: string }).token}`,
    );
    st(await s.rest('POST', '/api/invites/nosuchinvite/resend'), 404);
    st(await s.rest('POST', `/api/invites/${first.invite.id}/resend`), 409);

    st(await s.rest('DELETE', `/api/invites/${secondBody.invite.id}`, undefined, { schema: InviteSchema }), 200);
    await quiet(
      s,
      'GET /api/invites/:token (revoked)',
      'GET',
      `/api/invites/${(resent.body as { token: string }).token}`,
    );
    st(await s.rest('DELETE', '/api/invites/nosuchinvite'), 404);
    st(await s.rest('GET', '/api/invites'), 200);
    s.db(['users', 'invites']);
  },
  { volatile: ['loginPath', 'linkPath'] },
);

parity(
  target,
  [
    'POST /api/devices/request',
    'GET /api/devices/request',
    'GET /api/devices',
    'POST /api/devices/:id/approve',
    'POST /api/devices/:id/reject',
    'POST /api/devices/:id/revoke',
    'PATCH /api/devices/:id',
    'DELETE /api/devices/:id',
    'DELETE /api/devices/:id/sessions/:sessionId',
    'GET /api/forward-auth',
  ],
  'devices request approve forward-auth revoke',
  async (s) => {
    st(await s.rest('POST', '/api/devices/request', {}), 400);
    const req = await s.target.rest('POST', '/api/devices/request', { name: 'Phone' });
    st(req, 201);
    DeviceRequestStateSchema.parse(req.body);
    s.record('POST /api/devices/request', { status: req.status, body: req.body, cookies: cookieAttrs(req.headers) });
    const deviceId = (req.body as { deviceId: string }).deviceId;
    const reqCookie = (req.headers.getSetCookie()[0] ?? '').split(';')[0] ?? '';

    const rejected = await s.target.rest('POST', '/api/devices/request', { name: 'Stranger' });
    const rejectedId = (rejected.body as { deviceId: string }).deviceId;
    s.record('POST /api/devices/request (second)', { status: rejected.status, body: rejected.body });

    await quiet(s, 'GET /api/devices/request (no cookie)', 'GET', '/api/devices/request');
    await quiet(s, 'GET /api/devices/request (pending)', 'GET', '/api/devices/request', undefined, {
      cookie: reqCookie,
    });
    const list = st(
      await s.rest('GET', '/api/devices', undefined, { schema: z.object({ devices: z.array(DeviceSchema) }) }),
      200,
    );
    s.record('device list size', (list.body as { devices: unknown[] }).devices.length);

    const member = await mkUser(s, 'Device Member', 'member');
    st(await s.rest('GET', '/api/devices', undefined, { headers: bearer(member.token) }), 403);
    st(await s.rest('POST', `/api/devices/${deviceId}/approve`, undefined, { headers: bearer(member.token) }), 403);
    st(await s.rest('POST', '/api/devices/nosuchdevice/approve'), 404);
    st(await s.rest('POST', `/api/devices/${deviceId}/approve`, { userId: 'nosuchuser0' }), 400);
    st(await s.rest('POST', `/api/devices/${deviceId}/approve`, undefined, { schema: DeviceSchema }), 200);
    const polled = await s.target.rest('GET', '/api/devices/request', undefined, { cookie: reqCookie });
    s.record('GET /api/devices/request (approved)', {
      status: polled.status,
      body: polled.body,
      cookies: cookieAttrs(polled.headers),
    });
    const deviceCookie = (polled.headers.getSetCookie().find((c) => c.startsWith('awm_device=')) ?? '').split(';')[0];
    const deviceToken = (deviceCookie ?? '').replace('awm_device=', '');

    // Forward auth: the device token as bearer is accepted, anything else is 401.
    const fa = await s.target.rest('GET', '/api/forward-auth', undefined, bearer(deviceToken));
    s.record('GET /api/forward-auth (device token)', {
      status: fa.status,
      device: fa.headers.get('x-awm-device'),
      user: fa.headers.get('x-awm-user'),
    });
    await s.rest('GET', '/api/forward-auth', undefined, { headers: bearer('awmd_not-a-device') });
    const nav = await fetch(`${s.target.baseURL}/api/forward-auth`, {
      headers: { 'sec-fetch-mode': 'navigate', 'x-forwarded-host': 'board.example', accept: 'text/html' },
      redirect: 'manual',
    });
    s.record('GET /api/forward-auth (anonymous navigation)', { status: nav.status });

    st(await s.rest('PATCH', `/api/devices/${deviceId}`, { name: '' }), 400);
    st(await s.rest('PATCH', `/api/devices/${deviceId}`, { name: 'Phone renamed' }, { schema: DeviceSchema }), 200);
    st(await s.rest('PATCH', '/api/devices/nosuchdevice', { name: 'x' }), 404);
    st(await s.rest('POST', `/api/devices/${rejectedId}/reject`, undefined, { schema: DeviceSchema }), 200);
    st(await s.rest('POST', '/api/devices/nosuchdevice/reject'), 404);
    st(await s.rest('POST', `/api/devices/${deviceId}/revoke`, undefined, { schema: DeviceSchema }), 200);
    st(await s.rest('POST', '/api/devices/nosuchdevice/revoke'), 404);
    const after = await s.target.rest('GET', '/api/forward-auth', undefined, bearer(deviceToken));
    s.record('GET /api/forward-auth (revoked)', { status: after.status });
    st(await s.rest('DELETE', `/api/devices/${deviceId}/sessions/nosuchsession`), 404);
    st(await s.rest('DELETE', `/api/devices/${rejectedId}`), 204);
    st(await s.rest('DELETE', '/api/devices/nosuchdevice'), 404);
    st(await s.rest('GET', '/api/devices'), 200);
  },
  { volatile: ['lastIp', 'userAgent'] },
);

parity(
  target,
  ['GET /api/health', 'GET /api/health/details', 'GET /api/meta'],
  'health details and meta',
  async (s) => {
    // `embeddings` depends on whether the model worker has reached its (absent) model; the rest is fixed.
    const health = st(
      await s.rest('GET', '/api/health', undefined, { schema: z.object({ status: z.literal('ok') }).passthrough() }),
      200,
    );
    s.record('health cache header', health.headers.get('cache-control'));
    st(await s.rest('GET', '/api/health?ready=1'), 200);
    const anon = await fetch(`${s.target.baseURL}/api/health`);
    s.record('GET /api/health without a token', { status: anon.status });
    st(await s.rest('GET', '/api/meta', undefined, { schema: MetaSchema }), 200);
    const anonMeta = await fetch(`${s.target.baseURL}/api/meta`);
    s.record('GET /api/meta without a token', { status: anonMeta.status });
    const details = st(await s.rest('GET', '/api/health/details', undefined, { schema: HealthDetailsSchema }), 200);
    s.record('details cache header', details.headers.get('cache-control'));
    const viewer = await mkUser(s, 'Details Viewer', 'viewer');
    st(await s.rest('GET', '/api/health/details', undefined, { headers: bearer(viewer.token) }), 403);
    st(await s.rest('GET', '/api/meta', undefined, { headers: bearer(viewer.token) }), 200);
  },
  {
    volatile: ['embeddings', 'latestPluginVersion', 'serverVersion', 'db', 'backup', 'queues', 'errors'],
  },
);

parity(
  target,
  ['GET /api/config', 'PATCH /api/config', 'GET /api/tips', 'GET /api/projects/:id/tips'],
  'config get patch and tips list',
  async (s) => {
    st(await s.rest('GET', '/api/config', undefined, { schema: ServerConfigSchema }), 200);
    st(await s.rest('PATCH', '/api/config', { staleAfterMin: 30 }, { schema: ServerConfigSchema }), 200);
    st(await s.rest('PATCH', '/api/config', { archiveAfterDays: 7, staleAfterMin: 0 }), 200);
    st(await s.rest('PATCH', '/api/config', {}), 200);
    st(await s.rest('PATCH', '/api/config', { staleAfterMin: -1 }), 400);
    st(await s.rest('PATCH', '/api/config', { staleAfterMin: 1.5 }), 400);
    st(await s.rest('PATCH', '/api/config', { nonsense: 1 }), 400);
    st(await s.rest('GET', '/api/config'), 200);
    st(await s.rest('PATCH', '/api/config', { staleAfterMin: 15, archiveAfterDays: 14 }), 200);

    st(await s.rest('GET', '/api/tips', undefined, { schema: TipsReportListSchema }), 200);
    st(await s.rest('GET', '/api/tips?days=7'), 200);
    st(await s.rest('GET', '/api/tips?days=0'), 400);
    st(await s.rest('GET', '/api/tips?days=91'), 400);
    st(await s.rest('GET', '/api/tips?days=abc'), 400);
    const project = await mkProject(s, 'Tips Project');
    st(await s.rest('GET', `/api/projects/${project}/tips`), 200);
    st(await s.rest('GET', `/api/projects/${project}/tips?days=0`), 400);
    st(await s.rest('GET', '/api/projects/nosuchproject/tips'), 404);
    // A viewer sees the all-projects report only when every project is visible to them.
    const viewer = await mkUser(s, 'Tips Viewer', 'viewer');
    st(await s.rest('GET', '/api/tips', undefined, { headers: bearer(viewer.token) }), 200);
  },
);

parity(target, ['GET /devices/connect', 'GET /__awm/callback'], 'device portal routes at the app root', async (s) => {
  // No auth guard here and no service domain configured: only the status of each answer is compared.
  const get = async (label: string, path: string, headers: Record<string, string> = {}) => {
    const r = await fetch(`${s.target.baseURL}${path}`, { headers, redirect: 'manual' });
    s.record(label, { status: r.status, cacheControl: r.headers.get('cache-control') });
  };
  await get('GET /devices/connect?rd=bad', '/devices/connect?rd=not-a-url');
  await get('GET /devices/connect?rd=foreign', '/devices/connect?rd=https://evil.example/x');
  await get('GET /__awm/callback (no host)', '/__awm/callback');
  await get('GET /__awm/callback (bad code)', '/__awm/callback?code=nope&rd=https://evil.example/x', {
    'x-forwarded-host': 'evil.example',
  });
  await get('GET /__awm/other', '/__awm/other');
});
