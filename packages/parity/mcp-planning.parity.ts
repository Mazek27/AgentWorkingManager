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

type Res = { isError?: boolean; rpcError?: unknown; structuredContent?: any };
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
  ['mcp:list_labels', 'mcp:set_label', 'mcp:delete_label'],
  'mcp labels: set, recolour, use, list, delete',
  async (s) => {
    const { agentId, projectId } = await boot(s, 'Parity Labels Project');
    await ok(s.tool('list_labels', { projectId }));
    await ok(s.tool('set_label', { projectId, agentId, name: 'bug', color: 'red' }));
    await ok(s.tool('set_label', { agentId, name: 'bug', color: 'blue' }));
    await ok(s.tool('set_label', { projectId, name: 'chore' }));
    await bad(s.tool('set_label', { projectId, agentId, name: 'bad', color: 'plaid' }));
    await bad(s.tool('set_label', { projectId, agentId, name: '' }));
    await bad(s.tool('set_label', { projectId, agentId }));
    await bad(s.tool('set_label', { projectId: 'doesnotexist1', name: 'x' }));
    await ok(s.tool('create_task', { agentId, title: 'Labelled', labels: ['bug'] }));
    await bad(s.tool('create_task', { agentId, title: 'Unknown label', labels: ['newlabel'] }));
    await ok(s.tool('list_tasks', { projectId, label: 'bug' }));
    await ok(s.tool('list_labels', { agentId }));
    await ok(s.tool('delete_label', { projectId, agentId, name: 'chore' }));
    await bad(s.tool('delete_label', { projectId, agentId, name: 'chore' }));
    await bad(s.tool('delete_label', { projectId, agentId }));
    await bad(s.tool('list_labels', { projectId: 'doesnotexist1' }));
    await ok(s.tool('list_labels', { projectId }));
    s.db(['labels', 'task_labels']);
  },
);

parity(
  target,
  ['mcp:list_app_types', 'mcp:set_app_type', 'mcp:delete_app_type'],
  'mcp app types: set, recolour, use, list, delete',
  async (s) => {
    const { agentId, projectId } = await boot(s, 'Parity AppTypes Project');
    await ok(s.tool('list_app_types', { projectId }));
    await ok(s.tool('set_app_type', { projectId, agentId, name: 'web', color: 'teal' }));
    await ok(s.tool('set_app_type', { agentId, name: 'web', color: 'pink' }));
    await ok(s.tool('set_app_type', { projectId, name: 'cli' }));
    await bad(s.tool('set_app_type', { projectId, agentId, name: 'x', color: 'plaid' }));
    await bad(s.tool('set_app_type', { projectId, agentId, name: '' }));
    await bad(s.tool('set_app_type', { projectId, agentId }));
    await bad(s.tool('set_app_type', { projectId: 'doesnotexist1', name: 'x' }));
    await ok(s.tool('create_task', { agentId, title: 'Typed task', appType: 'web' }));
    await ok(s.tool('list_tasks', { projectId, appType: 'web' }));
    await ok(s.tool('list_app_types', { agentId }));
    await ok(s.tool('delete_app_type', { projectId, agentId, name: 'cli' }));
    await bad(s.tool('delete_app_type', { projectId, agentId, name: 'cli' }));
    await bad(s.tool('delete_app_type', { projectId, agentId }));
    await bad(s.tool('list_app_types', { projectId: 'doesnotexist1' }));
    await ok(s.tool('list_app_types', { projectId }));
    s.db(['app_types']);
  },
);

