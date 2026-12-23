import { CommentSchema, CriterionSchema, SubtaskSchema, TaskDetailSchema } from '@awm/shared';
import { parity, type Scenario, useTarget } from './scenario.js';

// Objects keyed by an id (subtaskActualMinutes, activity positions) are not normalised: mask them.
const V = { volatile: ['subtaskActualMinutes', 'positions'] };
const target = useTarget();
const AGENT = 'x-awm-agent-id';

const id = (r: { body: unknown }) => (r.body as { id: string }).id;
const project = async (s: Scenario, name: string, extra: Record<string, unknown> = {}) =>
  id(await s.rest('POST', '/api/projects', { name, ...extra }));
const task = async (s: Scenario, projectId: string, title: string, extra: Record<string, unknown> = {}) =>
  id(await s.rest('POST', '/api/tasks', { projectId, title, ...extra }, { schema: TaskDetailSchema }));
const agent = async (s: Scenario, name: string, projectName: string) =>
  (
    (await s.rest('POST', '/api/agents/register', { name, project: projectName, protocolVersion: 59 })).body as {
      agentId: string;
    }
  ).agentId;
const detail = async (s: Scenario, t: string) =>
  (await s.rest('GET', `/api/tasks/${t}`)).body as {
    subtasks: { id: string }[];
    criteria: { id: string }[];
  };

parity(
  target,
  [
    'POST /api/tasks/:id/subtasks',
    'PATCH /api/subtasks/:id',
    'POST /api/subtasks/:id/move',
    'DELETE /api/subtasks/:id',
    'POST /api/subtasks/:id/restore',
    'PUT /api/tasks/:id/subtasks/sync',
  ],
  'subtasks add update move delete restore sync',
  async (s) => {
    const p = await project(s, 'rb-subtasks');
    const t = await task(s, p, 'With steps');
    const added = await s.rest('POST', `/api/tasks/${t}/subtasks`, {
      titles: ['one', { title: 'two', estimate: 'L', model: 'haiku' }, 'three'],
    });
    const subs = (added.body as { subtasks?: { id: string }[] }).subtasks ?? [];
    const [a, b, c] = (subs.length ? subs : (await detail(s, t)).subtasks).map((x) => x.id);
    await s.rest('POST', `/api/tasks/${t}/subtasks`, { titles: [] }); // 400
    await s.rest('POST', `/api/tasks/${t}/subtasks`, { titles: [{ title: 'x', model: 'gpt' }] }); // 400
    await s.rest('POST', '/api/tasks/doesnotexist1/subtasks', { titles: ['x'] }); // 404
    await s.rest('PATCH', `/api/subtasks/${a}`, { status: 'in_progress', notes: 'working' }, { schema: SubtaskSchema });
    await s.rest('PATCH', `/api/subtasks/${a}`, { title: 'one renamed', files: ['f.ts'], commits: ['abcdef1'] });
    await s.rest('PATCH', `/api/subtasks/${a}`, { estimate: 'XL', model: null });
    await s.rest('PATCH', `/api/subtasks/${a}`, { status: 'done' });
    await s.rest('PATCH', `/api/subtasks/${a}`, { effort: { seconds: 5, inputTokens: 1, outputTokens: 2 } });
    await s.rest('PATCH', `/api/subtasks/${a}`, { title: '' }); // 400
    await s.rest('PATCH', `/api/subtasks/${a}`, { status: 'in_review' }); // 400
    await s.rest('PATCH', `/api/subtasks/${a}`, { estimate: 'huge' }); // 400
    await s.rest('PATCH', '/api/subtasks/doesnotexist1', { status: 'done' }); // 404
    await s.rest('POST', `/api/subtasks/${c}/move`, { beforeId: a });
    await s.rest('POST', `/api/subtasks/${a}/move`, { beforeId: null });
    await s.rest('POST', `/api/subtasks/${a}/move`, { beforeId: 'unknownsub1' }); // stale: append
    await s.rest('POST', '/api/subtasks/doesnotexist1/move', {}); // 404
    await detail(s, t);
    await s.rest('DELETE', `/api/subtasks/${b}`);
    await s.rest('DELETE', `/api/subtasks/${b}`); // 404
    await s.rest('DELETE', '/api/subtasks/doesnotexist1'); // 404
    await s.rest('PATCH', `/api/subtasks/${b}`, { status: 'done' }); // 404 deleted
    await s.rest('GET', `/api/tasks/${t}`);
    await s.rest('POST', `/api/subtasks/${b}/restore`);
    await s.rest('POST', `/api/subtasks/${b}/restore`); // 409 not deleted
    await s.rest('POST', '/api/subtasks/doesnotexist1/restore'); // 404
    // sync
    await s.rest('PUT', `/api/tasks/${t}/subtasks/sync`, {
      items: [
        { title: 'one renamed', status: 'done' },
        { title: 'fresh', status: 'in_progress', model: 'opus' },
      ],
    });
    await s.rest('PUT', `/api/tasks/${t}/subtasks/sync`, { items: [{ title: 'only', status: 'todo' }], prune: true });
    await s.rest('PUT', `/api/tasks/${t}/subtasks/sync`, { items: [{ title: 'x', status: 'weird' }] }); // 400
    await s.rest('PUT', `/api/tasks/${t}/subtasks/sync`, {}); // 400
    await s.rest('PUT', '/api/tasks/doesnotexist1/subtasks/sync', { items: [] }); // 404
    // a done task: subtask changes
    await s.rest('PATCH', `/api/tasks/${t}`, { status: 'done' });
    await s.rest('POST', `/api/tasks/${t}/subtasks`, { titles: ['late'] });
    // a deleted task: its subtasks are hidden
    const d = await task(s, p, 'Deleted parent', { subtasks: ['gone'] });
    const gone = (await detail(s, d)).subtasks[0]?.id;
    await s.rest('DELETE', `/api/tasks/${d}`);
    await s.rest('PATCH', `/api/subtasks/${gone}`, { status: 'done' }); // 404
    await s.rest('POST', `/api/tasks/${d}/subtasks`, { titles: ['x'] }); // 404
    s.db(['subtasks', 'activity', 'tasks']);
  },
  V,
);

