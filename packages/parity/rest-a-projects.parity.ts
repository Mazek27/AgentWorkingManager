import { ProjectAccessSchema, ProjectNotesSchema, ProjectSchema, ProjectWithCountsSchema } from '@awm/shared';
import { z } from 'zod';
import { bearer, idOf, mkProject, mkUser, st } from './rest-a-util.js';
import { parity, useTarget } from './scenario.js';

const target = useTarget();

parity(
  target,
  ['POST /api/projects', 'GET /api/projects', 'GET /api/projects/:id', 'PATCH /api/projects/:id'],
  'project create get list and update',
  async (s) => {
    st(await s.rest('POST', '/api/projects', {}), 400);
    st(await s.rest('POST', '/api/projects', { name: '' }), 400);
    st(await s.rest('POST', '/api/projects', { name: 'Bad Key', key: 'lower case!' }), 400);
    const id = await idOf(
      st(
        await s.rest(
          'POST',
          '/api/projects',
          {
            name: 'Alpha Core',
            key: 'ALPHA',
            description: 'first',
            rootPath: '/srv/alpha',
            repoUrl: 'https://github.com/example/alpha.git',
          },
          { schema: ProjectSchema },
        ),
        201,
      ),
    );
    st(await s.rest('POST', '/api/projects', { name: 'Alpha Again', key: 'ALPHA' }), 409);
    const derived = idOf(st(await s.rest('POST', '/api/projects', { name: 'Derived Key Project' }), 201));
    st(await s.rest('GET', '/api/projects', undefined, { schema: z.array(ProjectWithCountsSchema) }), 200);
    st(await s.rest('GET', `/api/projects/${id}`, undefined, { schema: ProjectSchema }), 200);
    st(await s.rest('GET', '/api/projects/nosuchproject'), 404);

    st(
      await s.rest(
        'PATCH',
        `/api/projects/${id}`,
        { name: 'Alpha Renamed', description: null },
        { schema: ProjectSchema },
      ),
      200,
    );
    st(await s.rest('PATCH', `/api/projects/${id}`, { definitionOfDone: ['Reviewed', 'Deployed'] }), 200);
    st(await s.rest('PATCH', `/api/projects/${id}`, { definitionOfDone: ['Reviewed', 'Deployed', 'Documented'] }), 200);
    st(
      await s.rest(
        'PATCH',
        `/api/projects/${id}`,
        { definitionOfDone: ['Reviewed', { text: 'Deployed', phase: 'after-merge' }] },
        { schema: ProjectSchema },
      ),
      200,
    );
    st(await s.rest('PATCH', `/api/projects/${id}`, { definitionOfDone: [{ text: 'Reviewed', phase: 'later' }] }), 400);
    st(await s.rest('PATCH', `/api/projects/${id}`, { wipLimit: 2, reviewRequired: true, requireCriteria: true }), 200);
    st(
      await s.rest('PATCH', `/api/projects/${id}`, {
        rootPaths: ['/srv/alpha-b', '/srv/alpha'],
        githubRepo: null,
        repoUrl: null,
      }),
      200,
    );
    st(
      await s.rest('PATCH', `/api/projects/${id}`, { agentCleanup: { enabled: false }, autoResume: { enabled: true } }),
      200,
    );
    st(await s.rest('PATCH', `/api/projects/${id}`, { gates: { enabled: true, mode: 'block' } }), 200);
    st(await s.rest('PATCH', `/api/projects/${id}`, { key: 'ALP' }), 200);
    st(await s.rest('PATCH', `/api/projects/${derived}`, { key: 'ALP' }), 409);
    st(await s.rest('PATCH', `/api/projects/${id}`, { name: '' }), 400);
    st(await s.rest('PATCH', `/api/projects/${id}`, { wipLimit: -1 }), 400);
    st(await s.rest('PATCH', '/api/projects/nosuchproject', { name: 'x' }), 404);
    // Build / test commands are admin-only: a plain member is refused.
    const member = await mkUser(s, 'Gate Member', 'member');
    st(
      await s.rest(
        'PATCH',
        `/api/projects/${id}`,
        { gates: { buildCommand: 'make' } },
        { headers: bearer(member.token) },
      ),
      403,
    );
    st(await s.rest('PATCH', `/api/projects/${id}`, { gates: { buildCommand: 'make' } }), 200);
    st(await s.rest('GET', `/api/projects/${id}`), 200);
    s.db(['projects', 'activity']);
  },
);

