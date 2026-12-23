import type { Scenario } from './scenario.js';
import { parity, useTarget } from './scenario.js';

const target = useTarget();

/** Registers an agent outside the transcript (the text of its answer carries the agent secret) and records the ids. */
async function boot(s: Scenario, project: string, name = 'agent-a') {
  const reg = await s.target.tool('register_agent', { name, project });
  const { agentId, projectId } = reg.structuredContent as { agentId: string; projectId: string };
  s.record(`registered ${name}`, { agentId, projectId });
  // Ids inside JSON strings (Definition of Done items) are only normalised once seen as a structured value.
  await s.rest('GET', `/api/projects/${projectId}`);
  return { agentId, projectId };
}

type Res = { isError?: boolean; rpcError?: unknown; structuredContent?: any; content?: any };
const ok = async (p: Promise<Res>): Promise<any> => {
  const r = await p;
  if (r.isError || r.rpcError) throw new Error(`expected success: ${JSON.stringify(r)}`);
  return r.structuredContent;
};
const bad = async (p: Promise<Res>): Promise<void> => {
  const r = await p;
  if (!r.isError && !r.rpcError) throw new Error(`expected an error: ${JSON.stringify(r)}`);
};

parity(
  target,
  ['mcp:register_agent', 'mcp:list_projects', 'mcp:set_agent_description'],
  'mcp agents: register, re-register, list projects, describe',
  async (s) => {
    // The sanitised answer is recorded by hand: the text copy of register_agent carries the agent secret.
    const reg = await s.target.tool('register_agent', {
      name: 'reg-agent',
      project: 'Parity Agents Project',
      role: 'implementer',
      protocolVersion: 60,
      sessionLabel: 'parity',
      rootPath: '/tmp/parity-agents',
      repoUrl: 'https://github.com/example/parity-agents.git',
    });
    s.record('register_agent', { isError: reg.isError ?? false, structuredContent: reg.structuredContent });
    const { agentId, projectId } = reg.structuredContent as { agentId: string; projectId: string };
    const again = await s.target.tool('register_agent', { name: 'reg-agent', project: 'Parity Agents Project' });
    s.record('register_agent again', { isError: again.isError ?? false, structuredContent: again.structuredContent });
    // A second agent in the same project and one in a second project.
    const other = await s.target.tool('register_agent', { name: 'reg-agent-2', project: 'Parity Agents Project' });
    s.record('register_agent second', { structuredContent: other.structuredContent });
    await ok(s.tool('list_projects'));
    await ok(s.tool('set_agent_description', { agentId, description: 'Runs the parity suite.' }));
    await bad(s.tool('set_agent_description', { agentId, description: '' }));
    await bad(s.tool('set_agent_description', { agentId: 'doesnotexist1', description: 'x' }));
    await bad(s.tool('set_agent_description', { agentId }));
    await bad(s.tool('set_agent_description', { agentId, description: 'x'.repeat(141) }));
    // Errors of register_agent.
    await bad(s.tool('register_agent', { project: 'Parity Agents Project' }));
    await bad(s.tool('register_agent', { name: 'x' }));
    await bad(s.tool('register_agent', { name: '', project: 'p' }));
    await bad(s.tool('register_agent', { name: 'bad-role', project: 'Parity Agents Project', role: 'wizard' }));
    s.db(['projects', 'agents']);
    void projectId;
  },
);