parity(
  target,
  [
    'POST /api/tasks/:id/criteria',
    'PATCH /api/criteria/:id',
    'POST /api/criteria/:id/move',
    'DELETE /api/criteria/:id',
  ],
  'acceptance criteria add tick move delete',
  async (s) => {
    const p = await project(s, 'rb-criteria');
    const t = await task(s, p, 'Criteria', { criteria: ['first'] });
    const added = await s.rest('POST', `/api/tasks/${t}/criteria`, { texts: ['second', 'third'] });
    void added;
    const [a, b, c] = (await detail(s, t)).criteria.map((x) => x.id);
    await s.rest('POST', `/api/tasks/${t}/criteria`, { texts: [] }); // 400
    await s.rest('POST', `/api/tasks/${t}/criteria`, { texts: ['  '] }); // 400
    await s.rest('POST', '/api/tasks/doesnotexist1/criteria', { texts: ['x'] }); // 404
    await s.rest('PATCH', `/api/criteria/${a}`, { done: true }, { schema: CriterionSchema });
    await s.rest('PATCH', `/api/criteria/${a}`, { text: 'first edited' });
    await s.rest('PATCH', `/api/criteria/${a}`, { done: false, text: 'again' });
    await s.rest('PATCH', `/api/criteria/${a}`, {}); // 400
    await s.rest('PATCH', '/api/criteria/doesnotexist1', { done: true }); // 404
    await s.rest('POST', `/api/criteria/${c}/move`, { beforeId: a });
    await s.rest('POST', `/api/criteria/${a}/move`, { beforeId: null });
    await s.rest('POST', `/api/criteria/${b}/move`, { beforeId: 'unknowncrit1' });
    await s.rest('POST', '/api/criteria/doesnotexist1/move', {}); // 404
    await detail(s, t);
    await s.rest('DELETE', `/api/criteria/${b}`);
    await s.rest('DELETE', `/api/criteria/${b}`); // 404
    await s.rest('DELETE', '/api/criteria/doesnotexist1'); // 404
  },
  V,
);

