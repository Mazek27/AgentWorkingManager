import { ImportResultSchema, ProjectChangelogSchema } from '@awm/shared';
import { bearer, idOf, mkProject, mkUser, st } from './rest-a-util.js';
import { parity, useTarget } from './scenario.js';

const target = useTarget({ AWM_WEBHOOK_ALLOW_PRIVATE: '1' });

/** A project with a few tasks in different states, built through the API. */
async function seed(s: Parameters<Parameters<typeof parity>[3]>[0], name: string) {
  const id = await mkProject(s, name, { key: name.slice(0, 3).toUpperCase() });
  const mk = async (title: string, extra: Record<string, unknown> = {}) =>
    idOf(st(await s.rest('POST', '/api/tasks', { projectId: id, title, ...extra }), 201));
  const a = await mk('Report task A', {
    subtasks: [{ title: 'first step' }, { title: 'second step' }],
    priority: 'p1',
  });
  const b = await mk('Report task B', { description: 'body of B' });
  const c = await mk('Report task C');
  st(
    await s.rest('PATCH', `/api/tasks/${b}`, {
      status: 'done',
      summary: { changed: 'finished B', files: ['b.ts'], remaining: 'nothing' },
    }),
    200,
  );
  return { id, a, b, c };
}

parity(
  target,
  ['GET /api/projects/:id/export', 'GET /api/projects/:id/export/tasks'],
  'project export changelog and task export',
  async (s) => {
    const { id } = await seed(s, 'Export Project');
    st(await s.rest('GET', `/api/projects/${id}/export`, undefined, { schema: ProjectChangelogSchema }), 200);
    st(await s.rest('GET', `/api/projects/${id}/export?format=md`), 200);
    st(
      await s.rest(
        'GET',
        `/api/projects/${id}/export?includeSubtasks=true&includeArchived=false&since=2020-01-01&until=2099-12-31`,
      ),
      200,
    );
    st(await s.rest('GET', `/api/projects/${id}/export?format=xml`), 400);
    st(await s.rest('GET', `/api/projects/${id}/export?since=yesterday`), 400);
    st(await s.rest('GET', '/api/projects/nosuchproject/export'), 404);
    for (const q of ['', '?format=csv', '?scope=open', '?scope=done&documents=true', '?includeArchived=false']) {
      const r = await s.target.rest('GET', `/api/projects/${id}/export/tasks${q}`);
      s.record(`GET /api/projects/:id/export/tasks${q}`, {
        status: r.status,
        contentType: r.headers.get('content-type'),
        body: r.body,
      });
    }
    st(await s.rest('GET', `/api/projects/${id}/export/tasks?format=xml`), 400);
    st(await s.rest('GET', `/api/projects/${id}/export/tasks?scope=nothing`), 400);
    st(await s.rest('GET', '/api/projects/nosuchproject/export/tasks'), 404);
  },
  { volatile: ['generatedAt', 'exportedAt'] },
);