parity(
  target,
  ['mcp:create_task', 'mcp:get_task', 'mcp:list_tasks'],
  'mcp tasks: create, get (views), list (filters, paging)',
  async (s) => {
    const { agentId, projectId } = await boot(s, 'Parity Tasks Project');
    const t1 = await ok(
      s.tool('create_task', {
        agentId,
        title: 'First task',
        description: 'with a plan',
        priority: 'p1',
        subtasks: ['Step one', { title: 'Step two', estimate: 'M', model: 'sonnet' }],
        criteria: ['It works', 'It is tested'],
        dueDate: '2030-01-15',
        estimate: 'L',
      }),
    );
    const t2 = await ok(s.tool('create_task', { projectId, title: 'Second task', status: 'blocked', priority: 'p3' }));
    await ok(s.tool('create_task', { agentId, title: 'Third task', blockedBy: [t1.id] }));
    await ok(s.tool('get_task', { taskId: t1.id, agentId }));
    await ok(s.tool('get_task', { taskId: t1.key, view: 'brief' }));
    await ok(s.tool('get_task', { taskId: t2.id, view: 'full' }));
    await ok(s.tool('list_tasks', { agentId }));
    await ok(s.tool('list_tasks', { projectId, status: 'blocked' }));
    await ok(s.tool('list_tasks', { projectId, priority: 'p1', compact: false }));
    // A truncated page carries a cursor that encodes a creation time and an id (opaque, not pinnable): no paging here.
    await ok(s.tool('list_tasks', { projectId, limit: 3 }));
    await bad(s.tool('list_tasks', { projectId, limit: 1, cursor: 'garbage' }));
    await ok(s.tool('list_tasks', { projectId, status: 'done' }));
    await ok(s.tool('list_tasks', { projectId, assignee: agentId }));
    await ok(s.tool('list_tasks', { projectId, assignee: 'none', orphaned: false, needsInput: true }));
    await ok(s.tool('list_tasks', { projectId, orphaned: true }));
    await ok(s.tool('list_tasks', { projectId, updatedSince: '2000-01-01T00:00:00Z' }));
    await ok(s.tool('list_tasks', { projectId, updatedSince: '2999-01-01T00:00:00Z' }));
    await bad(s.tool('list_tasks', { projectId, updatedSince: 'yesterday' }));
    // An unknown argument is an error that names the nearest valid one, not a silent drop.
    await bad(s.tool('update_task', { taskId: t1.id, agentId, summry: { changed: 'x' } }));
    await bad(s.tool('list_tasks', { projectId, asignee: agentId }));
    await ok(s.tool('list_tasks', { projectId, includeDone: true, includeArchived: true, deleted: true }));
    await ok(s.tool('list_tasks', { projectId, milestone: 'none', label: 'none', sprint: 'none' }));
    // Errors.
    await bad(s.tool('create_task', { agentId }));
    await bad(s.tool('create_task', { agentId, title: '' }));
    await bad(s.tool('create_task', { agentId, title: 'x', priority: 'p9' }));
    await bad(s.tool('create_task', { agentId, title: 'x', blockedBy: ['doesnotexist1'] }));
    await bad(s.tool('create_task', { agentId, title: 'x', milestone: 'no such milestone' }));
    await bad(s.tool('create_task', { agentId, title: 'x', template: 'no-such-template' }));
    await bad(s.tool('create_task', { projectId: 'doesnotexist1', title: 'x' }));
    await bad(s.tool('get_task', { taskId: 'doesnotexist1' }));
    await bad(s.tool('get_task', { taskId: 'NOPE-99' }));
    await bad(s.tool('list_tasks', { projectId, status: 'bogus' }));
    await bad(s.tool('list_tasks', { projectId: 'doesnotexist1' }));
    await bad(s.tool('list_tasks', { projectId, milestone: 'no such milestone' }));
    s.db(['tasks', 'subtasks', 'acceptance_criteria']);
  },
);