parity(
  target,
  [
    'GET /api/tasks/:id/comments',
    'POST /api/tasks/:id/comments',
    'PATCH /api/comments/:id',
    'DELETE /api/comments/:id',
    'POST /api/comments/:id/reactions',
    'GET /api/projects/:id/mentionables',
  ],
  'comments add edit delete and reactions',
  async (s) => {
    const p = await project(s, 'rb-comments');
    const ag = await agent(s, 'rb-comment-agent', 'rb-comments');
    const t = await task(s, p, 'Discussed');
    const c1 = await s.rest('POST', `/api/tasks/${t}/comments`, { body: 'hello **world**' }, { schema: CommentSchema });
    const c1id = id(c1);
    const c2 = await s.rest(
      'POST',
      `/api/tasks/${t}/comments`,
      { body: 'agent says hi', parentCommentId: c1id },
      { headers: { [AGENT]: ag } },
    );
    const c2id = id(c2);
    await s.rest('POST', `/api/tasks/${t}/comments`, { body: 'reply to reply', parentCommentId: c2id }); // 400/409
    await s.rest('POST', `/api/tasks/${t}/comments`, { body: 'orphan reply', parentCommentId: 'unknowncmt1' }); // 404
    await s.rest('POST', `/api/tasks/${t}/comments`, { body: '' }); // 400
    await s.rest('POST', `/api/tasks/${t}/comments`, {}); // 400
    await s.rest('POST', '/api/tasks/doesnotexist1/comments', { body: 'x' }); // 404
    await s.rest('GET', `/api/tasks/${t}/comments`);
    await s.rest('GET', `/api/tasks/${t}/comments?limit=1`);
    await s.rest('GET', `/api/tasks/${t}/comments?limit=0`); // 400
    await s.rest('GET', '/api/tasks/doesnotexist1/comments'); // 404
    await s.rest('PATCH', `/api/comments/${c1id}`, { body: 'edited by the human' });
    await s.rest('PATCH', `/api/comments/${c1id}`, { body: 'edited by agent' }, { headers: { [AGENT]: ag } }); // 409 not author
    await s.rest('PATCH', `/api/comments/${c1id}`, { body: '' }); // 400
    await s.rest('PATCH', '/api/comments/doesnotexist1', { body: 'x' }); // 404
    await s.rest('POST', `/api/comments/${c1id}/reactions`, { emoji: '👍' });
    await s.rest('POST', `/api/comments/${c1id}/reactions`, { emoji: '👍' }); // toggles off
    await s.rest('POST', `/api/comments/${c1id}/reactions`, { emoji: '✅' }, { headers: { [AGENT]: ag } });
    await s.rest('POST', `/api/comments/${c1id}/reactions`, { emoji: 'not-an-emoji' }); // 400
    await s.rest('POST', '/api/comments/doesnotexist1/reactions', { emoji: '👍' }); // 404
    await s.rest('GET', `/api/tasks/${t}/comments`);
    await s.rest('GET', `/api/projects/${p}/mentionables`);
    await s.rest('GET', '/api/projects/unknownproject/mentionables'); // 404
    await s.rest('DELETE', `/api/comments/${c2id}`, undefined, { headers: { [AGENT]: ag } });
    await s.rest('DELETE', `/api/comments/${c2id}`); // already deleted
    await s.rest('DELETE', `/api/comments/${c1id}`, undefined, { headers: { [AGENT]: ag } }); // 409 not author
    await s.rest('DELETE', `/api/comments/${c1id}`);
    await s.rest('PATCH', `/api/comments/${c1id}`, { body: 'after delete' }); // 409
    await s.rest('POST', `/api/comments/${c1id}/reactions`, { emoji: '👍' }); // 409 deleted
    await s.rest('DELETE', '/api/comments/doesnotexist1'); // 404
    await s.rest('GET', `/api/tasks/${t}/comments`);
  },
  V,
);

