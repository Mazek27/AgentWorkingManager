import { mkdtempSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { OverviewSchema, SearchResultSchema } from '@awm/shared';
import { parity, type Scenario, useTarget } from './scenario.js';

// No token and no `gh` CLI for the server: the GitHub answers must not depend on the machine running the suite.
// Objects keyed by an id (subtaskActualMinutes, activity positions) are not normalised: mask them.
const V = { volatile: ['subtaskActualMinutes', 'positions'] };
// A PATH holding only `node` (a wrapper target needs it): the server finds no `gh`.
const bin = mkdtempSync(join(tmpdir(), 'awm-parity-bin-'));
symlinkSync(process.execPath, join(bin, 'node'));
const target = useTarget({ PATH: bin, AWM_GITHUB_TOKEN: '', GH_TOKEN: '', GITHUB_TOKEN: '' });
const AGENT = 'x-awm-agent-id';

const id = (r: { body: unknown }) => (r.body as { id: string }).id;
const project = async (s: Scenario, name: string, extra: Record<string, unknown> = {}) =>
  id(await s.rest('POST', '/api/projects', { name, ...extra }));
const task = async (s: Scenario, projectId: string, title: string, extra: Record<string, unknown> = {}) =>
  id(await s.rest('POST', '/api/tasks', { projectId, title, ...extra }));
const agent = async (s: Scenario, name: string, projectName: string) =>
  (
    (await s.rest('POST', '/api/agents/register', { name, project: projectName, protocolVersion: 60 })).body as {
      agentId: string;
    }
  ).agentId;

parity(
  target,
  ['GET /api/search'],
  'search full text filters and errors',
  async (s) => {
    const p = await project(s, 'rb-search');
    const other = await project(s, 'rb-search-other');
    const t = await task(s, p, 'Zebrafish migration plan', {
      description: 'moving the zebrafish tank',
      subtasks: ['feed the zebrafish'],
    });
    await task(s, other, 'Zebrafish elsewhere');
    await s.rest('POST', `/api/tasks/${t}/comments`, { body: 'comment about zebrafish' });
    await s.rest('GET', '/api/search?q=zebrafish', undefined, { schema: SearchResultSchema });
    await s.rest('GET', `/api/search?q=zebrafish&projectId=${p}`);
    await s.rest('GET', '/api/search?q=zebrafish&limit=1');
    await s.rest('GET', '/api/search?q=zebrafish&kinds=task');
    await s.rest('GET', '/api/search?q=zebrafish&kinds=bogus'); // 400
    await s.rest('GET', '/api/search?q=zebrafish&mode=hybrid'); // older clients: the parameter is ignored
    await s.rest('GET', '/api/search?q=nomatchatallxyz');
    await s.rest('GET', '/api/search?q=zebrafish+nomatchatallxyz&kinds=task'); // all words: no hit
    await s.rest('GET', '/api/search?q=zebrafish+nomatchatallxyz&kinds=task&anyWordFallback=true'); // any word
    await s.rest('GET', '/api/search?q='); // 400
    await s.rest('GET', '/api/search'); // 400
    await s.rest('GET', '/api/search?q=zebrafish&limit=0'); // 400
    await s.rest('GET', '/api/search?q=zebrafish&projectId=unknownproject');
  },
  V,
);

parity(
  target,
  ['GET /api/overview'],
  'overview and summary view',
  async (s) => {
    const p = await project(s, 'rb-overview');
    const ag = await agent(s, 'rb-overview-agent', 'rb-overview');
    const t = await task(s, p, 'Overview task', { subtasks: ['a'], priority: 'p0' });
    await s.rest('POST', `/api/tasks/${t}/claim`, undefined, { headers: { [AGENT]: ag } });
    await s.tool('ask_human', { agentId: ag, taskId: t, question: 'Overview question?' });
    await s.rest('GET', '/api/overview', undefined, { schema: OverviewSchema });
    await s.rest('GET', '/api/overview?view=summary');
    await s.rest('GET', '/api/overview?view=bogus'); // 400
  },
  V,
);

parity(
  target,
  [
    'GET /api/github/status',
    'GET /api/projects/:id/github/issues',
    'POST /api/projects/:id/github/import',
    'POST /api/projects/:id/prs/sync',
    'POST /api/tasks/:id/github/export',
    'POST /api/tasks/:id/prs/refresh',
    'DELETE /api/tasks/:id/external-ref',
  ],
  'github integration without a token',
  async (s) => {
    const noRepo = await project(s, 'rb-github-norepo');
    const p = await project(s, 'rb-github', { githubRepo: 'example/repo' });
    const t = await task(s, p, 'Exportable');
    const plain = await task(s, noRepo, 'No repo task');
    await s.rest('GET', '/api/github/status');
    await s.rest('GET', `/api/projects/${noRepo}/github/issues`); // 409 no repo
    await s.rest('GET', `/api/projects/${p}/github/issues`); // 503 no token
    await s.rest('GET', `/api/projects/${p}/github/issues?state=bogus`); // 400
    await s.rest('GET', `/api/projects/${p}/github/issues?limit=0`); // 400
    await s.rest('GET', '/api/projects/unknownproject/github/issues'); // 404
    await s.rest('POST', `/api/projects/${noRepo}/github/import`, {}); // 409
    await s.rest('POST', `/api/projects/${p}/github/import`, {}); // 503
    await s.rest('POST', `/api/projects/${p}/github/import`, { numbers: [] }); // 400
    await s.rest('POST', '/api/projects/unknownproject/github/import', {}); // 404
    await s.rest('POST', `/api/projects/${noRepo}/prs/sync`); // 409
    await s.rest('POST', `/api/projects/${p}/prs/sync`); // 503
    await s.rest('POST', '/api/projects/unknownproject/prs/sync'); // 404
    await s.rest('POST', `/api/tasks/${t}/github/export`); // 503
    await s.rest('POST', `/api/tasks/${plain}/github/export`); // 409 no repo
    await s.rest('POST', '/api/tasks/doesnotexist1/github/export'); // 404
    await s.rest('POST', `/api/tasks/${t}/prs/refresh`); // 409 no PR linked
    await s.rest('POST', `/api/tasks/${t}/prs/refresh`, { url: 'https://github.com/example/repo/pull/1' }); // 400 not linked
    await s.rest('POST', `/api/tasks/${t}/links`, { prs: ['https://github.com/example/repo/pull/1'] });
    await s.rest('POST', `/api/tasks/${t}/prs/refresh`); // 503 no token
    await s.rest('POST', `/api/tasks/${t}/prs/refresh`, { url: 'https://github.com/example/repo/pull/2' }); // 400
    await s.rest('POST', '/api/tasks/doesnotexist1/prs/refresh'); // 404
    await s.rest('DELETE', `/api/tasks/${t}/external-ref`);
    await s.rest('DELETE', `/api/tasks/${t}/external-ref`); // nothing linked
    await s.rest('DELETE', '/api/tasks/doesnotexist1/external-ref'); // 404
  },
  V,
);

parity(
  target,
  ['GET /api/mail', 'GET /api/mail/deliveries', 'POST /api/mail/deliveries/:id/retry', 'POST /api/me/email/test'],
  'mail is off without smtp',
  async (s) => {
    await s.rest('GET', '/api/mail');
    await s.rest('GET', '/api/mail/deliveries');
    await s.rest('GET', '/api/mail/deliveries?status=failed&limit=5');
    await s.rest('GET', '/api/mail/deliveries?status=bogus'); // 400
    await s.rest('GET', '/api/mail/deliveries?limit=0'); // 400
    await s.rest('POST', '/api/mail/deliveries/doesnotexist1/retry'); // 404
    await s.rest('POST', '/api/me/email/test'); // 503 mail off
  },
  V,
);

parity(
  target,
  ['GET /api/push', 'POST /api/push/subscriptions', 'POST /api/push/unsubscribe', 'POST /api/push/test'],
  'web push is off',
  async (s) => {
    await s.rest('GET', '/api/push');
    const sub = {
      endpoint: 'https://push.example.com/send/abc',
      keys: { p256dh: 'key', auth: 'auth' },
      kinds: [],
    };
    await s.rest('POST', '/api/push/subscriptions', sub); // 503
    await s.rest('POST', '/api/push/subscriptions', {}); // 503 before validation
    await s.rest('POST', '/api/push/unsubscribe', { endpoint: sub.endpoint });
    await s.rest('POST', '/api/push/unsubscribe', {}); // 400
    await s.rest('POST', '/api/push/test', { endpoint: sub.endpoint }); // 503
  },
  V,
);

parity(
  target,
  [
    'PUT /api/me/email',
    'GET /api/me/notifications',
    'GET /api/me/notifications/unread-count',
    'POST /api/me/notifications/read',
    'GET /api/me/notification-settings',
    'PUT /api/me/notification-settings',
    'PUT /api/me/notification-settings/projects/:projectId',
    'DELETE /api/me/notification-settings/projects/:projectId',
  ],
  'me notifications settings and email',
  async (s) => {
    const p = await project(s, 'rb-me');
    await s.rest('PUT', '/api/me/email', { email: 'a@example.com' });
    await s.rest('GET', '/api/me/notifications');
    await s.rest('GET', '/api/me/notifications?unread=true&limit=5');
    await s.rest('GET', '/api/me/notifications/unread-count');
    await s.rest('POST', '/api/me/notifications/read', { all: true });
    await s.rest('POST', '/api/me/notifications/read', { ids: ['x'] });
    await s.rest('GET', '/api/me/notification-settings');
    await s.rest('PUT', '/api/me/notification-settings', {
      kinds: { needsInput: { channels: ['inApp'], scope: 'all' } },
    });
    await s.rest('PUT', '/api/me/notification-settings', { kinds: { needsInput: { channels: ['carrier-pigeon'] } } }); // 400
    await s.rest('PUT', '/api/me/notification-settings', {}); // 400
    await s.rest('GET', '/api/me/notification-settings');
    await s.rest('PUT', `/api/me/notification-settings/projects/${p}`, { kinds: {}, muted: true });
    await s.rest('PUT', `/api/me/notification-settings/projects/unknownproject`, { kinds: {} });
    await s.rest('GET', '/api/me/notification-settings');
    await s.rest('DELETE', `/api/me/notification-settings/projects/${p}`);
    await s.rest('DELETE', `/api/me/notification-settings/projects/${p}`);
    await s.rest('PUT', '/api/me/email', { email: 'not an email' }); // 400
    await s.rest('PUT', '/api/me/email', { email: null });
  },
  V,
);

parity(
  target,
  [
    'GET /api/projects/:id/activity',
    'GET /api/projects/:id/changes',
    'GET /api/projects/:id/digest',
    'GET /api/projects/:id/export',
    'GET /api/projects/:id/review',
  ],
  'project activity changes digest changelog and review reports',
  async (s) => {
    const p = await project(s, 'rb-reports');
    const t = await task(s, p, 'Report task', { subtasks: ['a', 'b'] });
    await s.rest('PATCH', `/api/tasks/${t}`, { status: 'done', summary: { changed: 'c', files: [], remaining: 'r' } });
    await task(s, p, 'Report task two');
    const a = await s.rest('GET', `/api/projects/${p}/activity`);
    const ids = (a.body as { id: string }[]).map((x) => x.id);
    await s.rest('GET', `/api/projects/${p}/activity?limit=2`);
    await s.rest('GET', `/api/projects/${p}/activity?limit=2&before=${ids[2]}`);
    await s.rest('GET', `/api/projects/${p}/activity?before=garbage`); // 400
    await s.rest('GET', `/api/projects/${p}/activity?limit=0`); // 400
    await s.rest('GET', '/api/projects/unknownproject/activity'); // 404
    await s.rest('GET', `/api/projects/${p}/changes`);
    await s.rest('GET', `/api/projects/${p}/changes?since=2000-01-01T00:00:00Z`);
    await s.rest('GET', `/api/projects/${p}/changes?since=yesterday`); // 400
    await s.rest('GET', '/api/projects/unknownproject/changes'); // 404
    await s.rest('GET', `/api/projects/${p}/digest?since=2000-01-01&until=2099-01-01`);
    await s.rest('GET', `/api/projects/${p}/digest?since=2000-01-01&until=2099-01-01&format=md`);
    await s.rest('GET', `/api/projects/${p}/digest?since=2099-01-01&until=2000-01-01`); // 400
    await s.rest('GET', `/api/projects/${p}/digest?format=xml`); // 400
    await s.rest('GET', '/api/projects/unknownproject/digest'); // 404
    await s.rest('GET', `/api/projects/${p}/export?since=2000-01-01&until=2099-01-01`);
    await s.rest('GET', `/api/projects/${p}/export?since=2000-01-01&until=2099-01-01&format=md&includeSubtasks=true`);
    await s.rest('GET', `/api/projects/${p}/export?since=2099-01-01&until=2000-01-01`); // 400
    await s.rest('GET', '/api/projects/unknownproject/export'); // 404
    await s.rest('GET', `/api/projects/${p}/review`);
    // The markdown header carries the current minute.
    const md = await s.target.rest('GET', `/api/projects/${p}/review?format=md&staleDays=1`);
    s.record('review md', String(md.body).replace(/\d{4}-\d\d-\d\d \d\d:\d\d UTC/, '<now> UTC'));
    await s.rest('GET', `/api/projects/${p}/review?staleDays=0`); // 400
    await s.rest('GET', '/api/projects/unknownproject/review'); // 404
  },
  V,
);

parity(
  target,
  [
    'GET /api/projects/:id/review-settings',
    'PUT /api/projects/:id/review-settings',
    'DELETE /api/projects/:id/review-settings',
    'POST /api/projects/:id/review/run',
    'GET /api/projects/:id/digest-settings',
    'PUT /api/projects/:id/digest-settings',
    'DELETE /api/projects/:id/digest-settings',
    'GET /api/projects/:id/digest-notice',
    'DELETE /api/projects/:id/digest-notice',
    'POST /api/projects/:id/digest/send',
  ],
  'review and digest settings',
  async (s) => {
    const p = await project(s, 'rb-settings');
    await s.rest('GET', `/api/projects/${p}/review-settings`);
    await s.rest('PUT', `/api/projects/${p}/review-settings`, { enabled: true, cron: '0 9 * * 1', timezone: 'UTC' });
    await s.rest('PUT', `/api/projects/${p}/review-settings`, { enabled: true, cron: 'not a cron' }); // 400
    await s.rest('PUT', `/api/projects/${p}/review-settings`, {}); // 400
    await s.rest('GET', `/api/projects/${p}/review-settings`);
    await s.rest('POST', `/api/projects/${p}/review/run`);
    await s.rest('POST', '/api/projects/unknownproject/review/run'); // 404
    await s.rest('DELETE', `/api/projects/${p}/review-settings`);
    await s.rest('DELETE', `/api/projects/${p}/review-settings`);
    await s.rest('GET', '/api/projects/unknownproject/review-settings'); // 404
    await s.rest('GET', `/api/projects/${p}/digest-settings`);
    await s.rest('PUT', `/api/projects/${p}/digest-settings`, { cron: '0 9 * * 1', webhookId: 'unknownhook1' }); // 404
    await s.rest('PUT', `/api/projects/${p}/digest-settings`, { cron: 'nope', webhookId: 'unknownhook1' }); // 400
    await s.rest('PUT', `/api/projects/${p}/digest-settings`, {}); // 400
    await s.rest('DELETE', `/api/projects/${p}/digest-settings`);
    await s.rest('GET', `/api/projects/${p}/digest-notice`);
    await s.rest('DELETE', `/api/projects/${p}/digest-notice`);
    await s.rest('POST', `/api/projects/${p}/digest/send`, {}); // 409 no webhook
    await s.rest('POST', `/api/projects/${p}/digest/send`, { webhookId: 'unknownhook1' }); // 404
    await s.rest('GET', '/api/projects/unknownproject/digest-settings'); // 404
    await s.rest('GET', '/api/projects/unknownproject/digest-notice'); // 404
  },
  V,
);

parity(
  target,
  [
    'GET /api/projects/:id/metrics',
    'GET /api/projects/:id/timeline',
    'GET /api/projects/:id/time-travel',
    'POST /api/projects/:id/restore',
  ],
  'metrics timeline and time travel',
  async (s) => {
    const p = await project(s, 'rb-metrics');
    const t = await task(s, p, 'Measured', { subtasks: ['a'] });
    await s.rest('PATCH', `/api/tasks/${t}`, { status: 'done' });
    const from = '2000-01-01T00:00:00Z';
    const to = '2000-02-01T00:00:00Z';
    await s.rest('GET', `/api/projects/${p}/metrics?from=${from}&to=${to}`);
    await s.rest(
      'GET',
      `/api/projects/${p}/metrics?from=${from}&to=${to}&includeSubtasks=true&includeArchived=true&weeks=2`,
    );
    await s.rest('GET', `/api/projects/${p}/metrics?from=${to}&to=${from}`); // 400
    await s.rest('GET', `/api/projects/${p}/metrics?weeks=0`); // 400
    await s.rest('GET', '/api/projects/unknownproject/metrics'); // 404
    await s.rest('GET', `/api/projects/${p}/timeline?from=${from}&to=${to}`);
    await s.rest('GET', `/api/projects/${p}/timeline?from=${from}&to=${to}&gapMin=5`);
    await s.rest('GET', `/api/projects/${p}/timeline?gapMin=0`); // 400
    await s.rest('GET', `/api/projects/${p}/timeline?from=${to}&to=${from}`); // 400
    await s.rest('GET', '/api/projects/unknownproject/timeline'); // 404
    // Before the project existed: every task is "added since".
    await s.rest('GET', `/api/projects/${p}/time-travel?at=${from}`);
    await s.rest('GET', `/api/projects/${p}/time-travel`); // 400 at missing
    await s.rest('GET', `/api/projects/${p}/time-travel?at=yesterday`); // 400
    await s.rest('GET', '/api/projects/unknownproject/time-travel?at=2000-01-01T00:00:00Z'); // 404
    await s.rest('POST', `/api/projects/${p}/restore?at=${from}`, { token: 'stale-token' }); // 409
    await s.rest('POST', `/api/projects/${p}/restore?at=${from}`, {}); // 400
    await s.rest('POST', `/api/projects/${p}/restore`, { token: 'x' }); // 400 no at
    await s.rest('POST', `/api/projects/unknownproject/restore?at=${from}`, { token: 'x' }); // 404
  },
  V,
);

parity(
  target,
  ['GET /api/projects/:id/export/tasks', 'POST /api/projects/:id/import', 'POST /api/projects/:id/import/remote'],
  'task export and import',
  async (s) => {
    const p = await project(s, 'rb-import-src');
    const dst = await project(s, 'rb-import-dst');
    await task(s, p, 'Exported one', { subtasks: ['s1'], priority: 'p1' });
    const t2 = await task(s, p, 'Exported two');
    await s.rest('PATCH', `/api/tasks/${t2}`, { status: 'done' });
    const exp = await s.rest('GET', `/api/projects/${p}/export/tasks`);
    await s.rest('GET', `/api/projects/${p}/export/tasks?scope=open`);
    await s.rest('GET', `/api/projects/${p}/export/tasks?scope=done&documents=true`);
    await s.rest('GET', `/api/projects/${p}/export/tasks?format=csv`);
    await s.rest('GET', `/api/projects/${p}/export/tasks?format=xml`); // 400
    await s.rest('GET', `/api/projects/${p}/export/tasks?scope=nothing`); // 400
    await s.rest('GET', '/api/projects/unknownproject/export/tasks'); // 404
    const content = typeof exp.body === 'string' ? exp.body : JSON.stringify(exp.body);
    await s.rest('POST', `/api/projects/${dst}/import`, { source: 'awm-json', content, dryRun: true });
    await s.rest('POST', `/api/projects/${dst}/import`, { source: 'awm-json', content, dryRun: false });
    await s.rest('POST', `/api/projects/${dst}/import`, {
      source: 'awm-json',
      content,
      dryRun: false,
      options: { skipDuplicateTitles: true },
    });
    await s.rest('POST', `/api/projects/${dst}/import`, {
      source: 'csv',
      content: 'title,description\nCsv one,first\nCsv two,second\n',
      dryRun: false,
      options: { hasHeader: true, columns: ['title', 'description'] },
    });
    // The message of a JSON syntax error is the JSON parser's own: only the status is part of the contract.
    s.record(
      'unreadable json status',
      (
        await s.target.rest('POST', `/api/projects/${dst}/import`, {
          source: 'awm-json',
          content: 'not json',
          dryRun: false,
        })
      ).status,
    );
    await s.rest('POST', `/api/projects/${dst}/import`, { source: 'excel', content: '', dryRun: true }); // 400
    await s.rest('POST', `/api/projects/${dst}/import`, { source: 'csv', content: 'a,b', dryRun: 'yes' }); // 400
    await s.rest('POST', '/api/projects/unknownproject/import', { source: 'csv', content: 'title\nx', dryRun: true }); // 404
    await s.rest('GET', `/api/projects/${dst}/tasks`);
    // Remote import: 400 for a blocked or malformed URL, 400 / 502 when nothing answers.
    await s.rest('POST', `/api/projects/${dst}/import/remote`, { url: 'not a url', project: 'x', dryRun: true }); // 400
    await s.rest('POST', `/api/projects/${dst}/import/remote`, {
      url: 'http://127.0.0.1:9',
      project: 'x',
      dryRun: true,
    });
    await s.rest('POST', `/api/projects/${dst}/import/remote`, { project: 'x', dryRun: true }); // 400
    await s.rest('POST', '/api/projects/unknownproject/import/remote', {
      url: 'http://127.0.0.1:9',
      project: 'x',
      dryRun: true,
    });
  },
  V,
);

parity(
  target,
  ['GET /metrics'],
  'prometheus endpoint answers text',
  async (s) => {
    // The series and their values are the server's own; the status and the content type are the contract.
    const r = await s.target.rest('GET', '/metrics');
    s.record('metrics', {
      status: r.status,
      contentType: r.headers.get('content-type')?.split(';')[0],
      isText: typeof r.body === 'string',
    });
  },
  V,
);