parity(
  target,
  ['mcp:update_task', 'mcp:claim_task', 'mcp:release_task'],
  'mcp tasks: claim, update, finish, release',
  async (s) => {
    const { agentId, projectId } = await boot(s, 'Parity Lifecycle Project');
    const other = await boot(s, 'Parity Lifecycle Project', 'agent-b');
    const t1 = await ok(s.tool('create_task', { agentId, title: 'Lifecycle task', subtasks: ['One'] }));
    const t2 = await ok(s.tool('create_task', { projectId, title: 'Second' }));
    const t3 = await ok(s.tool('create_task', { projectId, title: 'Third', blockedBy: [t2.id] }));
    await ok(s.tool('claim_task', { taskId: t1.id, agentId }));
    // Held by a live agent, not ready, unknown.
    await bad(s.tool('claim_task', { taskId: t1.id, agentId: other.agentId }));
    await bad(s.tool('claim_task', { taskId: t3.id, agentId: other.agentId }));
    await bad(s.tool('claim_task', { taskId: 'doesnotexist1', agentId }));
    await bad(s.tool('claim_task', { taskId: t2.id }));
    await ok(s.tool('claim_task', { taskId: t2.id, agentId: other.agentId, view: 'full' }));
    await ok(
      s.tool('update_task', { taskId: t1.id, agentId, title: 'Lifecycle task (renamed)', notes: 'replaced notes' }),
    );
    await ok(s.tool('update_task', { taskId: t1.id, agentId, priority: 'p0', dueDate: '2031-02-03', estimate: 'XL' }));
    await ok(
      s.tool('update_task', {
        taskId: t1.id,
        agentId,
        files: ['a.ts'],
        commits: ['abcdef1'],
        prs: ['https://github.com/o/r/pull/1'],
      }),
    );
    await ok(s.tool('update_task', { taskId: t1.id, agentId, blockedBy: [t2.id] }));
    await ok(s.tool('update_task', { taskId: t1.id, agentId, blockedBy: [] }));
    await ok(s.tool('update_task', { taskId: t1.id, agentId, status: 'blocked' }));
    await ok(s.tool('update_task', { taskId: t1.id, agentId, status: 'in_progress' }));
    // Bulk edit over MCP: taskIds.
    // Finish with a handoff.
    await ok(
      s.tool('update_task', {
        taskId: t1.id,
        agentId,
        status: 'done',
        summary: { changed: 'Did the thing', files: ['a.ts'], remaining: '' },
      }),
    );
    await ok(s.tool('update_task', { taskId: t1.id, agentId, archived: true }));
    await ok(s.tool('update_task', { taskId: t1.id, agentId, archived: false }));
    await ok(s.tool('release_task', { taskId: t2.id, agentId: other.agentId, note: 'back to the pool' }));
    const t4 = await ok(s.tool('create_task', { projectId, title: 'Fourth' }));
    await ok(s.tool('claim_task', { taskId: t2.id, agentId: other.agentId }));
    await ok(s.tool('claim_task', { taskId: t4.id, agentId: other.agentId }));
    await ok(s.tool('release_task', { taskIds: [t2.id, t4.id], agentId: other.agentId }));
    await bad(s.tool('release_task', { taskIds: [t2.id, t3.id], agentId: other.agentId }));
    // Bulk edit over MCP: taskIds.
    await ok(s.tool('update_task', { taskIds: [t2.id, t3.id], agentId, priority: 'p3' }));
    await bad(s.tool('update_task', { taskIds: [t2.id, 'doesnotexist1'], agentId, priority: 'p2' }));
    // Errors.
    await bad(s.tool('update_task', { agentId, title: 'no task' }));
    await bad(s.tool('update_task', { taskId: 'doesnotexist1', agentId, title: 'x' }));
    await bad(s.tool('update_task', { taskId: t3.id, agentId, status: 'bogus' }));
    await ok(s.tool('update_task', { taskId: t3.id, agentId, status: 'done' }));
    await bad(s.tool('update_task', { taskId: t3.id, agentId, blockedBy: [t3.id] }));
    await bad(s.tool('update_task', { taskId: t3.id, agentId, priority: 'urgent' }));
    await bad(s.tool('release_task', { taskId: 'doesnotexist1', agentId }));
    await bad(s.tool('release_task', { agentId }));
    // dod_check holds ids inside a JSON string: show them structured first so the normaliser knows them.
    await ok(s.tool('get_task', { taskId: t1.id }));
    await ok(s.tool('get_task', { taskId: t3.id }));
    s.db(['tasks']);
  },
);