parity(
  target,
  [
    'POST /api/tasks/:id/notes',
    'GET /api/tasks/:id/note-versions',
    'GET /api/tasks/:id/note-entries',
    'GET /api/tasks/:id/activity',
  ],
  'notes entries versions and activity feed',
  async (s) => {
    const p = await project(s, 'rb-notes');
    const t = await task(s, p, 'Noted', { subtasks: ['st'] });
    const sub = (await detail(s, t)).subtasks[0]?.id;
    await s.rest('POST', `/api/tasks/${t}/notes`, { text: 'first note' });
    await s.rest('POST', `/api/tasks/${t}/notes`, { text: 'second note' });
    await s.rest('POST', `/api/tasks/${t}/notes`, { text: 'sub note', subtaskId: sub });
    await s.rest('POST', `/api/tasks/${t}/notes`, { text: '' }); // 400
    await s.rest('POST', `/api/tasks/${t}/notes`, { text: 'x', subtaskId: 'unknownsub1' }); // 404
    await s.rest('POST', '/api/tasks/doesnotexist1/notes', { text: 'x' }); // 404
    await s.rest('PATCH', `/api/tasks/${t}`, { notes: 'replaced once' });
    await s.rest('PATCH', `/api/tasks/${t}`, { notes: 'replaced twice' });
    await s.rest('PATCH', `/api/subtasks/${sub}`, { notes: 'sub v1' });
    await s.rest('PATCH', `/api/subtasks/${sub}`, { notes: 'sub v2' });
    await s.rest('GET', `/api/tasks/${t}/note-versions`);
    await s.rest('GET', `/api/tasks/${t}/note-versions?subtaskId=${sub}`);
    await s.rest('GET', '/api/tasks/doesnotexist1/note-versions'); // 404
    await s.rest('GET', `/api/tasks/${t}/note-entries`);
    await s.rest('GET', `/api/tasks/${t}/note-entries?limit=1`);
    await s.rest('GET', `/api/tasks/${t}/note-entries?subtaskId=${sub}`);
    await s.rest('GET', `/api/tasks/${t}/note-entries?limit=0`); // 400
    await s.rest('GET', '/api/tasks/doesnotexist1/note-entries'); // 404
    await s.rest('GET', `/api/tasks/${t}/activity`);
    await s.rest('GET', `/api/tasks/${t}/activity?limit=2`);
    await s.rest('GET', `/api/tasks/${t}/activity?limit=0`); // 400
    await s.rest('GET', `/api/tasks/${t}/activity?before=garbage`);
    await s.rest('GET', '/api/tasks/doesnotexist1/activity'); // 404
  },
  V,
);

parity(
  target,
  [
    'GET /api/tasks/:id/documents',
    'POST /api/tasks/:id/documents',
    'GET /api/documents/:id',
    'GET /api/documents/:id/versions',
    'DELETE /api/documents/:id',
  ],
  'documents attach versions raw and delete',
  async (s) => {
    const p = await project(s, 'rb-docs');
    const t = await task(s, p, 'Documented', { subtasks: ['st'] });
    const sub = (await detail(s, t)).subtasks[0]?.id;
    const d1 = await s.rest('POST', `/api/tasks/${t}/documents`, { name: 'plan.md', content: '# Plan\n\nv1' });
    const docId = id(d1);
    await s.rest('POST', `/api/tasks/${t}/documents`, { name: 'plan.md', content: '# Plan\n\nv1' }); // 200 unchanged
    await s.rest('POST', `/api/tasks/${t}/documents`, { name: 'plan.md', content: '# Plan\n\nv2' }); // v2
    const sd = await s.rest('POST', `/api/tasks/${t}/documents`, {
      name: 'step.md',
      content: 'step doc',
      subtaskId: sub,
    });
    await s.rest('POST', `/api/tasks/${t}/documents`, { name: 'bad/name', content: 'x' }); // 400
    await s.rest('POST', `/api/tasks/${t}/documents`, { name: 'empty.md', content: '' }); // 400
    await s.rest('POST', `/api/tasks/${t}/documents`, { name: 'x.md', content: 'x', subtaskId: 'unknownsub1' }); // 404
    await s.rest('POST', '/api/tasks/doesnotexist1/documents', { name: 'x.md', content: 'x' }); // 404
    await s.rest('GET', `/api/tasks/${t}/documents`);
    await s.rest('GET', `/api/tasks/${t}/documents?subtaskId=${sub}`);
    await s.rest('GET', '/api/tasks/doesnotexist1/documents'); // 404
    await s.rest('GET', `/api/documents/${docId}`);
    await s.rest('GET', `/api/documents/${docId}?version=1`);
    await s.rest('GET', `/api/documents/${docId}?version=99`); // 404
    await s.rest('GET', `/api/documents/${docId}?version=zero`); // 400
    const raw = await s.rest('GET', `/api/documents/${docId}?raw=1`);
    s.record('raw headers', {
      type: raw.headers.get('content-type'),
      disposition: raw.headers.get('content-disposition'),
    });
    await s.rest('GET', '/api/documents/doesnotexist1'); // 404
    await s.rest('GET', `/api/documents/${docId}/versions`);
    await s.rest('GET', '/api/documents/doesnotexist1/versions'); // 404 or []
    await s.rest('DELETE', `/api/documents/${id(sd)}`);
    await s.rest('DELETE', `/api/documents/${id(sd)}`); // 404
    await s.rest('DELETE', '/api/documents/doesnotexist1'); // 404
    await s.rest('GET', `/api/tasks/${t}/documents`);
  },
  V,
);