parity(
  target,
  ['GET /api/projects/:id/notes', 'PUT /api/projects/:id/notes'],
  'project notes versions and conflicts',
  async (s) => {
    const id = await mkProject(s, 'Notes Project');
    st(await s.rest('GET', `/api/projects/${id}/notes`, undefined, { schema: ProjectNotesSchema }), 200);
    st(await s.rest('PUT', `/api/projects/${id}/notes`, { text: 'first line' }, { schema: ProjectNotesSchema }), 200);
    st(await s.rest('PUT', `/api/projects/${id}/notes`, { text: 'second paragraph', mode: 'append' }), 200);
    st(await s.rest('PUT', `/api/projects/${id}/notes`, { text: 'stale', baseVersion: 1 }), 409);
    st(await s.rest('PUT', `/api/projects/${id}/notes`, { text: 'fresh', baseVersion: 2 }), 200);
    st(await s.rest('PUT', `/api/projects/${id}/notes`, { text: 'x'.repeat(200000) }), 400);
    st(await s.rest('PUT', `/api/projects/${id}/notes`, {}), 400);
    st(await s.rest('PUT', `/api/projects/${id}/notes`, { text: '' }), 200);
    st(await s.rest('GET', `/api/projects/${id}/notes`), 200);
    st(await s.rest('GET', '/api/projects/nosuchproject/notes'), 404);
    st(await s.rest('PUT', '/api/projects/nosuchproject/notes', { text: 'x' }), 404);
    s.db(['project_notes', 'note_versions']);
  },
);

parity(
  target,
  [
    'GET /api/projects/:id/access',
    'PATCH /api/projects/:id/access',
    'PUT /api/projects/:id/members/:userId',
    'DELETE /api/projects/:id/members/:userId',
  ],
  'project access members visibility and hidden project',
  async (s) => {
    const id = await mkProject(s, 'Access Project');
    const owner = await mkUser(s, 'Access Owner', 'member');
    const member = await mkUser(s, 'Access Member', 'member');
    const outsider = await mkUser(s, 'Access Outsider', 'member');
    const viewer = await mkUser(s, 'Access Viewer', 'viewer');
    st(await s.rest('GET', `/api/projects/${id}/access`, undefined, { schema: ProjectAccessSchema }), 200);
    st(await s.rest('GET', '/api/projects/nosuchproject/access'), 404);
    st(await s.rest('PATCH', `/api/projects/${id}/access`, { visibility: 'secret' }), 400);

    st(await s.rest('PUT', `/api/projects/${id}/members/${owner.id}`, { role: 'owner' }), 200);
    st(await s.rest('PUT', `/api/projects/${id}/members/${member.id}`, {}), 200);
    st(await s.rest('PUT', `/api/projects/${id}/members/${member.id}`, { role: 'member' }), 200);
    st(await s.rest('PUT', `/api/projects/${id}/members/${viewer.id}`, { role: 'owner' }), 400);
    st(await s.rest('PUT', `/api/projects/${id}/members/${viewer.id}`, { role: 'member' }), 200);
    st(await s.rest('PUT', `/api/projects/${id}/members/${member.id}`, { role: 'boss' }), 400);
    st(await s.rest('PUT', `/api/projects/${id}/members/nosuchuser0`, { role: 'member' }), 404);
    st(await s.rest('PUT', `/api/projects/nosuchproject/members/${member.id}`, { role: 'member' }), 404);

    // A plain member who is not an owner cannot manage access; the owner can.
    st(
      await s.rest(
        'PATCH',
        `/api/projects/${id}/access`,
        { visibility: 'restricted' },
        { headers: bearer(member.token) },
      ),
      403,
    );
    st(
      await s.rest(
        'PUT',
        `/api/projects/${id}/members/${outsider.id}`,
        { role: 'member' },
        { headers: bearer(member.token) },
      ),
      403,
    );
    st(
      await s.rest(
        'PATCH',
        `/api/projects/${id}/access`,
        { visibility: 'restricted' },
        { headers: bearer(owner.token) },
      ),
      200,
    );
    st(await s.rest('GET', `/api/projects/${id}/access`, undefined, { headers: bearer(owner.token) }), 200);

    // Restricted: a non-member does not see the project at all (404, not 403); a member does.
    st(await s.rest('GET', `/api/projects/${id}`, undefined, { headers: bearer(outsider.token) }), 404);
    st(await s.rest('GET', `/api/projects/${id}/access`, undefined, { headers: bearer(outsider.token) }), 404);
    st(await s.rest('GET', `/api/projects/${id}/counts`, undefined, { headers: bearer(outsider.token) }), 404);
    st(await s.rest('GET', `/api/projects/${id}`, undefined, { headers: bearer(member.token) }), 200);
    const hidden = st(await s.rest('GET', '/api/projects', undefined, { headers: bearer(outsider.token) }), 200);
    s.record(
      'projects the outsider sees',
      (hidden.body as { name: string }[]).map((p) => p.name),
    );
    // A viewer who is a member reads but cannot write.
    st(await s.rest('GET', `/api/projects/${id}`, undefined, { headers: bearer(viewer.token) }), 200);
    st(await s.rest('PATCH', `/api/projects/${id}`, { description: 'nope' }, { headers: bearer(viewer.token) }), 403);
    st(await s.rest('POST', '/api/projects', { name: 'Viewer Project' }, { headers: bearer(viewer.token) }), 403);

    // The last active owner cannot be removed from a restricted project.
    const me = st(await s.rest('GET', '/api/auth/me'), 200).body as { user: { id: string } };
    st(await s.rest('DELETE', `/api/projects/${id}/members/${owner.id}`), 200);
    st(await s.rest('DELETE', `/api/projects/${id}/members/${me.user.id}`), 409);
    st(await s.rest('DELETE', `/api/projects/${id}/members/${member.id}`), 200);
    st(await s.rest('DELETE', `/api/projects/${id}/members/${member.id}`), 404);
    st(await s.rest('DELETE', `/api/projects/${id}/members/nosuchuser0`), 404);
    st(await s.rest('GET', `/api/projects/${id}`, undefined, { headers: bearer(member.token) }), 404);
    st(await s.rest('PATCH', `/api/projects/${id}/access`, { visibility: 'open' }), 200);
    st(await s.rest('GET', `/api/projects/${id}`, undefined, { headers: bearer(outsider.token) }), 200);
    st(await s.rest('GET', `/api/projects/${id}/access`), 200);
    s.db(['project_members', 'projects']);
  },
);

