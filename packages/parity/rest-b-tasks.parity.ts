import { ClaimTaskResultSchema, LinkTasksResultSchema, TaskDetailSchema } from '@awm/shared';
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
    (await s.rest('POST', '/api/agents/register', { name, project: projectName, protocolVersion: 52 })).body as {
      agentId: string;
    }
  ).agentId;

parity(
  target,
  [
    'POST /api/tasks',
    'GET /api/tasks/:id',
    'PATCH /api/tasks/:id',
    'DELETE /api/tasks/:id',
    'POST /api/tasks/:id/restore',
  ],
  'task create get patch delete restore',
  async (s) => {
    const p = await project(s, 'rb-task-crud');
    const t = await task(s, p, 'First task', {
      description: 'desc',
      priority: 'p1',
      subtasks: ['one', { title: 'two', estimate: 'S', model: 'sonnet' }],
      criteria: ['it works'],
      estimate: 'M',
      dueDate: '2030-01-31',
    });
    await s.rest('GET', `/api/tasks/${t}`, undefined, { schema: TaskDetailSchema });
    await s.rest('GET', `/api/tasks/${t}?activityLimit=1`);
    await s.rest('GET', `/api/tasks/${t}?activityLimit=0`);
    await s.rest('GET', `/api/tasks/${t}?activityLimit=999`); // 400
    await s.rest('PATCH', `/api/tasks/${t}`, { title: 'Renamed', notes: 'a note', priority: 'p0', description: null });
    await s.rest('PATCH', `/api/tasks/${t}`, { estimate: null, dueDate: null });
    await s.rest('PATCH', `/api/tasks/${t}`, {}); // empty patch
    await s.rest('PATCH', `/api/tasks/${t}`, { title: '' }); // 400
    await s.rest('PATCH', `/api/tasks/${t}`, { status: 'nope' }); // 400
    await s.rest('PATCH', `/api/tasks/${t}`, { dueDate: 'tomorrow' }); // 400
    await s.rest('PATCH', '/api/tasks/doesnotexist1', { title: 'x' }); // 404
    await s.rest('GET', '/api/tasks/doesnotexist1'); // 404
    await s.rest('POST', '/api/tasks', { projectId: p }); // 400
    await s.rest('POST', '/api/tasks', { projectId: 'unknownproject', title: 'x' }); // 404
    await s.rest('POST', '/api/tasks', { projectId: p, title: 'x', status: 'in_review' }); // 409 without the gate
    await s.rest('POST', '/api/tasks', { projectId: p, title: 'x', priority: 'p9' }); // 400
    await s.rest('POST', '/api/tasks', { projectId: p, title: 'x', template: 'nonexistent' });
    await s.rest('POST', '/api/tasks', { projectId: p, title: 'x', labels: ['nolabel'] });
    await s.rest('POST', '/api/tasks', { projectId: p, title: 'x', parentId: 'unknownparent' });
    await s.rest('POST', '/api/tasks', { projectId: p, title: 'x', blockedBy: ['unknowndep1'] });
    await s.rest('DELETE', `/api/tasks/${t}`);
    await s.rest('DELETE', `/api/tasks/${t}`); // 404 already deleted
    await s.rest('GET', `/api/tasks/${t}`); // 404 with restore hint
    await s.rest('GET', `/api/tasks/${t}?includeDeleted=true`);
    await s.rest('PATCH', `/api/tasks/${t}`, { title: 'while deleted' }); // 404
    await s.rest('POST', `/api/tasks/${t}/restore`);
    await s.rest('POST', `/api/tasks/${t}/restore`); // 409 not deleted
    await s.rest('POST', '/api/tasks/doesnotexist1/restore'); // 404
    await s.rest('DELETE', '/api/tasks/doesnotexist1'); // 404
    s.db(['tasks', 'subtasks', 'task_criteria', 'activity']);
  },
  V,
);

parity(
  target,
  ['GET /api/tasks/:id', 'PATCH /api/tasks/:id', 'POST /api/tasks'],
  'task keys resolve in any case',
  async (s) => {
    const p = await project(s, 'rb-task-keys');
    const t = await s.rest('POST', '/api/tasks', { projectId: p, title: 'Keyed' });
    const key = (t.body as { key: string }).key;
    await s.rest('GET', `/api/tasks/${key}`);
    await s.rest('GET', `/api/tasks/${key.toLowerCase()}`);
    await s.rest('PATCH', `/api/tasks/${key.toLowerCase()}`, { title: 'Keyed 2' });
    await s.rest('GET', '/api/tasks/ZZZ-999'); // 404
  },
  V,
);