parity(
  target,
  [
    'POST /api/tasks/:id/checks',
    'GET /api/tasks/:id/checks',
    'GET /api/projects/:id/flaky-tests',
    'POST /api/tasks/:id/gate-check',
    'POST /api/tasks/:id/review-record',
  ],
  'task checks gate check and review record',
  async (s) => {
    const p = await project(s, 'rb-checks');
    const ag = await agent(s, 'rb-check-agent', 'rb-checks');
    const t = await task(s, p, 'Checked', { subtasks: ['st'] });
    const sub = (await detail(s, t)).subtasks[0]?.id;
    await s.rest(
      'POST',
      `/api/tasks/${t}/checks`,
      { kind: 'test', status: 'passed', command: 'pnpm test', total: 3 },
      { headers: { [AGENT]: ag } },
    );
    await s.rest('POST', `/api/tasks/${t}/checks`, {
      kind: 'test',
      status: 'failed',
      command: 'pnpm test',
      total: 3,
      failures: [{ name: 'a > b', message: 'boom' }],
      subtaskId: sub,
    });
    await s.rest('POST', `/api/tasks/${t}/checks`, { kind: 'lint', status: 'passed', command: 'pnpm lint' });
    await s.rest('POST', `/api/tasks/${t}/checks`, { kind: 'nope', status: 'passed', command: 'x' }); // 400
    await s.rest('POST', `/api/tasks/${t}/checks`, { kind: 'test', status: 'passed', command: '' }); // 400
    await s.rest('POST', `/api/tasks/${t}/checks`, {
      kind: 'test',
      status: 'passed',
      command: 'x',
      subtaskId: 'unknownsub1',
    }); // 404
    await s.rest('POST', '/api/tasks/doesnotexist1/checks', { kind: 'test', status: 'passed', command: 'x' }); // 404
    await s.rest('GET', `/api/tasks/${t}/checks`);
    await s.rest('GET', '/api/tasks/doesnotexist1/checks'); // 404
    await s.rest('GET', `/api/projects/${p}/flaky-tests`);
    await s.rest('GET', '/api/projects/unknownproject/flaky-tests'); // 404
    const sha = 'a'.repeat(40);
    const gate = {
      step: 'manual',
      sha,
      base: 'origin/main',
      dirty: false,
      mode: 'warn',
      results: [{ gate: 'size', status: 'pass', detail: 'ok' }],
    };
    await s.rest('POST', `/api/tasks/${t}/gate-check`, gate);
    await s.rest('POST', `/api/tasks/${t}/gate-check`, gate); // unchanged
    await s.rest('POST', `/api/tasks/${t}/gate-check`, { ...gate, subtaskId: sub });
    await s.rest('POST', `/api/tasks/${t}/gate-check`, { ...gate, subtaskId: 'unknownsub1' }); // 404
    await s.rest('POST', `/api/tasks/${t}/gate-check`, { ...gate, sha: 'short' }); // 400
    await s.rest('POST', `/api/tasks/${t}/gate-check`, {}); // 400
    await s.rest('POST', '/api/tasks/doesnotexist1/gate-check', gate); // 404
    const review = {
      sha,
      dirty: false,
      verdict: 'pass',
      focus: 'any',
      model: 'opus',
      level: 'low',
      counts: { confirmed: 0, uncertain: 0, rejected: 0, filed: 0 },
      maxSeverity: 'none',
    };
    await s.rest('POST', `/api/tasks/${t}/review-record`, review);
    await s.rest('POST', `/api/tasks/${t}/review-record`, {
      ...review,
      counts: { confirmed: 1, uncertain: 0, rejected: 0, filed: 0 },
    });
    await s.rest('POST', `/api/tasks/${t}/review-record`, { ...review, model: 'gpt' }); // 400
    await s.rest('POST', `/api/tasks/${t}/review-record`, {}); // 400
    await s.rest('POST', '/api/tasks/doesnotexist1/review-record', review); // 404
    await s.rest('GET', `/api/tasks/${t}`);
  },
  V,
);