parity(
  target,
  [
    'GET /api/projects/:id/counts',
    'GET /api/projects/:id/trash',
    'GET /api/projects/:id/handoffs',
    'GET /api/projects/:id/relations',
    'GET /api/projects/:id/flaky-tests',
    'GET /api/projects/:id/mentionables',
    'GET /api/projects/:id/activity',
  ],
  'project lists counts trash handoffs relations flaky mentionables activity',
  async (s) => {
    const id = await mkProject(s, 'Lists Project');
    // Empty project first.
    for (const p of ['counts', 'trash', 'handoffs', 'relations', 'flaky-tests', 'mentionables']) {
      st(await s.rest('GET', `/api/projects/${id}/${p}`), 200);
    }
    const mk = async (title: string, extra: Record<string, unknown> = {}) =>
      idOf(st(await s.rest('POST', '/api/tasks', { projectId: id, title, ...extra }), 201));
    const a = await mk('List task A', { subtasks: [{ title: 'step one' }, { title: 'step two' }] });
    const b = await mk('List task B');
    const c = await mk('List task C');
    const d = await mk('List task D');
    st(await s.rest('POST', `/api/tasks/${a}/relations`, { kind: 'relates', targets: [b] }), 200);
    st(await s.rest('POST', `/api/tasks/${c}/relations`, { kind: 'duplicates', targets: [d] }), 200);
    // A handoff: finishing a task with a summary.
    st(
      await s.rest('PATCH', `/api/tasks/${b}`, {
        status: 'done',
        summary: { changed: 'did it', files: ['a.ts'], remaining: 'nothing' },
      }),
      200,
    );
    // Trash: a deleted task and a deleted subtask of a live task.
    st(await s.rest('DELETE', `/api/tasks/${d}`), 204);
    // Flaky test: a failed run and then a pass on retry.
    st(
      await s.rest('POST', `/api/tasks/${a}/checks`, {
        kind: 'test',
        status: 'passed',
        command: 'vitest',
        retriedPass: [{ file: 'a.test.ts', name: 'is flaky' }],
      }),
      201,
    );

    for (const p of ['counts', 'trash', 'handoffs', 'relations', 'flaky-tests', 'mentionables']) {
      st(await s.rest('GET', `/api/projects/${id}/${p}`), 200);
    }
    st(await s.rest('GET', `/api/projects/${id}/handoffs?limit=1`), 200);
    st(await s.rest('GET', `/api/projects/${id}/handoffs?limit=0`), 400);
    st(await s.rest('GET', `/api/projects/${id}/handoffs?limit=21`), 400);
    st(await s.rest('GET', `/api/projects/${id}/flaky-tests?limit=1`), 200);
    st(await s.rest('GET', `/api/projects/${id}/flaky-tests?limit=0`), 400);
    for (const p of ['counts', 'trash', 'handoffs', 'relations', 'flaky-tests', 'mentionables', 'activity']) {
      st(await s.rest('GET', `/api/projects/nosuchproject/${p}`), 404);
    }

    // Activity: ties inside one millisecond have no defined order, so the page is recorded sorted.
    const all = st(await s.target.rest('GET', `/api/projects/${id}/activity`), 200);
    const rows = all.body as { id: string; type: string }[];
    s.record('activity types', rows.map((r) => r.type).sort());
    st(await s.rest('GET', `/api/projects/${id}/activity?limit=2`), 200);
    const oldest = rows[rows.length - 1]?.id ?? '';
    const older = st(await s.target.rest('GET', `/api/projects/${id}/activity?before=${oldest}`), 200);
    s.record('activity before the oldest', older.body);
    st(await s.rest('GET', `/api/projects/${id}/activity?limit=0`), 400);
    st(await s.rest('GET', `/api/projects/${id}/activity?before=nosuchactivity`), 400);
    s.db(['task_relations', 'activity']);
  },
  { unordered: ['items'] },
);

