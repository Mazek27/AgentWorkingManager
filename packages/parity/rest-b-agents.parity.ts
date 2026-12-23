import { AgentSchema, LeaseStateSchema, RegisterWorkerResultSchema } from '@awm/shared';
import { parity, type Scenario, useTarget } from './scenario.js';

// Objects keyed by an id (subtaskActualMinutes, activity positions) are not normalised: mask them.
const V = { volatile: ['subtaskActualMinutes', 'positions'] };
const target = useTarget();
const AGENT = 'x-awm-agent-id';

const id = (r: { body: unknown }) => (r.body as { id: string }).id;
const project = async (s: Scenario, name: string, extra: Record<string, unknown> = {}) =>
  id(await s.rest('POST', '/api/projects', { name, ...extra }));
const task = async (s: Scenario, projectId: string, title: string, extra: Record<string, unknown> = {}) =>
  id(await s.rest('POST', '/api/tasks', { projectId, title, ...extra }));
const agent = async (s: Scenario, name: string, projectName: string, extra: Record<string, unknown> = {}) =>
  (
    (await s.rest('POST', '/api/agents/register', { name, project: projectName, protocolVersion: 59, ...extra }))
      .body as { agentId: string }
  ).agentId;

parity(
  target,
  [
    'POST /api/agents/register',
    'GET /api/agents',
    'GET /api/agents/:id',
    'GET /api/agents/effort',
    'GET /api/projects/:id/agents',
  ],
  'agents register list and get',
  async (s) => {
    const p = await project(s, 'rb-agents');
    const first = await s.rest('POST', '/api/agents/register', {
      name: 'rb-agent-one',
      project: 'rb-agents',
      protocolVersion: 59,
      rootPath: '/work/rb',
      sessionLabel: 'session A',
      role: 'implementer',
      repoUrl: 'git@github.com:Example/Repo.git',
    });
    const a1 = (first.body as { agentId: string }).agentId;
    await s.rest('POST', '/api/agents/register', { name: 'rb-agent-one', project: 'rb-agents' }); // idempotent
    const a2 = await agent(s, 'rb-agent-two', 'rb-agents', { role: null });
    await s.rest('POST', '/api/agents/register', { name: 'rb-agent-two/sub-12345678', project: 'rb-agents' }); // derived parent
    await s.rest('POST', '/api/agents/register', { name: 'child', project: 'rb-agents', parentAgentId: a1 });
    await s.rest('POST', '/api/agents/register', {
      name: 'badparent',
      project: 'rb-agents',
      parentAgentId: 'unknownagent1',
    });
    await s.rest('POST', '/api/agents/register', { name: '', project: 'rb-agents' }); // 400
    await s.rest('POST', '/api/agents/register', { name: 'x' }); // 400
    await s.rest('POST', '/api/agents/register', { name: 'x', project: 'rb-agents', role: 'boss' }); // 400
    await s.rest('POST', '/api/agents/register', { name: 'newproj-agent', project: 'rb-agents-auto' }); // unknown project
    await s.rest('GET', '/api/agents', undefined, {});
    await s.rest('GET', '/api/agents?includeRemoved=true');
    await s.rest('GET', '/api/agents?includeRemoved=maybe'); // 400
    await s.rest('GET', `/api/agents/${a1}`, undefined, { schema: AgentSchema });
    await s.rest('GET', '/api/agents/doesnotexist1'); // 404
    await s.rest('GET', '/api/agents/effort');
    await s.rest('GET', `/api/projects/${p}/agents`);
    await s.rest('GET', '/api/projects/unknownproject/agents'); // 404
    void a2;
    s.db(['agents']);
  },
  V,
);