parity(
  target,
  [
    'GET /api/tasks/:id/handoff-feedback',
    'PUT /api/tasks/:id/handoff-feedback',
    'DELETE /api/tasks/:id/handoff-feedback',
    'GET /api/tasks/:id/handoffs',
  ],
  'handoff feedback rate and clear',
  async (s) => {
    const p = await project(s, 'rb-feedback');
    const t = await task(s, p, 'Handed off');
    await s.rest('GET', `/api/tasks/${t}/handoff-feedback`); // 409 no handoff
    await s.rest('PUT', `/api/tasks/${t}/handoff-feedback`, { kind: 'up' }); // 409
    await s.rest('PATCH', `/api/tasks/${t}`, { summary: { changed: 'c', files: [], remaining: 'r' } });
    await s.rest('GET', `/api/tasks/${t}/handoff-feedback`);
    await s.rest('PUT', `/api/tasks/${t}/handoff-feedback`, {
      kind: 'down',
      reason: 'unclear',
      comment: 'missing tests',
    });
    await s.rest('PUT', `/api/tasks/${t}/handoff-feedback`, { kind: 'up' });
    await s.rest('PUT', `/api/tasks/${t}/handoff-feedback`, { kind: 'sideways' }); // 400
    await s.rest('PUT', `/api/tasks/${t}/handoff-feedback`, { kind: 'down', reason: 'bogus' }); // 400
    await s.rest('GET', `/api/tasks/${t}/handoff-feedback`);
    await s.rest('GET', `/api/tasks/${t}/handoffs`);
    await s.rest('DELETE', `/api/tasks/${t}/handoff-feedback`);
    await s.rest('DELETE', `/api/tasks/${t}/handoff-feedback`);
    await s.rest('GET', '/api/tasks/doesnotexist1/handoff-feedback'); // 404
    await s.rest('PUT', '/api/tasks/doesnotexist1/handoff-feedback', { kind: 'up' }); // 404
    await s.rest('DELETE', '/api/tasks/doesnotexist1/handoff-feedback'); // 404
  },
  V,
);

parity(
  target,
  [
    'GET /api/tasks/:id/watchers',
    'PUT /api/tasks/:id/watch',
    'DELETE /api/tasks/:id/watch',
    'GET /api/tasks/:id/trace',
    'GET /api/tasks/:id/worker-runs',
  ],
  'watchers trace and worker runs of a task',
  async (s) => {
    const p = await project(s, 'rb-watchers');
    const t = await task(s, p, 'Watched', { subtasks: ['a'] });
    await s.rest('GET', `/api/tasks/${t}/watchers`);
    await s.rest('PUT', `/api/tasks/${t}/watch`); // 409 anonymous
    await s.rest('DELETE', `/api/tasks/${t}/watch`); // 409 anonymous
    await s.rest('GET', '/api/tasks/doesnotexist1/watchers'); // 404
    await s.rest('PUT', '/api/tasks/doesnotexist1/watch'); // 404
    await s.rest('GET', `/api/tasks/${t}/trace`);
    await s.rest('GET', '/api/tasks/doesnotexist1/trace'); // 404
    await s.rest('GET', `/api/tasks/${t}/worker-runs`);
    await s.rest('GET', '/api/tasks/doesnotexist1/worker-runs'); // 404
  },
  V,
);