parity(
  target,
  ['POST /api/projects/:id/import', 'POST /api/projects/:id/import/remote'],
  'project import dry run real run and remote import errors',
  async (s) => {
    const { id } = await seed(s, 'Import Source');
    const dst = await mkProject(s, 'Import Target', { key: 'IMT' });
    const exported = await s.target.rest('GET', `/api/projects/${id}/export/tasks`);
    const content = typeof exported.body === 'string' ? exported.body : JSON.stringify(exported.body);
    st(await s.rest('POST', `/api/projects/${dst}/import`, {}), 400);
    st(
      await s.rest('POST', `/api/projects/${dst}/import`, { source: 'awm-json', content: 'not json', dryRun: true }),
      400,
    );
    st(
      await s.rest(
        'POST',
        `/api/projects/${dst}/import`,
        { source: 'awm-json', content, dryRun: true },
        { schema: ImportResultSchema },
      ),
      200,
    );
    st(
      await s.rest(
        'POST',
        `/api/projects/${dst}/import`,
        { source: 'awm-json', content, dryRun: false },
        { schema: ImportResultSchema },
      ),
      200,
    );
    const csv = 'title,status,priority\nImported by csv,todo,p1\nSecond csv row,done,p3\n';
    st(await s.rest('POST', `/api/projects/${dst}/import`, { source: 'csv', content: csv, dryRun: true }), 200);
    st(await s.rest('POST', `/api/projects/${dst}/import`, { source: 'csv', content: csv, dryRun: false }), 200);
    st(await s.rest('POST', '/api/projects/nosuchproject/import', { source: 'csv', content: csv, dryRun: true }), 404);
    st(await s.rest('GET', `/api/projects/${dst}/counts`), 200);

    // Remote import: only its refusals can be observed black-box (no second server to pull from).
    st(await s.rest('POST', `/api/projects/${dst}/import/remote`, {}), 400);
    st(
      await s.rest('POST', `/api/projects/${dst}/import/remote`, { url: 'not a url', project: 'x', dryRun: true }),
      400,
    );
    st(
      await s.rest('POST', '/api/projects/nosuchproject/import/remote', {
        url: 'http://127.0.0.1:9',
        project: 'x',
        dryRun: true,
      }),
      404,
    );
    const unreachable = await s.rest('POST', `/api/projects/${dst}/import/remote`, {
      url: 'http://127.0.0.1:9',
      project: 'x',
      dryRun: true,
    });
    s.record('remote import to a closed port', unreachable.status);
    const member = await mkUser(s, 'Import Member', 'member');
    st(
      await s.rest(
        'POST',
        `/api/projects/${dst}/import/remote`,
        { url: 'http://127.0.0.1:9', project: 'x', dryRun: true },
        { headers: bearer(member.token) },
      ),
      403,
    );
  },
);

parity(
  target,
  [
    'GET /api/projects/:id/metrics',
    'GET /api/projects/:id/timeline',
    'GET /api/projects/:id/time-travel',
    'POST /api/projects/:id/restore',
  ],
  'project metrics timeline time-travel and restore',
  async (s) => {
    const { id } = await seed(s, 'Metrics Project');
    // A window in the past and one around now: only the shape and the errors are compared, not the clock-bound numbers.
    const m = st(
      await s.rest('GET', `/api/projects/${id}/metrics?from=2020-01-01T00:00:00Z&to=2020-01-08T00:00:00Z`),
      200,
    );
    s.record('metrics shape', Object.keys(m.body as object).sort());
    st(
      await s.rest(
        'GET',
        `/api/projects/${id}/metrics?from=2020-01-01T00:00:00Z&to=2020-01-08T00:00:00Z&weeks=2&includeSubtasks=true&includeArchived=true`,
      ),
      200,
    );
    const now = st(await s.target.rest('GET', `/api/projects/${id}/metrics`), 200);
    s.record('metrics default window shape', Object.keys(now.body as object).sort());
    st(await s.rest('GET', `/api/projects/${id}/metrics?from=2020-01-08T00:00:00Z&to=2020-01-01T00:00:00Z`), 400);
    st(await s.rest('GET', `/api/projects/${id}/metrics?weeks=0`), 400);
    st(await s.rest('GET', `/api/projects/${id}/metrics?from=nope`), 400);
    st(await s.rest('GET', '/api/projects/nosuchproject/metrics'), 404);

    const t = st(
      await s.rest('GET', `/api/projects/${id}/timeline?from=2020-01-01T00:00:00Z&to=2020-01-02T00:00:00Z`),
      200,
    );
    s.record('timeline shape', Object.keys(t.body as object).sort());
    st(
      await s.rest('GET', `/api/projects/${id}/timeline?from=2020-01-01T00:00:00Z&to=2020-01-02T00:00:00Z&gapMin=10`),
      200,
    );
    st(await s.rest('GET', `/api/projects/${id}/timeline?from=2020-01-02T00:00:00Z&to=2020-01-01T00:00:00Z`), 400);
    st(await s.rest('GET', `/api/projects/${id}/timeline?gapMin=0`), 400);
    st(await s.rest('GET', '/api/projects/nosuchproject/timeline'), 404);

    // Before the project existed the board is empty; after the seed it equals the live board.
    st(await s.rest('GET', `/api/projects/${id}/time-travel?at=2020-01-01T00:00:00Z`), 200);
    const far = st(await s.target.rest('GET', `/api/projects/${id}/time-travel?at=2099-01-01T00:00:00Z`), 200);
    s.record('time-travel shape', Object.keys(far.body as object).sort());
    st(await s.rest('GET', `/api/projects/${id}/time-travel`), 400);
    st(await s.rest('GET', `/api/projects/${id}/time-travel?at=whenever`), 400);
    st(await s.rest('GET', '/api/projects/nosuchproject/time-travel?at=2020-01-01T00:00:00Z'), 404);

    st(await s.rest('POST', `/api/projects/${id}/restore?at=2020-01-01T00:00:00Z`, {}), 400);
    st(await s.rest('POST', `/api/projects/${id}/restore?at=2020-01-01T00:00:00Z`, { token: 'stale-token' }), 409);
    st(await s.rest('POST', `/api/projects/${id}/restore`, { token: 'x' }), 400);
    st(await s.rest('POST', '/api/projects/nosuchproject/restore?at=2020-01-01T00:00:00Z', { token: 'x' }), 404);
  },
);