parity(
  target,
  ['PUT /api/agents/:id/park', 'DELETE /api/agents/:id/park', 'POST /api/agents/:id/park/wake'],
  'agent park wake and unpark',
  async (s) => {
    const p = await project(s, 'rb-park');
    const a = await agent(s, 'rb-parker', 'rb-park');
    const t = await task(s, p, 'Waits for a run');
    const own = { headers: { [AGENT]: a } };
    await s.rest('POST', `/api/tasks/${t}/claim`, undefined, own);
    const input = {
      taskId: t,
      kind: 'command',
      target: 'related tests',
      resume: 'Read the output.',
      sessionId: 'session-1',
      deadline: '2099-01-01T00:00:00.000Z',
    };
    await s.rest('PUT', `/api/agents/${a}/park`, input); // 403: no agent header
    await s.rest('PUT', `/api/agents/${a}/park`, { ...input, kind: 'nap' }, own); // 400
    await s.rest('PUT', `/api/agents/${a}/park`, { ...input, taskId: 'doesnotexist1' }, own); // 404
    const parked = await s.rest('PUT', `/api/agents/${a}/park`, input, own);
    const since = (parked.body as { since: string }).since;
    await s.rest('GET', `/api/tasks/${t}`);
    await s.rest('POST', `/api/agents/${a}/park/wake`, { since }, own); // 403: another session
    await s.rest('POST', `/api/agents/${a}/park/wake`, { since, sessionId: 'session-1' }, own);
    await s.rest('POST', `/api/agents/${a}/park/wake`, { since, sessionId: 'session-1' }, own); // 409
    await s.rest('DELETE', `/api/agents/${a}/park`, undefined, own);
    await s.rest('DELETE', `/api/agents/${a}/park`, undefined, own); // no record: still 204
    await s.rest('POST', `/api/agents/${a}/park/wake`, { since }, own); // 404
    s.db(['agent_parks']);
  },
  V,
);

parity(
  target,
  [
    'PATCH /api/agents/:id',
    'POST /api/agents/:id/stop',
    'DELETE /api/agents/:id/stop',
    'POST /api/agents/:id/stop-ack',
    'POST /api/agents/:id/heartbeat',
  ],
  'agent role description pause stop and heartbeat',
  async (s) => {
    const p = await project(s, 'rb-agent-ctl');
    const a = await agent(s, 'rb-ctl-agent', 'rb-agent-ctl');
    const other = await agent(s, 'rb-ctl-other', 'rb-agent-ctl');
    const t = await task(s, p, 'Held by agent');
    await s.rest('POST', `/api/tasks/${t}/claim`, undefined, { headers: { [AGENT]: a } });
    await s.rest('POST', `/api/agents/${a}/heartbeat`, undefined, { headers: { [AGENT]: a } });
    await s.rest('POST', `/api/agents/${a}/heartbeat`);
    await s.rest('POST', '/api/agents/doesnotexist1/heartbeat'); // 404
    await s.rest('POST', `/api/agents/${a}/heartbeat`, undefined, { headers: { [AGENT]: other } }); // wrong acting agent
    // roles and description
    await s.rest('PATCH', `/api/agents/${a}`, { role: 'reviewer' });
    await s.rest('PATCH', `/api/agents/${a}`, { role: null });
    await s.rest('PATCH', `/api/agents/${a}`, { description: 'Does the review work' });
    await s.rest('PATCH', `/api/agents/${a}`, { description: null });
    await s.rest('PATCH', `/api/agents/${a}`, { role: 'boss' }); // 400
    await s.rest('PATCH', `/api/agents/${a}`, {}); // 400
    await s.rest('PATCH', '/api/agents/doesnotexist1', { role: 'planner' }); // 404
    // pause / resume: human only
    await s.rest('PATCH', `/api/agents/${a}`, { paused: true, reason: 'lunch' }, { headers: { [AGENT]: other } }); // 409
    await s.rest('PATCH', `/api/agents/${a}`, { paused: true, reason: 'lunch' });
    await s.rest('POST', `/api/agents/${a}/heartbeat`);
    await s.rest('GET', `/api/agents/${a}`);
    await s.rest('PATCH', `/api/agents/${a}`, { paused: false });
    await s.rest('POST', `/api/agents/${a}/heartbeat`);
    // stop request
    await s.rest('POST', `/api/agents/${a}/stop`, { reason: 'wrap up' }, { headers: { [AGENT]: other } }); // 409
    await s.rest('POST', `/api/agents/${a}/stop`, { reason: 'wrap up' });
    await s.rest('POST', `/api/agents/${a}/stop`, { reason: 'again' }); // idempotent
    await s.rest('POST', `/api/agents/${a}/heartbeat`);
    await s.rest('DELETE', `/api/agents/${a}/stop`, undefined, { headers: { [AGENT]: other } }); // 409
    await s.rest('DELETE', `/api/agents/${a}/stop`);
    await s.rest('DELETE', `/api/agents/${a}/stop`); // nothing pending
    await s.rest('POST', `/api/agents/${a}/stop`, {});
    await s.rest('POST', `/api/agents/${a}/stop`, { reason: 'x'.repeat(501) }); // 400
    await s.rest('POST', '/api/agents/doesnotexist1/stop', {}); // 404
    await s.rest('DELETE', '/api/agents/doesnotexist1/stop'); // 404
    await s.rest('POST', `/api/agents/${a}/stop-ack`, { releasedTaskIds: [t] }, { headers: { [AGENT]: other } }); // wrong agent
    await s.rest('POST', `/api/agents/${a}/stop-ack`, { releasedTaskIds: [t] }, { headers: { [AGENT]: a } });
    await s.rest('POST', `/api/agents/${a}/stop-ack`, {}, { headers: { [AGENT]: a } }); // 400
    await s.rest('POST', '/api/agents/doesnotexist1/stop-ack', { releasedTaskIds: [] }); // 404
    await s.rest('GET', `/api/agents/${a}`);
  },
  V,
);