parity(
  target,
  [
    'GET /api/tasks/:id/paths',
    'POST /api/tasks/:id/paths',
    'DELETE /api/tasks/:id/paths',
    'GET /api/projects/:id/paths',
  ],
  'path reservations reserve overlap release',
  async (s) => {
    const p = await project(s, 'rb-paths');
    const t1 = await task(s, p, 'Holder one');
    const t2 = await task(s, p, 'Holder two');
    await s.rest('POST', `/api/tasks/${t1}/paths`, { paths: ['src/a/**', 'README.md'] });
    await s.rest('POST', `/api/tasks/${t1}/paths`, { paths: ['src/a/**'] }); // idempotent
    // Only a holder with a live assignee warns.
    await s.tool('claim_task', { agentId: await agent(s, 'rb-paths-agent', 'rb-paths'), taskId: t1 });
    await s.rest('POST', `/api/tasks/${t2}/paths`, { paths: ['src/a/x.ts'] }); // overlap warning
    await s.rest('POST', `/api/tasks/${t2}/paths`, { paths: [] }); // 400
    await s.rest('POST', `/api/tasks/${t2}/paths`, { paths: ['/abs/path'] }); // 400?
    await s.rest('POST', `/api/tasks/${t2}/paths`, { paths: ['../escape'] }); // 400?
    await s.rest('POST', '/api/tasks/doesnotexist1/paths', { paths: ['a'] }); // 404
    await s.rest('GET', `/api/tasks/${t1}/paths`);
    await s.rest('GET', '/api/tasks/doesnotexist1/paths'); // 404
    await s.rest('GET', `/api/projects/${p}/paths`);
    await s.rest('GET', '/api/projects/unknownproject/paths'); // 404
    await s.rest('DELETE', `/api/tasks/${t1}/paths`, { paths: ['README.md'] });
    await s.rest('DELETE', `/api/tasks/${t1}/paths`, { paths: ['nothing/here'] });
    await s.rest('DELETE', `/api/tasks/${t2}/paths`);
    await s.rest('DELETE', '/api/tasks/doesnotexist1/paths'); // 404
    await s.rest('GET', `/api/projects/${p}/paths`);
    // Reservations clear when the task is done.
    await s.rest('PATCH', `/api/tasks/${t1}`, { status: 'done' });
    await s.rest('GET', `/api/projects/${p}/paths`);
  },
  V,
);

parity(
  target,
  [
    'GET /api/questions',
    'POST /api/questions/:id/answer',
    'POST /api/questions/:id/cancel',
    'GET /api/agents/:id/answers',
    'GET /api/projects/:id/questions',
    'mcp:ask_human',
  ],
  'questions ask answer cancel and list',
  async (s) => {
    const p = await project(s, 'rb-questions');
    const ag = await agent(s, 'rb-question-agent', 'rb-questions');
    const t = await task(s, p, 'Questioned');
    const ask = async (question: string, extra: Record<string, unknown> = {}) =>
      s.tool('ask_human', { agentId: ag, taskId: t, question, ...extra });
    const q1 = await ask('Which colour?', { options: ['red', 'blue'] });
    const q2 = await ask('Second question?');
    const q3 = await ask('Third question?');
    const qid = (r: any) => (r.structuredContent?.questionId ?? r.structuredContent?.id) as string;
    await s.rest('GET', `/api/projects/${p}/questions`);
    await s.rest('GET', `/api/projects/${p}/questions?status=open`);
    await s.rest('GET', `/api/projects/${p}/questions?status=bogus`); // 400
    await s.rest('GET', '/api/projects/unknownproject/questions'); // 404
    await s.rest('GET', '/api/questions');
    await s.rest('GET', '/api/questions?status=open&limit=1');
    await s.rest('GET', '/api/questions?status=bogus'); // 400
    await s.rest('POST', `/api/questions/${qid(q1)}/answer`, { answer: 'blue' });
    await s.rest('POST', `/api/questions/${qid(q1)}/answer`, { answer: 'again' }); // 409
    await s.rest('POST', `/api/questions/${qid(q2)}/answer`, { answer: '' }); // 400
    await s.rest('POST', '/api/questions/doesnotexist1/answer', { answer: 'x' }); // 404
    await s.rest('POST', `/api/questions/${qid(q2)}/cancel`);
    await s.rest('POST', `/api/questions/${qid(q2)}/cancel`); // 409
    await s.rest('POST', `/api/questions/${qid(q3)}/cancel`, { reason: 'moot' });
    await s.rest('POST', '/api/questions/doesnotexist1/cancel'); // 404
    await s.rest('GET', `/api/projects/${p}/questions`);
    await s.rest('GET', `/api/agents/${ag}/answers`);
    await s.rest('GET', `/api/agents/${ag}/answers?since=2000-01-01T00:00:00Z`);
    // done leaves open questions open
    const q4 = await ask('Open at done?');
    await s.rest('PATCH', `/api/tasks/${t}`, { status: 'done' });
    await s.rest('GET', `/api/projects/${p}/questions`);
    void q4;
  },
  V,
);