parity(
  target,
  ['GET /api/projects/:id/questions', 'GET /api/projects/:id/messages'],
  'project questions and messages lists',
  async (s) => {
    const id = await mkProject(s, 'Qm Project');
    const task = idOf(st(await s.rest('POST', '/api/tasks', { projectId: id, title: 'Question task' }), 201));
    st(await s.rest('GET', `/api/projects/${id}/questions`), 200);
    st(await s.rest('GET', `/api/projects/${id}/messages`), 200);
    // The register answer carries a random agent secret (also inside its text): only the id is recorded.
    const reg = await s.target.tool('register_agent', {
      name: 'parity-qm',
      project: 'Qm Project',
      protocolVersion: 57,
    });
    const agentId = reg.structuredContent?.agentId as string;
    s.record('registered agent', { agentId });
    await s.tool('ask_human', { agentId, taskId: task, question: 'Which colour?', options: ['red', 'blue'] });
    st(await s.rest('POST', '/api/messages', { projectId: id, text: 'hello board' }), 201);
    st(await s.rest('POST', '/api/messages', { projectId: id, text: 'second' }), 201);
    st(await s.rest('GET', `/api/projects/${id}/questions`), 200);
    st(await s.rest('GET', `/api/projects/${id}/questions?status=open`), 200);
    st(await s.rest('GET', `/api/projects/${id}/questions?status=answered`), 200);
    st(await s.rest('GET', `/api/projects/${id}/questions?status=bogus`), 400);
    st(await s.rest('GET', `/api/projects/${id}/messages`), 200);
    st(await s.rest('GET', `/api/projects/${id}/messages?limit=1`), 200);
    st(await s.rest('GET', `/api/projects/${id}/messages?limit=0`), 400);
    st(await s.rest('GET', `/api/projects/${id}/messages?limit=201`), 400);
    st(await s.rest('GET', '/api/projects/nosuchproject/questions'), 404);
    st(await s.rest('GET', '/api/projects/nosuchproject/messages'), 404);
  },
);

parity(target, ['POST /api/projects/:id/webhooks'], 'webhook url policy refuses private addresses', async (s) => {
  const id = await mkProject(s, 'Webhook Policy Project');
  for (const url of ['http://127.0.0.1:9/hook', 'http://localhost/hook', 'http://10.1.2.3/hook', 'http://[::1]/hook']) {
    st(await s.rest('POST', `/api/projects/${id}/webhooks`, { name: 'Private', url, events: ['task.created'] }), 400);
  }
  st(await s.rest('GET', `/api/projects/${id}/webhooks`), 200);
});

parity(target, ['DELETE /api/projects/:id'], 'project delete only when empty', async (s) => {
  const full = await mkProject(s, 'Delete With Task');
  st(await s.rest('POST', '/api/tasks', { projectId: full, title: 'Keeps the project' }), 201);
  const noted = await mkProject(s, 'Delete With Notes');
  st(await s.rest('PUT', `/api/projects/${noted}/notes`, { text: 'keep me' }), 200);
  const empty = await mkProject(s, 'Delete Empty');
  const trashed = await mkProject(s, 'Delete Trashed Only');
  const task = idOf(st(await s.rest('POST', '/api/tasks', { projectId: trashed, title: 'Trashed' }), 201));
  st(await s.rest('DELETE', `/api/tasks/${task}`), 204);

  st(await s.rest('DELETE', '/api/projects/nosuchproject'), 404);
  st(await s.rest('DELETE', `/api/projects/${empty}`, undefined, { headers: { 'x-awm-agent-id': 'someagent' } }), 403);
  const member = await mkUser(s, 'Delete Member', 'member');
  st(await s.rest('DELETE', `/api/projects/${empty}`, undefined, { headers: bearer(member.token) }), 403);
  st(await s.rest('DELETE', `/api/projects/${full}`), 409);
  st(await s.rest('DELETE', `/api/projects/${noted}`), 409);
  st(await s.rest('DELETE', `/api/projects/${empty}`), 204);
  st(await s.rest('DELETE', `/api/projects/${trashed}`), 204);
  st(await s.rest('GET', `/api/projects/${empty}`), 404);
  // Only this scenario's names: the other scenarios' projects share the server.
  const left = st(await s.target.rest('GET', '/api/projects'), 200).body as { name: string }[];
  s.record(
    'projects left',
    left.map((p) => p.name).filter((n) => n.startsWith('Delete')),
  );
});