parity(
  target,
  ['POST /api/agents/:id/secret', 'POST /api/agents/:id/heartbeat'],
  'agent secret rotation',
  async (s) => {
    await project(s, 'rb-agent-secret');
    const a = await agent(s, 'rb-secret-agent', 'rb-agent-secret');
    const r = await s.rest('POST', `/api/agents/${a}/secret`);
    const cred = (r.body as { agentCredential?: string }).agentCredential;
    await s.rest('POST', `/api/agents/${a}/secret`);
    await s.rest('POST', '/api/agents/doesnotexist1/secret'); // 404
    await s.rest('POST', `/api/agents/${a}/heartbeat`, undefined, { headers: { [AGENT]: cred ?? a } });
  },
  V,
);

parity(
  target,
  [
    'POST /api/agents/:id/tool-calls',
    'POST /api/agents/:id/tool-calls/start',
    'DELETE /api/agents/:id/tool-calls/running',
    'GET /api/agents/:id/tool-calls',
  ],
  'agent tool call trace',
  async (s) => {
    const p = await project(s, 'rb-toolcalls');
    const a = await agent(s, 'rb-toolcall-agent', 'rb-toolcalls');
    const at = '2030-01-01T10:00:00.000Z';
    await s.rest('POST', `/api/agents/${a}/tool-calls/start`, { toolUseId: 'tu-1', tool: 'Bash', summary: 'ls', at });
    await s.rest('GET', `/api/agents/${a}/tool-calls`);
    await s.rest('POST', `/api/agents/${a}/tool-calls`, {
      calls: [
        { tool: 'Bash', summary: 'ls', ms: 12, status: 'ok', at, toolUseId: 'tu-1' },
        { tool: 'Read', summary: 'a.ts', ms: null, status: 'error', at },
      ],
    });
    await s.rest('GET', `/api/agents/${a}/tool-calls`);
    await s.rest('POST', `/api/agents/${a}/tool-calls/start`, { toolUseId: 'tu-2', tool: 'Edit', at });
    await s.rest('DELETE', `/api/agents/${a}/tool-calls/running`);
    await s.rest('POST', `/api/agents/${a}/tool-calls`, { calls: [] }); // 400
    await s.rest('POST', `/api/agents/${a}/tool-calls`, { calls: [{ tool: 'x', status: 'meh', at }] }); // 400
    await s.rest('POST', `/api/agents/${a}/tool-calls/start`, { tool: 'x' }); // 400
    await s.rest('POST', '/api/agents/doesnotexist1/tool-calls', { calls: [{ tool: 'x', status: 'ok', at }] }); // 404
    await s.rest('POST', '/api/agents/doesnotexist1/tool-calls/start', { toolUseId: 'a', tool: 'x', at }); // 404
    await s.rest('DELETE', '/api/agents/doesnotexist1/tool-calls/running'); // 404
    await s.rest('GET', '/api/agents/doesnotexist1/tool-calls'); // 404
    // A project with toolTrace off keeps nothing.
    await s.rest('PATCH', `/api/projects/${p}`, { toolTrace: false });
    await s.rest('POST', `/api/agents/${a}/tool-calls`, { calls: [{ tool: 'x', status: 'ok', at }] });
  },
  V,
);

