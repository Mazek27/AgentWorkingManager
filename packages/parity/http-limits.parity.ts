import { parity, useTarget } from './scenario.js';

// Rate limiter groups: a budget of 3 per window, also for loopback peers (the harness peer is loopback). The invite group
// has its own, tighter budget of 20; `GET /api/health` is exempt.
const target = useTarget({ AWM_RATE_LIMIT: '3', AWM_RATE_LIMIT_LOOPBACK: '1', AWM_RATE_WINDOW_MS: '600000' });

parity(target, ['http:rate-limit', 'GET /api/health'], 'rate limit budget, headers and exemptions', async (s) => {
  const headers = { authorization: `Bearer ${s.target.token}` };
  const seen: unknown[] = [];
  for (let i = 0; i < 5; i++) {
    const r = await fetch(`${s.target.baseURL}/api/projects`, { headers });
    seen.push({
      status: r.status,
      limit: r.headers.get('ratelimit-limit'),
      remaining: r.headers.get('ratelimit-remaining'),
      hasReset: Number(r.headers.get('ratelimit-reset')) >= 1,
      hasRetryAfter: r.headers.has('retry-after'),
      body:
        r.status === 429
          ? await r.json().then((b: { error: string; details: { retryAfterSec: number } }) => ({
              error: b.error,
              hasRetry: b.details.retryAfterSec >= 1,
            }))
          : undefined,
    });
  }
  s.record('five requests with a budget of three', seen);
  for (let i = 0; i < 5; i++) {
    const r = await fetch(`${s.target.baseURL}/api/health`);
    if (r.status !== 200) throw new Error(`health was limited (${r.status})`);
  }
  s.record('health is exempt', 'ok');
  const mcp = await fetch(`${s.target.baseURL}/mcp`, {
    method: 'POST',
    headers: { ...headers, 'content-type': 'application/json' },
    body: '{}',
  });
  s.record('mcp has its own counter', { limited: mcp.status === 429 });
});

parity(target, ['http:rate-limit'], 'invite routes have their own budget', async (s) => {
  const statuses: number[] = [];
  for (let i = 0; i < 22; i++) {
    statuses.push((await fetch(`${s.target.baseURL}/api/invites/some-token`)).status);
  }
  // Each request also counts against the general budget of 3, so the general limiter answers first from the 4th on.
  s.record('statuses', statuses);
});