parity(
  target,
  ['mcp:create_tasks', 'mcp:link_tasks', 'mcp:unlink_tasks', 'mcp:clone_task', 'mcp:restore_task'],
  'mcp tasks: batch create, relations, clone, restore',
  async (s) => {
    const { agentId, projectId } = await boot(s, 'Parity Batch Project');
    const made = await ok(
      s.tool('create_tasks', {
        agentId,
        tasks: [
          { key: 'a', title: 'Batch A', subtasks: ['A1', 'A2'], priority: 'p1' },
          { key: 'b', title: 'Batch B', blockedBy: ['a'] },
          { key: 'c', title: 'Batch C', parentId: 'a' },
        ],
      }),
    );
    const [a, b, c] = made.tasks as Array<{ id: string }>;
    await bad(s.tool('create_tasks', { agentId, tasks: [] }));
    await bad(s.tool('create_tasks', { agentId, tasks: [{ title: 'x', blockedBy: ['nokey'] }] }));
    await bad(s.tool('create_tasks', { agentId, tasks: [{ title: '' }] }));
    await ok(s.tool('link_tasks', { taskId: a.id, kind: 'relates', targets: [b.id], agentId }));
    await ok(s.tool('link_tasks', { taskId: c.id, kind: 'duplicates', targets: [a.id], agentId, close: true }));
    await bad(s.tool('link_tasks', { taskId: a.id, kind: 'relates', targets: ['doesnotexist1'], agentId }));
    await bad(s.tool('link_tasks', { taskId: a.id, kind: 'duplicates', targets: [b.id, c.id], agentId }));
    await bad(s.tool('link_tasks', { taskId: a.id, kind: 'relates', targets: [a.id], agentId }));
    await bad(s.tool('link_tasks', { taskId: a.id, kind: 'bogus', targets: [b.id], agentId }));
    await ok(s.tool('get_task', { taskId: a.id }));
    await ok(s.tool('unlink_tasks', { taskId: a.id, targets: [b.id], agentId }));
    await bad(s.tool('unlink_tasks', { taskId: a.id, targets: ['doesnotexist1'], agentId }));
    await bad(s.tool('unlink_tasks', { taskId: a.id, targets: [], agentId }));
    await ok(s.tool('clone_task', { taskId: a.id, agentId }));
    await ok(s.tool('clone_task', { taskId: a.id, title: 'Cloned A', milestone: null, agentId }));
    await bad(s.tool('clone_task', { taskId: 'doesnotexist1', agentId }));
    await bad(s.tool('clone_task', { taskId: a.id, milestone: 'no such milestone', agentId }));
    // restore: a task from the trash needs a delete; MCP has none, so only the error paths and the subtask path.
    await bad(s.tool('restore_task', { taskId: a.id, agentId }));
    await bad(s.tool('restore_task', { taskId: 'doesnotexist1', agentId }));
    await bad(s.tool('restore_task', { taskId: a.id, subtaskId: 'doesnotexist1', agentId }));
    const trashed = await s.rest('DELETE', `/api/tasks/${b.id}`);
    if (trashed.status >= 300) throw new Error(`delete task ${trashed.status}`);
    await ok(s.tool('restore_task', { taskId: b.id, agentId }));
    const sub = (await ok(s.tool('get_task', { taskId: a.id }))).subtasks[0] as { id: string };
    const del = await s.rest('DELETE', `/api/subtasks/${sub.id}`);
    if (del.status >= 300) throw new Error(`delete subtask ${del.status}`);
    await ok(s.tool('restore_task', { taskId: a.id, subtaskId: sub.id, agentId }));
    void projectId;
    s.db(['subtasks', 'task_links']);
  },
);