parity(
  target,
  [
    'GET /api/projects/:id/leases',
    'POST /api/projects/:id/leases/:name/acquire',
    'POST /api/projects/:id/leases/:name/renew',
    'POST /api/projects/:id/leases/:name/release',
    'DELETE /api/projects/:id/leases/:name',
  ],
  'project leases acquire renew release force',
  async (s) => {
    const p = await project(s, 'rb-leases');
    await project(s, 'rb-leases-other');
    const a1 = await agent(s, 'rb-lease-a1', 'rb-leases');
    const a2 = await agent(s, 'rb-lease-a2', 'rb-leases');
    const stranger = await agent(s, 'rb-lease-stranger', 'rb-leases-other');
    const t = await task(s, p, 'Lease holder');
    const h = (a: string) => ({ headers: { [AGENT]: a } });
    await s.rest('GET', `/api/projects/${p}/leases`);
    await s.rest(
      'POST',
      `/api/projects/${p}/leases/merge-deploy/acquire`,
      { ttlSeconds: 600, taskId: t, note: 'merging' },
      { ...h(a1), schema: undefined },
    );
    await s.rest('GET', `/api/projects/${p}/leases`);
    // second agent: not acquired, no waiting
    await s.rest('POST', `/api/projects/${p}/leases/merge-deploy/acquire`, {}, h(a2));
    // waiting with timeout 0 behaves like no waiting
    await s.rest('POST', `/api/projects/${p}/leases/merge-deploy/acquire`, { wait: true, timeoutSec: 0 }, h(a2));
    await s.rest('POST', `/api/projects/${p}/leases/merge-deploy/acquire`, {}, h(a1)); // re-acquire by holder
    await s.rest('POST', `/api/projects/${p}/leases/merge-deploy/renew`, { ttlSeconds: 900 }, h(a1));
    await s.rest('POST', `/api/projects/${p}/leases/merge-deploy/renew`, {}, h(a2)); // not holder
    await s.rest('POST', `/api/projects/${p}/leases/never-held/renew`, {}, h(a1)); // not held
    await s.rest('POST', `/api/projects/${p}/leases/merge-deploy/release`, undefined, h(a2)); // not holder
    await s.rest('POST', `/api/projects/${p}/leases/merge-deploy/release`, undefined, h(a1));
    await s.rest('POST', `/api/projects/${p}/leases/merge-deploy/release`, undefined, h(a1)); // already free
    // acquire errors
    await s.rest('POST', `/api/projects/${p}/leases/merge-deploy/acquire`, {}); // 400 no agent
    await s.rest('POST', `/api/projects/${p}/leases/merge-deploy/acquire`, {}, h('unknownagent1')); // 400
    await s.rest('POST', `/api/projects/${p}/leases/merge-deploy/acquire`, {}, h(stranger)); // 400 other project
    await s.rest('POST', `/api/projects/${p}/leases/Bad Name/acquire`, {}, h(a1)); // 400 name
    await s.rest('POST', `/api/projects/${p}/leases/merge-deploy/acquire`, { ttlSeconds: 1 }, h(a1)); // 400 ttl
    await s.rest('POST', `/api/projects/${p}/leases/merge-deploy/acquire`, { taskId: 'unknowntask1' }, h(a1));
    await s.rest('POST', `/api/projects/${p}/leases/merge-deploy/acquire`, { note: 'n'.repeat(501) }, h(a1)); // 400
    await s.rest('POST', '/api/projects/unknownproject/leases/merge-deploy/acquire', {}, h(a1)); // 404
    await s.rest('POST', '/api/projects/unknownproject/leases/merge-deploy/renew', {}, h(a1)); // 404
    await s.rest('POST', '/api/projects/unknownproject/leases/merge-deploy/release', undefined, h(a1)); // 404
    await s.rest('GET', '/api/projects/unknownproject/leases'); // 404
    // force release is for admins, never for an agent
    await s.rest(
      'POST',
      `/api/projects/${p}/leases/deploy/acquire`,
      { ttlSeconds: 600 },
      { ...h(a1), schema: undefined },
    );
    await s.rest('DELETE', `/api/projects/${p}/leases/deploy`, undefined, h(a2)); // 403
    await s.rest('DELETE', `/api/projects/${p}/leases/deploy`);
    await s.rest('DELETE', `/api/projects/${p}/leases/deploy`); // nothing to release
    await s.rest('DELETE', `/api/projects/${p}/leases/Bad Name`); // 400
    await s.rest('DELETE', '/api/projects/unknownproject/leases/deploy'); // 404
    await s.rest('GET', `/api/projects/${p}/leases`, undefined, {});
    void LeaseStateSchema;
  },
  V,
);