parity(
  target,
  [
    'GET /api/projects/:id/digest',
    'GET /api/projects/:id/changes',
    'GET /api/projects/:id/digest-settings',
    'PUT /api/projects/:id/digest-settings',
    'DELETE /api/projects/:id/digest-settings',
    'GET /api/projects/:id/digest-notice',
    'DELETE /api/projects/:id/digest-notice',
    'POST /api/projects/:id/digest/send',
  ],
  'project digest changes and digest settings',
  async (s) => {
    const { id } = await seed(s, 'Digest Project');
    const d = st(await s.rest('GET', `/api/projects/${id}/digest?since=2020-01-01&until=2020-01-03`), 200);
    s.record('digest shape', Object.keys(d.body as object).sort());
    st(await s.rest('GET', `/api/projects/${id}/digest?since=2020-01-01&until=2020-01-03&format=md`), 200);
    st(await s.rest('GET', `/api/projects/${id}/digest?since=2020-01-05&until=2020-01-03`), 400);
    st(await s.rest('GET', `/api/projects/${id}/digest?format=pdf`), 400);
    st(await s.rest('GET', `/api/projects/${id}/changes?since=2020-01-01T00:00:00Z`), 400);
    const since = new Date(Date.now() - 3_600_000).toISOString(); // the window is relative to now: keep the URL out of the transcript
    const c = st(await s.target.rest('GET', `/api/projects/${id}/changes?since=${since}`), 200);
    s.record('changes shape', Object.keys(c.body as object).sort());
    st(await s.rest('GET', `/api/projects/${id}/changes`), 200);
    st(await s.rest('GET', `/api/projects/${id}/changes?since=bad`), 400);
    for (const p of ['digest', 'changes', 'digest-settings', 'digest-notice']) {
      st(await s.rest('GET', `/api/projects/nosuchproject/${p}`), 404);
    }

    st(await s.rest('GET', `/api/projects/${id}/digest-settings`), 200);
    st(await s.rest('GET', `/api/projects/${id}/digest-notice`), 200);
    st(await s.rest('DELETE', `/api/projects/${id}/digest-notice`), 204);
    st(await s.rest('PUT', `/api/projects/${id}/digest-settings`, {}), 400);
    st(
      await s.rest('PUT', `/api/projects/${id}/digest-settings`, { cron: '0 9 * * 1', webhookId: 'nosuchwebhook' }),
      404,
    );
    st(await s.rest('POST', `/api/projects/${id}/digest/send`, {}), 409);
    const hook = idOf(
      st(
        await s.rest('POST', `/api/projects/${id}/webhooks`, {
          name: 'Digest hook',
          url: 'http://127.0.0.1:9/hook',
          events: ['task.created'],
        }),
        201,
      ),
    );
    st(await s.rest('PUT', `/api/projects/${id}/digest-settings`, { cron: 'not cron', webhookId: hook }), 400);
    st(
      await s.rest('PUT', `/api/projects/${id}/digest-settings`, {
        cron: '0 9 * * 1',
        timezone: 'UTC',
        webhookId: hook,
      }),
      200,
    );
    st(await s.rest('GET', `/api/projects/${id}/digest-settings`), 200);
    st(await s.rest('POST', `/api/projects/${id}/digest/send`, {}), 202);
    st(await s.rest('DELETE', `/api/projects/${id}/digest-settings`), 204);
    st(await s.rest('GET', `/api/projects/${id}/digest-settings`), 200);
    st(await s.rest('PUT', '/api/projects/nosuchproject/digest-settings', { cron: '0 9 * * 1', webhookId: hook }), 404);
    st(await s.rest('DELETE', '/api/projects/nosuchproject/digest-settings'), 404);
    st(await s.rest('DELETE', '/api/projects/nosuchproject/digest-notice'), 404);
    st(await s.rest('POST', '/api/projects/nosuchproject/digest/send', {}), 404);
  },
  { volatile: ['generatedAt', 'nextRunAt'] },
);