parity(
  target,
  ['PATCH /api/tasks/:id', 'POST /api/tasks/:id/subtasks', 'PATCH /api/subtasks/:id'],
  'status rules todo in_progress done and promotion',
  async (s) => {
    const p = await project(s, 'rb-status-rules');
    const t = await task(s, p, 'Rules', { subtasks: ['a', 'b'] });
    const d = await s.rest('GET', `/api/tasks/${t}`);
    const [a, b] = (d.body as { subtasks: { id: string }[] }).subtasks;
    // A subtask change promotes a todo parent to in_progress.
    await s.rest('PATCH', `/api/subtasks/${a?.id}`, { status: 'in_progress' });
    await s.rest('GET', `/api/tasks/${t}`);
    // All subtasks done: no auto-complete.
    await s.rest('PATCH', `/api/subtasks/${a?.id}`, { status: 'done' });
    await s.rest('PATCH', `/api/subtasks/${b?.id}`, { status: 'done' });
    await s.rest('GET', `/api/tasks/${t}`);
    // done with open subtasks is allowed.
    const t2 = await task(s, p, 'Open subtasks', { subtasks: ['x'] });
    await s.rest('PATCH', `/api/tasks/${t2}`, { status: 'done' });
    // in_review needs the review gate.
    await s.rest('PATCH', `/api/tasks/${t}`, { status: 'in_review' }); // 409
    // archiving: only done tasks.
    await s.rest('PATCH', `/api/tasks/${t}`, { archived: true }); // 409 (not done)
    await s.rest('PATCH', `/api/tasks/${t2}`, { archived: true });
    await s.rest('GET', `/api/tasks/${t2}`);
    await s.rest('PATCH', `/api/tasks/${t2}`, { status: 'in_progress' }); // unarchives
    await s.rest('GET', `/api/tasks/${t2}`);
    await s.rest('PATCH', `/api/tasks/${t2}`, { status: 'blocked' });
    // in_review on a subtask is 400.
    await s.rest('PATCH', `/api/subtasks/${a?.id}`, { status: 'in_review' });
    // handoff summary + dod, any status.
    await s.rest('PATCH', `/api/tasks/${t}`, { summary: { changed: 'c', files: ['f.ts'], remaining: 'none' } });
    await s.rest('PATCH', `/api/tasks/${t}`, { status: 'done', dodConfirmed: ['unknowndod1'] });
    await s.rest('PATCH', `/api/tasks/${t}`, { status: 'done' });
    await s.rest('GET', `/api/tasks/${t}`);
    await s.rest('PATCH', `/api/tasks/${t}`, { summary: null });
  },
  V,
);

parity(
  target,
  ['PATCH /api/projects/:id', 'POST /api/tasks', 'PATCH /api/tasks/:id', 'POST /api/tasks/:id/return'],
  'review gate approve and send back',
  async (s) => {
    const p = await project(s, 'rb-review-gate');
    const pr = await s.rest('PATCH', `/api/projects/${p}`, { reviewRequired: true });
    const ag = await agent(s, 'rb-gate-agent', 'rb-review-gate');
    void pr;
    const t = await task(s, p, 'Gated');
    await s.rest('POST', `/api/tasks/${t}/claim`, undefined, { headers: { [AGENT]: ag } });
    // An agent can never set done with the gate; in_review is allowed.
    await s.rest('PATCH', `/api/tasks/${t}`, { status: 'done' }, { headers: { [AGENT]: ag } });
    await s.rest('PATCH', `/api/tasks/${t}`, { status: 'in_review' }, { headers: { [AGENT]: ag } });
    await s.rest('POST', `/api/tasks/${t}/claim`, undefined, { headers: { [AGENT]: ag } }); // not claimable
    // return: agent 409, human ok, not in review 409, bad body 400.
    await s.rest('POST', `/api/tasks/${t}/return`, { comment: 'nope' }, { headers: { [AGENT]: ag } });
    await s.rest('POST', `/api/tasks/${t}/return`, { comment: '  ' });
    await s.rest('POST', `/api/tasks/${t}/return`, { comment: 'please redo' });
    await s.rest('POST', `/api/tasks/${t}/return`, { comment: 'again' }); // 409 not in review
    await s.rest('POST', '/api/tasks/doesnotexist1/return', { comment: 'x' });
    await s.rest('PATCH', `/api/tasks/${t}`, { status: 'in_review' });
    await s.rest('PATCH', `/api/tasks/${t}`, { status: 'done' }); // human approves
  },
  V,
);