parity(
  target,
  ['mcp:add_subtasks', 'mcp:update_subtask', 'mcp:sync_subtasks', 'mcp:add_links', 'mcp:add_note'],
  'mcp subtasks: add, update, sync, links, notes',
  async (s) => {
    const { agentId, projectId } = await boot(s, 'Parity Subtasks Project');
    const t = await ok(s.tool('create_task', { agentId, title: 'Subtask host' }));
    const added = await ok(
      s.tool('add_subtasks', {
        taskId: t.id,
        agentId,
        titles: ['Plan', { title: 'Build', estimate: 'S', model: 'haiku' }],
      }),
    );
    const [plan, build] = added.subtasks as Array<{ id: string }>;
    await ok(s.tool('add_subtasks', { taskId: t.id, agentId, subtasks: ['Ship'] }));
    await bad(s.tool('add_subtasks', { taskId: t.id, agentId }));
    await bad(s.tool('add_subtasks', { taskId: t.id, agentId, titles: [] }));
    await bad(s.tool('add_subtasks', { taskId: 'doesnotexist1', agentId, titles: ['x'] }));
    await ok(s.tool('update_subtask', { subtaskId: plan.id, agentId, status: 'in_progress' }));
    await ok(
      s.tool('update_subtask', { subtaskId: plan.id, agentId, status: 'done', notes: 'planned', files: ['plan.md'] }),
    );
    await ok(
      s.tool('update_subtask', {
        subtaskId: build.id,
        agentId,
        title: 'Build it',
        estimate: 'L',
        model: 'opus',
        position: 2,
      }),
    );
    await ok(s.tool('update_subtask', { subtaskId: build.id, agentId, commits: ['abcdef12'] }));
    await ok(s.tool('update_subtask', { subtaskId: build.id, agentId, status: 'blocked' }));
    await bad(s.tool('update_subtask', { subtaskId: 'doesnotexist1', agentId, status: 'done' }));
    await bad(s.tool('update_subtask', { subtaskId: build.id, agentId, status: 'finished' }));
    await bad(s.tool('update_subtask', { subtaskId: build.id, agentId, commits: ['not-a-sha'] }));
    await bad(s.tool('update_subtask', { agentId, status: 'done' }));
    await ok(
      s.tool('add_links', {
        taskId: t.id,
        agentId,
        files: ['x.ts', 'y.ts'],
        commits: ['1234567'],
        prs: ['https://github.com/o/r/pull/2'],
      }),
    );
    await ok(
      s.tool('add_links', {
        taskId: t.id,
        subtaskId: build.id,
        agentId,
        files: ['x.ts'],
        commits: ['abcdef0'],
        commitMeta: [{ sha: 'abcdef0', subject: 'Add x', author: 'Parity', committedAt: '2030-01-01T00:00:00.000Z' }],
      }),
    );
    await bad(s.tool('add_links', { taskId: 'doesnotexist1', agentId, files: ['x'] }));
    await bad(s.tool('add_links', { taskId: t.id, agentId, commits: ['zzz'] }));
    await bad(s.tool('add_links', { taskId: t.id, agentId, prs: ['not a url'] }));
    await ok(s.tool('add_note', { taskId: t.id, agentId, text: 'A task note' }));
    await ok(s.tool('add_note', { taskId: t.id, subtaskId: build.id, agentId, text: 'A subtask note' }));
    await ok(s.tool('add_note', { taskId: t.id, agentId, note: 'Alias of text' }));
    await bad(s.tool('add_note', { taskId: t.id, agentId }));
    await bad(s.tool('add_note', { taskId: 'doesnotexist1', agentId, text: 'x' }));
    await bad(s.tool('add_note', { taskId: t.id, subtaskId: 'doesnotexist1', agentId, text: 'x' }));
    await ok(
      s.tool('sync_subtasks', {
        taskId: t.id,
        agentId,
        items: [
          { title: 'Plan', status: 'done' },
          { title: 'Brand new', status: 'in_progress', model: 'sonnet' },
        ],
      }),
    );
    await ok(
      s.tool('sync_subtasks', {
        taskId: t.id,
        agentId,
        items: [
          { title: 'Plan', status: 'done' },
          { title: 'Brand new', status: 'done' },
        ],
        prune: true,
      }),
    );
    await bad(s.tool('sync_subtasks', { taskId: t.id, agentId, items: [{ title: 'x', status: 'bogus' }] }));
    await bad(s.tool('sync_subtasks', { taskId: 'doesnotexist1', agentId, items: [] }));
    await bad(s.tool('sync_subtasks', { taskId: t.id, agentId }));
    // sync_subtasks answers with subtaskActualMinutes keyed by subtask ids (volatile below).
    await ok(s.tool('update_subtask', { subtaskId: plan.id, agentId, effort: { seconds: 90, model: 'opus' } }));
    void projectId;
    s.db(['subtasks']);
  },
  // subtaskActualMinutes is keyed by subtask ids, which the normaliser does not rewrite in object keys.
  { volatile: ['subtaskActualMinutes'] },
);