parity(
  target,
  [
    'GET /api/projects/:id/review',
    'GET /api/projects/:id/review-settings',
    'PUT /api/projects/:id/review-settings',
    'DELETE /api/projects/:id/review-settings',
    'POST /api/projects/:id/review/run',
  ],
  'project review report settings and run',
  async (s) => {
    const { id } = await seed(s, 'Review Project');
    st(await s.rest('GET', `/api/projects/${id}/review`), 200);
    const md = st(await s.target.rest('GET', `/api/projects/${id}/review?format=md&staleDays=1&minSteps=1`), 200);
    // The report header carries the generation minute.
    s.record('review markdown', String(md.body).replace(/\d{4}-\d\d-\d\d \d\d:\d\d UTC/, '<minute>'));
    st(await s.rest('GET', `/api/projects/${id}/review?staleDays=-5`), 400);
    st(await s.rest('GET', `/api/projects/${id}/review?format=pdf`), 400);
    st(await s.rest('GET', `/api/projects/${id}/review-settings`), 200);
    st(await s.rest('PUT', `/api/projects/${id}/review-settings`, {}), 400);
    st(
      await s.rest('PUT', `/api/projects/${id}/review-settings`, {
        enabled: true,
        cron: '0 8 * * 1',
        timezone: 'UTC',
        staleDays: 3,
      }),
      200,
    );
    st(
      await s.rest('PUT', `/api/projects/${id}/review-settings`, {
        enabled: true,
        cron: '0 8 * * 1',
        timezone: 'UTC',
        staleDays: 3,
      }),
      200,
    );
    st(await s.rest('GET', `/api/projects/${id}/review-settings`), 200);
    st(await s.rest('POST', `/api/projects/${id}/review/run`), 200);
    st(await s.rest('GET', `/api/projects/${id}/review-settings`), 200);
    st(await s.rest('DELETE', `/api/projects/${id}/review-settings`), 204);
    st(await s.rest('GET', `/api/projects/${id}/review-settings`), 200);
    for (const [m, p] of [
      ['GET', 'review'],
      ['GET', 'review-settings'],
      ['POST', 'review/run'],
    ] as const) {
      st(await s.rest(m, `/api/projects/nosuchproject/${p}`), 404);
    }
    st(await s.rest('PUT', '/api/projects/nosuchproject/review-settings', { enabled: false }), 404);
    st(await s.rest('DELETE', '/api/projects/nosuchproject/review-settings'), 404);
  },
  { volatile: ['generatedAt', 'nextRunAt', 'lastRunAt', 'messageId'] },
);