parity(
  target,
  ['POST /api/tasks/:id/claim', 'POST /api/tasks/:id/release', 'GET /api/tasks/:id/handoffs'],
  'claim and release rules',
  async (s) => {
    const p = await project(s, 'rb-claim');
    const a1 = await agent(s, 'rb-claim-a1', 'rb-claim');
    const a2 = await agent(s, 'rb-claim-a2', 'rb-claim');
    const t = await task(s, p, 'Claimable', { subtasks: ['s'] });
    await s.rest('POST', `/api/tasks/${t}/claim`); // 400 no agent
    await s.rest('POST', `/api/tasks/${t}/claim`, undefined, { headers: { [AGENT]: 'unknownagent1' } }); // 400
    await s.rest('POST', '/api/tasks/doesnotexist1/claim', undefined, { headers: { [AGENT]: a1 } }); // 404
    await s.rest('POST', `/api/tasks/${t}/claim`, undefined, {
      headers: { [AGENT]: a1 },
      schema: ClaimTaskResultSchema,
    });
    await s.rest('POST', `/api/tasks/${t}/claim`, undefined, { headers: { [AGENT]: a1 } }); // re-claim by owner
    await s.rest('POST', `/api/tasks/${t}/claim`, undefined, { headers: { [AGENT]: a2 } }); // 409 held
    await s.rest('POST', `/api/tasks/${t}/release`, undefined, { headers: { [AGENT]: a2 } }); // 409 not holder
    await s.rest('POST', `/api/tasks/${t}/release`); // 400 no agent
    await s.rest('POST', `/api/tasks/${t}/release`, { note: 'x'.repeat(3) }, { headers: { [AGENT]: a1 } });
    await s.rest('POST', `/api/tasks/${t}/release`, undefined, { headers: { [AGENT]: a1 } }); // 409 not claimed
    await s.rest('POST', `/api/tasks/${t}/claim`, undefined, { headers: { [AGENT]: a2 } });
    await s.rest('POST', `/api/tasks/${t}/release`, { note: 'stopping' }, { headers: { [AGENT]: a2 } });
    // Done tasks cannot be claimed.
    const d = await task(s, p, 'Done one');
    await s.rest('PATCH', `/api/tasks/${d}`, { status: 'done' });
    await s.rest('POST', `/api/tasks/${d}/claim`, undefined, { headers: { [AGENT]: a1 } });
    // Claim of a blocked task (open dependency).
    const dep = await task(s, p, 'Dep');
    const blocked = await task(s, p, 'Blocked by dep', { blockedBy: [dep] });
    await s.rest('POST', `/api/tasks/${blocked}/claim`, undefined, { headers: { [AGENT]: a1 } });
    await s.rest('PATCH', `/api/tasks/${dep}`, { status: 'done' });
    await s.rest('POST', `/api/tasks/${blocked}/claim`, undefined, { headers: { [AGENT]: a1 } });
    await s.rest('GET', `/api/tasks/${t}/handoffs`);
    await s.rest('GET', `/api/tasks/${blocked}/handoffs`);
    await s.rest('GET', '/api/tasks/doesnotexist1/handoffs');
  },
  V,
);