parity(
  target,
  ['mcp:add_criteria', 'mcp:update_criterion', 'mcp:remove_criterion', 'mcp:report_check'],
  'mcp criteria and check reports',
  async (s) => {
    const { agentId } = await boot(s, 'Parity Criteria Project');
    const t = await ok(s.tool('create_task', { agentId, title: 'Criteria host', subtasks: ['Only step'] }));
    const added = await ok(s.tool('add_criteria', { taskId: t.id, agentId, texts: ['Works', 'Documented', 'Fast'] }));
    const [c1, c2, c3] = added.criteria as Array<{ id: string }>;
    await bad(s.tool('add_criteria', { taskId: t.id, agentId, texts: [] }));
    await bad(s.tool('add_criteria', { taskId: 'doesnotexist1', agentId, texts: ['x'] }));
    await bad(s.tool('add_criteria', { taskId: t.id, agentId }));
    await ok(s.tool('update_criterion', { criterionId: c1.id, agentId, done: true }));
    await ok(s.tool('update_criterion', { criterionId: c2.id, agentId, text: 'Documented well', position: 2 }));
    await bad(s.tool('update_criterion', { criterionId: 'doesnotexist1', agentId, done: true }));
    await bad(s.tool('update_criterion', { criterionId: c1.id, agentId, done: 'yes' }));
    await ok(s.tool('remove_criterion', { criterionId: c3.id, agentId }));
    await bad(s.tool('remove_criterion', { criterionId: c3.id, agentId }));
    await bad(s.tool('remove_criterion', { criterionId: 'doesnotexist1', agentId }));
    const sub = (await ok(s.tool('get_task', { taskId: t.id }))).subtasks[0] as { id: string };
    await ok(
      s.tool('report_check', {
        taskId: t.id,
        agentId,
        kind: 'test',
        status: 'passed',
        command: 'pnpm test',
        durationMs: 1200,
        total: 10,
      }),
    );
    await ok(
      s.tool('report_check', {
        taskId: t.id,
        subtaskId: sub.id,
        agentId,
        kind: 'lint',
        status: 'failed',
        command: 'pnpm lint',
        failures: [{ file: 'a.ts', name: 'noVar', message: 'unused' }],
        retriedPass: [{ file: 'b.test.ts', name: 'flaky one' }],
      }),
    );
    await bad(
      s.tool('report_check', { taskId: 'doesnotexist1', agentId, kind: 'test', status: 'passed', command: 'x' }),
    );
    await bad(s.tool('report_check', { taskId: t.id, agentId, kind: 'bogus', status: 'passed', command: 'x' }));
    await bad(s.tool('report_check', { taskId: t.id, agentId, kind: 'test', status: 'passed' }));
    await ok(s.tool('get_task', { taskId: t.id }));
    s.db(['acceptance_criteria']);
  },
);

parity(target, ['mcp:add_links'], 'mcp add_links: file-overlap warnings', async (s) => {
  const a = await boot(s, 'Parity Link Overlap Project');
  const b = await boot(s, 'Parity Link Overlap Project', 'agent-b');
  const t1 = await ok(s.tool('create_task', { agentId: a.agentId, title: 'Overlap one' }));
  const t2 = await ok(s.tool('create_task', { agentId: b.agentId, title: 'Overlap two' }));
  await ok(s.tool('claim_task', { taskId: t1.id, agentId: a.agentId }));
  await ok(s.tool('claim_task', { taskId: t2.id, agentId: b.agentId }));
  await ok(s.tool('add_links', { taskId: t1.id, agentId: a.agentId, files: ['src/shared.ts'] }));
  // Second task links the same file: the ack carries `warnings`.
  const r = await ok(
    s.tool('add_links', { taskId: t2.id, agentId: b.agentId, files: ['src/shared.ts', 'src/own.ts'] }),
  );
  if (!Array.isArray(r.warnings) || r.warnings.length !== 1)
    throw new Error(`expected one warning: ${JSON.stringify(r)}`);
  s.db(['note_entries']);
});