parity(
  target,
  [
    'GET /api/projects/:id/tasks',
    'GET /api/projects/:id/tasks/page',
    'GET /api/projects/:id/tasks/index',
    'POST /api/projects/:id/tasks/bulk',
    'PATCH /api/projects/:id/tasks/bulk',
    'POST /api/projects/:id/tasks/bulk-delete',
    'POST /api/projects/:id/archive-done',
    'GET /api/projects/:id/agents',
  ],
  'project task lists bulk operations and agents',
  async (s) => {
    const id = await mkProject(s, 'Bulk Project', { key: 'BLK' });
    const created = st(
      await s.rest('POST', `/api/projects/${id}/tasks/bulk`, {
        tasks: [
          { key: 'one', title: 'Bulk one', priority: 'p1' },
          { key: 'two', title: 'Bulk two', blockedBy: ['one'] },
          { title: 'Bulk three', subtasks: [{ title: 'only step' }] },
        ],
      }),
      201,
    );
    const ids = ((created.body as { tasks: { id: string }[] }).tasks ?? []).map((t) => t.id);
    st(await s.rest('POST', `/api/projects/${id}/tasks/bulk`, { tasks: [] }), 400);
    st(
      await s.rest('POST', `/api/projects/${id}/tasks/bulk`, { tasks: [{ title: 'x', blockedBy: ['missing'] }] }),
      404,
    );
    st(await s.rest('POST', '/api/projects/nosuchproject/tasks/bulk', { tasks: [{ title: 'x' }] }), 404);
    st(await s.rest('GET', `/api/projects/${id}/tasks`), 200);
    st(await s.rest('GET', `/api/projects/${id}/tasks?status=todo&view=card`), 200);
    st(await s.rest('GET', `/api/projects/${id}/tasks?status=nonsense`), 400);
    st(await s.rest('GET', `/api/projects/${id}/tasks/page?limit=2`), 200);
    st(await s.rest('GET', `/api/projects/${id}/tasks/page?limit=0`), 400);
    st(await s.rest('GET', `/api/projects/${id}/tasks/page?cursor=garbage`), 400);
    st(await s.rest('GET', `/api/projects/${id}/tasks/index`), 200);
    st(await s.rest('GET', `/api/projects/${id}/tasks/index?includeArchived=true`), 200);
    st(await s.rest('GET', `/api/projects/${id}/agents`), 200);
    st(await s.rest('GET', `/api/projects/${id}/agents?includeRemoved=true`), 200);
    for (const p of ['tasks', 'tasks/page', 'tasks/index', 'agents']) {
      st(await s.rest('GET', `/api/projects/nosuchproject/${p}`), 404);
    }

    st(
      await s.rest('PATCH', `/api/projects/${id}/tasks/bulk`, { ids: ids.slice(0, 2), patch: { priority: 'p0' } }),
      200,
    );
    st(await s.rest('PATCH', `/api/projects/${id}/tasks/bulk`, { ids: ['missing'], patch: { priority: 'p0' } }), 404);
    st(await s.rest('PATCH', `/api/projects/${id}/tasks/bulk`, { ids: [], patch: {} }), 400);
    st(
      await s.rest('PATCH', '/api/projects/nosuchproject/tasks/bulk', {
        ids: ids.slice(0, 1),
        patch: { priority: 'p0' },
      }),
      404,
    );
    st(
      await s.rest('PATCH', `/api/projects/${id}/tasks/bulk`, { ids: ids.slice(0, 3), patch: { status: 'done' } }),
      200,
    );
    st(await s.rest('POST', `/api/projects/${id}/archive-done`, { olderThanDays: 0 }), 200);
    st(await s.rest('POST', `/api/projects/${id}/archive-done`, { olderThanDays: -1 }), 400);
    st(await s.rest('POST', '/api/projects/nosuchproject/archive-done', { olderThanDays: 0 }), 404);
    st(await s.rest('GET', `/api/projects/${id}/counts`), 200);
    st(await s.rest('POST', `/api/projects/${id}/tasks/bulk-delete`, { ids: ids.slice(0, 1) }), 200);
    st(await s.rest('POST', `/api/projects/${id}/tasks/bulk-delete`, { ids: ['missing'] }), 404);
    st(await s.rest('POST', '/api/projects/nosuchproject/tasks/bulk-delete', { ids: ids.slice(0, 1) }), 404);
    st(await s.rest('GET', `/api/projects/${id}/trash`), 200);
    st(await s.rest('GET', `/api/projects/${id}/tasks/index?includeArchived=true`), 200);
    s.db(['task_dependencies']);
  },
  { volatile: ['nextCursor'] },
);