parity(
  target,
  ['PATCH /api/tasks/:id', 'POST /api/tasks', 'POST /api/tasks/:id/claim', 'GET /api/projects/:id/tasks'],
  'dependency rules blockedBy cycles and readiness',
  async (s) => {
    const p = await project(s, 'rb-deps');
    const other = await project(s, 'rb-deps-other');
    const a1 = await agent(s, 'rb-dep-a1', 'rb-deps');
    const x = await task(s, p, 'X');
    const y = await task(s, p, 'Y', { blockedBy: [x] });
    const z = await task(s, p, 'Z', { blockedBy: [y] });
    const foreign = await task(s, other, 'Foreign');
    await s.rest('PATCH', `/api/tasks/${x}`, { blockedBy: [z] }); // cycle
    await s.rest('PATCH', `/api/tasks/${x}`, { blockedBy: [x] }); // self
    await s.rest('PATCH', `/api/tasks/${x}`, { blockedBy: [foreign] }); // other project
    await s.rest('PATCH', `/api/tasks/${x}`, { blockedBy: ['unknowndep1'] }); // 404
    await s.rest('POST', '/api/tasks', { projectId: p, title: 'dup deps', blockedBy: [x, x] });
    await s.rest('GET', `/api/projects/${p}/tasks`);
    await s.rest('POST', `/api/tasks/${z}/claim`, undefined, { headers: { [AGENT]: a1 } }); // blocked: 409
    await s.rest('PATCH', `/api/tasks/${z}`, { status: 'in_progress' }); // human may start it
    await s.rest('PATCH', `/api/tasks/${y}`, { blockedBy: [] });
    await s.rest('GET', `/api/tasks/${y}`);
    // Deleting a prerequisite.
    await s.rest('DELETE', `/api/tasks/${x}`);
    await s.rest('GET', `/api/tasks/${y}`);
  },
  V,
);

parity(
  target,
  ['POST /api/tasks/:id/move', 'GET /api/projects/:id/tasks'],
  'task reorder and move between statuses',
  async (s) => {
    const p = await project(s, 'rb-move');
    const a = await task(s, p, 'A');
    const b = await task(s, p, 'B');
    const c = await task(s, p, 'C');
    const list = async () => {
      const r = await s.rest('GET', `/api/projects/${p}/tasks`);
      return r;
    };
    await list();
    await s.rest('POST', `/api/tasks/${c}/move`, { beforeId: a });
    await list();
    await s.rest('POST', `/api/tasks/${a}/move`, { beforeId: null });
    await list();
    await s.rest('POST', `/api/tasks/${b}/move`, { status: 'in_progress' });
    await s.rest('POST', `/api/tasks/${b}/move`, { status: 'in_progress', beforeId: a }); // stale (other status)
    await s.rest('POST', `/api/tasks/${a}/move`, { beforeId: a }); // itself: appended
    await s.rest('POST', `/api/tasks/${a}/move`, { beforeId: 'unknownbefore' });
    await s.rest('POST', `/api/tasks/${a}/move`, {});
    await s.rest('POST', `/api/tasks/${a}/move`, { status: 'weird' }); // 400
    await s.rest('POST', `/api/tasks/${a}/move`, { status: 'in_review' }); // 409 no gate
    await s.rest('POST', '/api/tasks/doesnotexist1/move', { status: 'done' }); // 404
    await list();
  },
  V,
);

parity(
  target,
  [
    'POST /api/projects/:id/tasks/bulk',
    'PATCH /api/projects/:id/tasks/bulk',
    'POST /api/projects/:id/tasks/bulk-delete',
  ],
  'bulk create update delete',
  async (s) => {
    const p = await project(s, 'rb-bulk');
    const other = await project(s, 'rb-bulk-other');
    const created = await s.rest('POST', `/api/projects/${p}/tasks/bulk`, {
      tasks: [
        { key: 'one', title: 'Bulk one', subtasks: ['s1'] },
        { key: 'two', title: 'Bulk two', blockedBy: ['one'] },
        { title: 'Bulk three', priority: 'p0' },
      ],
    });
    const ids = ((created.body as { tasks?: { id: string }[] }).tasks ?? []).map((t) => t.id);
    await s.rest('POST', `/api/projects/${p}/tasks/bulk`, { tasks: [] }); // 400
    await s.rest('POST', `/api/projects/${p}/tasks/bulk`, { tasks: [{ title: 'a', blockedBy: ['nokey'] }] });
    await s.rest('POST', `/api/projects/${p}/tasks/bulk`, {
      tasks: [
        { key: 'dup', title: 'a' },
        { key: 'dup', title: 'b' },
      ],
    });
    await s.rest('POST', '/api/projects/unknownproject/tasks/bulk', { tasks: [{ title: 'a' }] });
    await s.rest('PATCH', `/api/projects/${p}/tasks/bulk`, { ids, patch: { priority: 'p3' } });
    await s.rest('PATCH', `/api/projects/${p}/tasks/bulk`, { ids: [], patch: { priority: 'p3' } });
    await s.rest('PATCH', `/api/projects/${p}/tasks/bulk`, { ids: ['unknowntask1'], patch: { priority: 'p3' } });
    const foreign = await task(s, other, 'foreign');
    await s.rest('PATCH', `/api/projects/${p}/tasks/bulk`, { ids: [foreign], patch: { priority: 'p3' } });
    await s.rest('POST', `/api/projects/${p}/tasks/bulk-delete`, { ids: [ids[0]] });
    await s.rest('POST', `/api/projects/${p}/tasks/bulk-delete`, { ids: [ids[0]] }); // already deleted
    await s.rest('POST', `/api/projects/${p}/tasks/bulk-delete`, { ids: [] });
    await s.rest('GET', `/api/projects/${p}/tasks`);
  },
  V,
);