parity(
  target,
  [
    'POST /api/messages',
    'POST /api/messages/:id/reactions',
    'GET /api/agents/:id/inbox',
    'POST /api/agents/:id/inbox/read',
  ],
  'messages post react inbox and mark read',
  async (s) => {
    const p = await project(s, 'rb-messages');
    const a1 = await agent(s, 'rb-msg-a1', 'rb-messages');
    const a2 = await agent(s, 'rb-msg-a2', 'rb-messages');
    const m1 = await s.rest('POST', '/api/messages', { projectId: p, text: 'broadcast from human' });
    const m2 = await s.rest('POST', '/api/messages', { projectId: p, text: 'direct to a1', toAgentId: a1 });
    await s.rest('POST', '/api/messages', { projectId: p, text: 'from a2' }, { headers: { [AGENT]: a2 } });
    await s.rest(
      'POST',
      '/api/messages',
      { projectId: p, text: 'a2 to a1', toAgentId: a1 },
      { headers: { [AGENT]: a2 } },
    );
    await s.rest('POST', '/api/messages', { projectId: p, text: '   ' }); // 400
    await s.rest('POST', '/api/messages', { text: 'no project' }); // 400
    await s.rest('POST', '/api/messages', { projectId: 'unknownproject', text: 'x' }); // 404
    await s.rest('POST', '/api/messages', { projectId: p, text: 'x', toAgentId: 'unknownagent1' }); // 404
    await s.rest('GET', `/api/projects/${p}/messages`);
    await s.rest('GET', `/api/agents/${a1}/inbox`);
    await s.rest('GET', '/api/agents/doesnotexist1/inbox'); // 404 or empty
    await s.rest('POST', `/api/messages/${id(m1)}/reactions`, { emoji: '👍' });
    await s.rest('POST', `/api/messages/${id(m1)}/reactions`, { emoji: '👍' });
    await s.rest('POST', `/api/messages/${id(m2)}/reactions`, { emoji: '👀' }, { headers: { [AGENT]: a1 } });
    await s.rest('POST', `/api/messages/${id(m1)}/reactions`, { emoji: 'zzz' }); // 400
    await s.rest('POST', '/api/messages/doesnotexist1/reactions', { emoji: '👍' }); // 404
    await s.rest('POST', `/api/agents/${a1}/inbox/read`, { upTo: id(m2) });
    await s.rest('GET', `/api/agents/${a1}/inbox`);
    await s.rest('POST', `/api/agents/${a1}/inbox/read`, { upTo: 'unknownmsg01' }); // 404
    await s.rest('POST', `/api/agents/${a1}/inbox/read`);
    await s.rest('POST', `/api/agents/${a1}/inbox/read`, { upTo: 5 }); // 400
    await s.rest('POST', '/api/agents/doesnotexist1/inbox/read'); // 404
    await s.rest('GET', `/api/agents/${a1}/inbox`);
  },
  V,
);