parity(
  target,
  ['mcp:list_fields', 'mcp:define_field', 'mcp:set_field'],
  'mcp custom fields: define, change flags, set values, errors',
  async (s) => {
    const { agentId, projectId } = await boot(s, 'Parity Fields Project');
    await ok(s.tool('list_fields', { projectId }));
    await ok(
      s.tool('define_field', {
        projectId,
        agentId,
        name: 'Severity',
        type: 'choice',
        options: ['low', 'high'],
        onCard: true,
      }),
    );
    await ok(s.tool('define_field', { agentId, name: 'Effort', type: 'number', filterable: true }));
    await ok(s.tool('define_field', { projectId, name: 'Notes', type: 'text' }));
    await ok(s.tool('define_field', { projectId, name: 'Flag', type: 'boolean' }));
    await ok(s.tool('define_field', { projectId, name: 'Tags', type: 'multi_choice', options: ['a', 'b'] }));
    await ok(s.tool('define_field', { projectId, name: 'Due', type: 'date', inList: true }));
    // Existing field: flags change, options are only added.
    await ok(s.tool('define_field', { projectId, agentId, name: 'Severity', options: ['critical'], onCard: false }));
    await bad(s.tool('define_field', { projectId, agentId, name: 'Fresh' }));
    await bad(s.tool('define_field', { projectId, agentId, name: 'FreshChoice', type: 'choice' }));
    await bad(s.tool('define_field', { projectId, agentId, name: 'Severity', type: 'number' }));
    await bad(s.tool('define_field', { projectId, agentId, name: 'X', type: 'bogus' }));
    await bad(s.tool('define_field', { projectId, agentId }));
    await bad(s.tool('define_field', { projectId: 'doesnotexist1', name: 'X', type: 'text' }));
    await ok(s.tool('list_fields', { projectId: 'doesnotexist1' })); // an unknown project lists nothing
    await ok(s.tool('list_fields', { agentId }));
    const t = await ok(s.tool('create_task', { agentId, title: 'Field host', fields: { Severity: 'high' } }));
    await ok(s.tool('set_field', { taskId: t.id, agentId, name: 'Effort', value: 5 }));
    await ok(s.tool('set_field', { taskId: t.id, name: 'Notes', value: 'hello' }));
    await ok(s.tool('set_field', { taskId: t.id, name: 'Flag', value: true }));
    await ok(s.tool('set_field', { taskId: t.id, name: 'Tags', value: ['a', 'b'] }));
    await ok(s.tool('set_field', { taskId: t.id, name: 'Due', value: '2030-05-06' }));
    await ok(s.tool('set_field', { taskId: t.id, name: 'Effort', value: null }));
    await bad(s.tool('set_field', { taskId: t.id, agentId, name: 'Severity', value: 'nonsense' }));
    await bad(s.tool('set_field', { taskId: t.id, agentId, name: 'Effort', value: 'not a number' }));
    await bad(s.tool('set_field', { taskId: t.id, agentId, name: 'NoSuchField', value: 1 }));
    await bad(s.tool('set_field', { taskId: 'doesnotexist1', agentId, name: 'Effort', value: 1 }));
    await bad(s.tool('set_field', { taskId: t.id, agentId, name: 'Effort' }));
    await ok(s.tool('get_task', { taskId: t.id }));
    await ok(s.tool('list_tasks', { projectId, fields: { Severity: 'high' } }));
    s.db(['field_definitions', 'field_values']);
  },
);

parity(
  target,
  ['mcp:list_milestones', 'mcp:set_milestone', 'mcp:delete_milestone'],
  'mcp milestones: set, update, use, list, delete',
  async (s) => {
    const { agentId, projectId } = await boot(s, 'Parity Milestones Project');
    await ok(s.tool('list_milestones', { projectId }));
    await ok(
      s.tool('set_milestone', { projectId, agentId, name: 'v1', description: 'First release', dueDate: '2030-03-01' }),
    );
    await ok(s.tool('set_milestone', { agentId, name: 'v1', description: 'First release (edited)' }));
    await ok(s.tool('set_milestone', { projectId, name: 'v2', dueDate: null }));
    await ok(s.tool('set_app_type', { projectId, name: 'web' }));
    await ok(s.tool('set_milestone', { projectId, name: 'v3', appType: 'web' }));
    await bad(s.tool('set_milestone', { projectId, agentId, name: 'bad', dueDate: 'tomorrow' }));
    await bad(s.tool('set_milestone', { projectId, agentId, name: '' }));
    await bad(s.tool('set_milestone', { projectId, agentId }));
    await bad(s.tool('set_milestone', { projectId, agentId, name: 'bad', appType: 'no-such-app' }));
    await bad(s.tool('set_milestone', { projectId: 'doesnotexist1', name: 'x' }));
    await ok(s.tool('create_task', { agentId, title: 'In v1', milestone: 'v1' }));
    await ok(s.tool('list_tasks', { projectId, milestone: 'v1' }));
    await ok(s.tool('list_milestones', { agentId }));
    await ok(s.tool('delete_milestone', { projectId, agentId, name: 'v2' }));
    await bad(s.tool('delete_milestone', { projectId, agentId, name: 'v2' }));
    await bad(s.tool('delete_milestone', { projectId, agentId }));
    await bad(s.tool('list_milestones', { projectId: 'doesnotexist1' }));
    s.db(['milestones']);
  },
  // The forecast (etaDate, risk) depends on the current date.
  { volatile: ['etaDate', 'risk', 'forecast'] },
);