parity(
  target,
  ['GET /api/projects/:id/tasks', 'GET /api/projects/:id/tasks/page', 'GET /api/projects/:id/tasks/index'],
  'project task lists filters and paging',
  async (s) => {
    const p = await project(s, 'rb-lists');
    await s.rest('POST', `/api/projects/${p}/labels`, { name: 'bug' });
    const t1 = await task(s, p, 'Alpha', { priority: 'p0', labels: ['bug'] });
    await task(s, p, 'Beta', { priority: 'p2', description: 'second' });
    await task(s, p, 'Gamma', { priority: 'p3' });
    await s.rest('PATCH', `/api/tasks/${t1}`, { status: 'in_progress' });
    await s.rest('GET', `/api/projects/${p}/tasks`);
    await s.rest('GET', `/api/projects/${p}/tasks?status=in_progress`);
    await s.rest('GET', `/api/projects/${p}/tasks?status=bogus`);
    await s.rest('GET', `/api/projects/${p}/tasks?q=Alpha`);
    await s.rest('GET', `/api/projects/${p}/tasks?priority=p0`);
    const page = await s.rest('GET', `/api/projects/${p}/tasks/page?limit=2`);
    // The cursor is opaque (masked in the transcript); follow it unrecorded and record the second page.
    const cursor = (page.body as { nextCursor?: string }).nextCursor;
    const page2 = await s.target.rest('GET', `/api/projects/${p}/tasks/page?limit=2&cursor=${cursor}`);
    s.record('page 2', page2.body);
    await s.rest('GET', `/api/projects/${p}/tasks/page?limit=0`);
    await s.rest('GET', `/api/projects/${p}/tasks/page?limit=2&cursor=garbage`);
    await s.rest('GET', `/api/projects/${p}/tasks/index`);
    await s.rest('GET', '/api/projects/unknownproject/tasks');
    await s.rest('GET', '/api/projects/unknownproject/tasks/page');
    await s.rest('GET', '/api/projects/unknownproject/tasks/index');
  },
  { volatile: [...V.volatile, 'nextCursor'] },
);

parity(
  target,
  ['POST /api/tasks/:id/clone', 'POST /api/projects/:id/archive-done'],
  'clone a task and archive done tasks',
  async (s) => {
    const p = await project(s, 'rb-clone');
    await s.rest('POST', `/api/projects/${p}/milestones`, { name: 'M1' });
    const t = await task(s, p, 'Original', { subtasks: ['a', 'b'], criteria: ['c1'], milestone: 'M1', priority: 'p1' });
    await s.rest('POST', `/api/tasks/${t}/clone`);
    await s.rest('POST', `/api/tasks/${t}/clone`, { title: 'Copy', milestone: null });
    await s.rest('POST', `/api/tasks/${t}/clone`, { title: '' }); // 400
    await s.rest('POST', `/api/tasks/${t}/clone`, { milestone: 'nomilestone' });
    await s.rest('POST', '/api/tasks/doesnotexist1/clone');
    await s.rest('POST', `/api/projects/${p}/archive-done`, { olderThanDays: 0 });
    await s.rest('PATCH', `/api/tasks/${t}`, { status: 'done' });
    await s.rest('POST', `/api/projects/${p}/archive-done`, { olderThanDays: 0 });
    await s.rest('POST', '/api/projects/unknownproject/archive-done', { olderThanDays: 0 });
    await s.rest('GET', `/api/tasks/${t}`);
  },
  V,
);