parity(
  target,
  [
    'POST /api/workers/register',
    'GET /api/workers',
    'POST /api/workers/:agentId/runs',
    'PATCH /api/worker-runs/:id',
    'POST /api/workers/:agentId/stopped',
    'GET /api/tasks/:id/worker-runs',
  ],
  'workers register run update and stop',
  async (s) => {
    const p = await project(s, 'rb-workers');
    await s.rest('POST', `/api/projects/${p}/labels`, { name: 'worker-ok' });
    const reg = await s.rest(
      'POST',
      '/api/workers/register',
      { project: 'rb-workers', host: 'testhost', slot: 1, version: '1.0.0', label: 'worker-ok', protocolVersion: 59 },
      { schema: RegisterWorkerResultSchema },
    );
    const w = (reg.body as { agentId: string }).agentId;
    await s.rest('POST', '/api/workers/register', {
      project: 'rb-workers',
      host: 'testhost',
      slot: 1,
      version: '1.0.1',
    }); // re-register
    await s.rest('POST', '/api/workers/register', { project: 'unknownproject', host: 'h', slot: 1, version: '1' }); // 404
    await s.rest('POST', '/api/workers/register', { project: 'rb-workers', host: 'h', slot: 0, version: '1' }); // 400
    await s.rest('POST', '/api/workers/register', {
      project: 'rb-workers',
      host: 'h',
      slot: 1,
      version: '1',
      label: 'nolabel',
    }); // 404
    await s.rest('GET', '/api/workers');
    await s.rest('GET', `/api/workers?projectId=${p}`);
    await s.rest('GET', '/api/workers?projectId=unknownproject');
    await s.rest('GET', '/api/workers?includeStopped=true');
    await s.rest('GET', '/api/workers?includeStopped=maybe'); // 400
    const t = await task(s, p, 'Worker task');
    const other = await task(s, p, 'Unassigned task');
    const me = { headers: { [AGENT]: w } };
    await s.rest('POST', `/api/workers/${w}/runs`, { taskId: t }, me); // 409 not assigned
    await s.rest('POST', `/api/tasks/${t}/claim`, undefined, me);
    await s.rest('POST', `/api/workers/${w}/runs`, { taskId: t, branch: 'feat/x', worktree: '/tmp/wt' }); // 409 header
    const run = await s.rest(
      'POST',
      `/api/workers/${w}/runs`,
      { taskId: t, branch: 'feat/x', worktree: '/tmp/wt' },
      me,
    );
    const rid = id(run);
    await s.rest('POST', `/api/workers/${w}/runs`, { taskId: t }, me); // 409 open run
    await s.rest('POST', `/api/workers/${w}/runs`, { taskId: 'unknowntask1' }, me); // 404
    await s.rest('POST', `/api/workers/${w}/runs`, {}, me); // 400
    await s.rest(
      'POST',
      `/api/workers/doesnotexist1/runs`,
      { taskId: other },
      { headers: { [AGENT]: 'doesnotexist1' } },
    ); // 404
    await s.rest('GET', '/api/workers');
    await s.rest('GET', `/api/tasks/${t}/worker-runs`);
    await s.rest('PATCH', `/api/worker-runs/${rid}`, { phase: 'agent', sessionId: 'sess-1' }, me);
    await s.rest('PATCH', `/api/worker-runs/${rid}`, { phase: 'bogus' }, me); // 400
    await s.rest('PATCH', `/api/worker-runs/${rid}`, {}, me); // 400
    await s.rest('PATCH', `/api/worker-runs/${rid}`, { phase: 'pr' }); // no header
    await s.rest('PATCH', '/api/worker-runs/doesnotexist1', { phase: 'pr' }, me); // 404
    await s.rest(
      'PATCH',
      `/api/worker-runs/${rid}`,
      { prUrl: 'https://github.com/o/r/pull/9', outcome: 'in_review', exitCode: 0 },
      me,
    );
    await s.rest('PATCH', `/api/worker-runs/${rid}`, { phase: 'agent' }, me); // 409 finished
    await s.rest('GET', `/api/tasks/${t}/worker-runs`);
    await s.rest('POST', `/api/workers/${w}/stopped`, { reason: 'shutdown' }); // 409 header
    await s.rest('POST', `/api/workers/${w}/stopped`, {}, me); // 400
    await s.rest('POST', `/api/workers/${w}/stopped`, { reason: 'shutdown' }, me);
    await s.rest(
      'POST',
      '/api/workers/doesnotexist1/stopped',
      { reason: 'x' },
      { headers: { [AGENT]: 'doesnotexist1' } },
    ); // 404
    await s.rest('GET', '/api/workers');
    await s.rest('GET', '/api/workers?includeStopped=true');
  },
  V,
);