parity(
  target,
  ['mcp:list_sprints', 'mcp:set_sprint', 'mcp:complete_sprint'],
  'mcp sprints: set, start, use, complete, errors',
  async (s) => {
    const { agentId, projectId } = await boot(s, 'Parity Sprints Project');
    await ok(s.tool('list_sprints', { projectId }));
    await ok(
      s.tool('set_sprint', {
        projectId,
        agentId,
        name: 'S1',
        goal: 'Ship it',
        startDate: '2030-01-01',
        endDate: '2030-01-14',
        capacityHours: 40,
      }),
    );
    await ok(s.tool('set_sprint', { agentId, name: 'S1', goal: 'Ship it for real' }));
    await ok(s.tool('set_sprint', { projectId, name: 'S2', goal: null, capacityHours: null }));
    await bad(s.tool('set_sprint', { projectId, agentId, name: 'bad', startDate: 'soon' }));
    await bad(s.tool('set_sprint', { projectId, agentId, name: 'bad', capacityHours: 0 }));
    await bad(
      s.tool('set_sprint', { projectId, agentId, name: 'bad', startDate: '2030-02-10', endDate: '2030-02-01' }),
    );
    await bad(s.tool('set_sprint', { projectId, agentId }));
    await bad(s.tool('set_sprint', { projectId: 'doesnotexist1', name: 'x' }));
    const t1 = await ok(s.tool('create_task', { agentId, title: 'In S1', sprint: 'S1' }));
    await ok(s.tool('create_task', { agentId, title: 'In S1 too', sprint: 'S1' }));
    await ok(s.tool('update_task', { taskId: t1.id, agentId, status: 'in_progress' }));
    await ok(s.tool('list_tasks', { projectId, sprint: 'S1' }));
    await ok(s.tool('set_sprint', { projectId, agentId, name: 'S1', start: true }));
    // One active sprint per project.
    await bad(s.tool('set_sprint', { projectId, agentId, name: 'S2', start: true }));
    await ok(s.tool('list_sprints', { agentId }));
    await bad(s.tool('complete_sprint', { projectId, agentId, name: 'S1' }));
    await bad(s.tool('complete_sprint', { projectId, agentId, name: 'S1', openTasks: 'move' }));
    await bad(
      s.tool('complete_sprint', { projectId, agentId, name: 'S1', openTasks: 'move', toSprint: 'no-such-sprint' }),
    );
    await bad(s.tool('complete_sprint', { projectId, agentId, name: 'S1', openTasks: 'discard' }));
    await bad(s.tool('complete_sprint', { projectId, agentId, name: 'nosuchsprint', openTasks: 'keep' }));
    await bad(s.tool('complete_sprint', { projectId, agentId, name: 'S2', openTasks: 'keep' }));
    await ok(s.tool('complete_sprint', { projectId, agentId, name: 'S1', openTasks: 'move', toSprint: 'S2' }));
    await ok(s.tool('list_sprints', { projectId }));
    await ok(s.tool('list_tasks', { projectId, sprint: 'S2' }));
    await ok(s.tool('set_sprint', { projectId, agentId, name: 'S2', start: true }));
    await ok(s.tool('complete_sprint', { projectId, agentId, openTasks: 'backlog' }));
    await bad(s.tool('complete_sprint', { projectId, agentId, openTasks: 'keep' }));
    await bad(s.tool('list_sprints', { projectId: 'doesnotexist1' }));
    s.db(['sprints']);
  },
  // daysLeft counts the days from today to the end date.
  { volatile: ['daysLeft'] },
);