parity(
  target,
  ['POST /api/tasks/:id/relations', 'DELETE /api/tasks/:id/relations/:otherId'],
  'task relations relates and duplicates',
  async (s) => {
    const p = await project(s, 'rb-relations');
    const other = await project(s, 'rb-relations-other');
    const a = await task(s, p, 'A');
    const b = await task(s, p, 'B');
    const c = await task(s, p, 'C');
    const f = await task(s, other, 'Foreign');
    const ok = { schema: LinkTasksResultSchema };
    await s.rest('POST', `/api/tasks/${a}/relations`, { kind: 'relates', targets: [b, c] }, ok);
    await s.rest('POST', `/api/tasks/${a}/relations`, { kind: 'relates', targets: [b] }, ok); // idempotent
    await s.rest('POST', `/api/tasks/${a}/relations`, { kind: 'relates', targets: [a] }); // self
    await s.rest('POST', `/api/tasks/${a}/relations`, { kind: 'relates', targets: [f] }); // other project
    await s.rest('POST', `/api/tasks/${a}/relations`, { kind: 'relates', targets: ['unknowntask1'] }); // 404
    await s.rest('POST', `/api/tasks/${a}/relations`, { kind: 'relates', targets: [] }); // 400
    await s.rest('POST', `/api/tasks/${a}/relations`, { kind: 'duplicates', targets: [b, c] }); // 400
    await s.rest('POST', `/api/tasks/${a}/relations`, { kind: 'relates', targets: [b], close: true }); // 400
    await s.rest('POST', `/api/tasks/${a}/relations`, { kind: 'friends', targets: [b] }); // 400
    await s.rest('POST', `/api/tasks/${c}/relations`, { kind: 'duplicates', targets: [b], close: true }, ok);
    await s.rest('GET', `/api/tasks/${c}`);
    await s.rest('GET', `/api/projects/${p}/relations`);
    await s.rest('DELETE', `/api/tasks/${a}/relations/${b}`);
    await s.rest('DELETE', `/api/tasks/${a}/relations/${b}`); // removed 0
    await s.rest('DELETE', '/api/tasks/doesnotexist1/relations/x');
    await s.rest('POST', '/api/tasks/doesnotexist1/relations', { kind: 'relates', targets: [a] });
  },
  V,
);

parity(
  target,
  ['POST /api/tasks/:id/links'],
  'task links files commits prs',
  async (s) => {
    const p = await project(s, 'rb-links');
    const t = await task(s, p, 'Linked', { subtasks: ['st'] });
    const sub = ((await s.rest('GET', `/api/tasks/${t}`)).body as { subtasks: { id: string }[] }).subtasks[0]?.id;
    await s.rest('POST', `/api/tasks/${t}/links`, { files: ['a.ts', 'b.ts'], commits: ['abcdef1'] });
    await s.rest('POST', `/api/tasks/${t}/links`, { files: ['a.ts'] }); // dedup
    await s.rest('POST', `/api/tasks/${t}/links`, { subtaskId: sub, files: ['sub.ts'], commits: ['1234567'] });
    await s.rest('POST', `/api/tasks/${t}/links`, { prs: ['https://github.com/o/r/pull/1'] });
    await s.rest('POST', `/api/tasks/${t}/links`, { subtaskId: sub, prs: ['https://github.com/o/r/pull/2'] }); // 400
    await s.rest('POST', `/api/tasks/${t}/links`, {}); // 400
    await s.rest('POST', `/api/tasks/${t}/links`, { commits: ['not a sha'] }); // 400
    await s.rest('POST', `/api/tasks/${t}/links`, { files: ['x'], subtaskId: 'unknownsub1' }); // 404
    await s.rest('POST', '/api/tasks/doesnotexist1/links', { files: ['x'] });
    await s.rest('GET', `/api/tasks/${t}`);
    await s.rest('PATCH', `/api/tasks/${t}`, { files: ['only.ts'], commits: [], prs: [] });
  },
  V,
);