parity(
  target,
  ['mcp:list_templates', 'mcp:set_template', 'mcp:delete_template'],
  'mcp templates: set, use with params, list, delete',
  async (s) => {
    const { agentId, projectId } = await boot(s, 'Parity Templates Project');
    await ok(s.tool('list_templates', { projectId }));
    await ok(s.tool('set_label', { projectId, name: 'release' }));
    await ok(
      s.tool('set_template', {
        projectId,
        agentId,
        name: 'release',
        description: 'Cut a release',
        subtasks: ['Bump version', { title: 'Tag {{version}}', estimate: 'S', model: 'haiku' }],
        labels: ['release'],
        taskDescription: 'Release {{version}}',
        criteria: ['Tagged'],
        priority: 'p1',
        params: [{ name: 'version', description: 'Version to release', required: true }],
        verification: ['Release page exists'],
      }),
    );
    await ok(s.tool('set_template', { agentId, name: 'tiny', subtasks: ['One step'] }));
    await ok(s.tool('set_template', { projectId, name: 'tiny', subtasks: ['One step', 'Two steps'], labels: [] }));
    await bad(s.tool('set_template', { projectId, agentId, name: 'nosteps', subtasks: [] }));
    await bad(s.tool('set_template', { projectId, agentId, name: 'nosteps' }));
    await bad(s.tool('set_template', { projectId, agentId, subtasks: ['x'] }));
    await bad(s.tool('set_template', { projectId: 'doesnotexist1', name: 'x', subtasks: ['x'] }));
    await ok(s.tool('list_templates', { agentId }));
    await ok(
      s.tool('create_task', {
        agentId,
        title: 'Release 1.2',
        template: 'release',
        templateParams: { version: '1.2.0' },
        view: 'full', // teaches the normaliser the label id the db dump shows
      }),
    );
    await bad(s.tool('create_task', { agentId, title: 'Release without params', template: 'release' }));
    await ok(s.tool('delete_template', { projectId, agentId, name: 'tiny' }));
    await bad(s.tool('delete_template', { projectId, agentId, name: 'tiny' }));
    await bad(s.tool('delete_template', { projectId, agentId }));
    await bad(s.tool('list_templates', { projectId: 'doesnotexist1' }));
    await ok(s.tool('list_templates', { projectId }));
    s.db(['task_templates']);
  },
);

parity(
  target,
  ['mcp:list_schedules', 'mcp:set_schedule', 'mcp:run_schedule', 'mcp:delete_schedule'],
  'mcp schedules: set, update, run, list, delete',
  async (s) => {
    const { agentId, projectId } = await boot(s, 'Parity Schedules Project');
    await ok(s.tool('list_schedules', { projectId }));
    await ok(s.tool('set_label', { projectId, name: 'routine' }));
    await ok(
      s.tool('set_schedule', {
        projectId,
        agentId,
        name: 'weekly',
        cron: '0 9 * * 1',
        timezone: 'UTC',
        title: 'Weekly review',
        description: 'Look back',
        labels: ['routine'],
      }),
    );
    await ok(s.tool('set_schedule', { agentId, name: 'weekly', enabled: false }));
    await ok(s.tool('set_schedule', { projectId, name: 'weekly', description: null, template: null, milestone: null }));
    await bad(s.tool('set_schedule', { projectId, agentId, name: 'new-without-cron', title: 'x' }));
    await bad(s.tool('set_schedule', { projectId, agentId, name: 'bad-cron', cron: 'not a cron', title: 'x' }));
    await bad(
      s.tool('set_schedule', {
        projectId,
        agentId,
        name: 'bad-tz',
        cron: '0 9 * * 1',
        timezone: 'Mars/Base',
        title: 'x',
      }),
    );
    await bad(
      s.tool('set_schedule', {
        projectId,
        agentId,
        name: 'bad-template',
        cron: '0 9 * * 1',
        title: 'x',
        template: 'nope',
      }),
    );
    await bad(s.tool('set_schedule', { projectId, agentId }));
    await bad(s.tool('set_schedule', { projectId: 'doesnotexist1', name: 'x', cron: '0 9 * * 1', title: 'x' }));
    await ok(s.tool('list_schedules', { agentId }));
    // run_schedule titles the task with the current date: scrub it before it is recorded.
    const today = new Date().toISOString().slice(0, 10);
    const run = await s.target.tool('run_schedule', { projectId, agentId, name: 'weekly' });
    const scrub = (v: unknown) => JSON.parse(JSON.stringify(v).split(today).join('<today>'));
    s.record('run_schedule', { isError: run.isError ?? false, structuredContent: scrub(run.structuredContent) });
    await bad(s.tool('run_schedule', { projectId, agentId, name: 'nosuchschedule' }));
    await bad(s.tool('run_schedule', { projectId, agentId }));
    await ok(s.tool('delete_schedule', { projectId, agentId, name: 'weekly' }));
    await bad(s.tool('delete_schedule', { projectId, agentId, name: 'weekly' }));
    await bad(s.tool('delete_schedule', { projectId, agentId }));
    await bad(s.tool('list_schedules', { projectId: 'doesnotexist1' }));
    await ok(s.tool('list_schedules', { projectId }));
  },
  // nextRunAt / lastRunAt are real timestamps; the date inside titles is scrubbed by hand.
  { volatile: ['nextRunAt', 'lastRunAt', 'lastRunDate'] },
);
