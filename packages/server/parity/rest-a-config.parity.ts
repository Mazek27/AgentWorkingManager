import {
  AppTypeSchema,
  CustomFieldSchema,
  DecisionSchema,
  LabelSchema,
  MilestoneSchema,
  NumberReservationSchema,
  SavedViewSchema,
  ScheduleSchema,
  SprintSchema,
  TaskTemplateSchema,
} from '@awm/shared';
import { idOf, mkProject, st } from './rest-a-util.js';
import { parity, useTarget } from './scenario.js';

const target = useTarget();

parity(
  target,
  [
    'GET /api/projects/:id/templates',
    'POST /api/projects/:id/templates',
    'PATCH /api/templates/:id',
    'DELETE /api/templates/:id',
  ],
  'templates create list update delete',
  async (s) => {
    const p = await mkProject(s, 'Templates Project');
    st(await s.rest('POST', `/api/projects/${p}/labels`, { name: 'bug', color: 'red' }), 201);
    st(await s.rest('POST', `/api/projects/${p}/app-types`, { name: 'web' }), 201);
    st(await s.rest('GET', `/api/projects/${p}/templates`), 200);
    st(await s.rest('POST', `/api/projects/${p}/templates`, {}), 400);
    st(await s.rest('POST', `/api/projects/${p}/templates`, { name: 'Empty', subtasks: [] }), 400);
    const t = idOf(
      st(
        await s.rest(
          'POST',
          `/api/projects/${p}/templates`,
          {
            name: 'Release',
            description: 'ship it',
            subtasks: ['Build', { title: 'Test', estimate: 'S', model: 'sonnet' }],
            labels: ['bug'],
            taskDescription: 'Release {{version}}',
            criteria: ['Tagged'],
            priority: 'p1',
            appType: 'web',
            params: [{ name: 'version', required: true }],
          },
          { schema: TaskTemplateSchema },
        ),
        201,
      ),
    );
    st(await s.rest('POST', `/api/projects/${p}/templates`, { name: 'release', subtasks: ['dup'] }), 409);
    st(
      await s.rest('POST', `/api/projects/${p}/templates`, { name: 'Bad Label', subtasks: ['x'], labels: ['nolabel'] }),
      404,
    );
    st(await s.rest('GET', `/api/projects/${p}/templates`), 200);
    st(
      await s.rest(
        'PATCH',
        `/api/templates/${t}`,
        { description: null, subtasks: ['Only step'], priority: null },
        { schema: TaskTemplateSchema },
      ),
      200,
    );
    st(await s.rest('PATCH', `/api/templates/${t}`, { name: '' }), 400);
    st(await s.rest('PATCH', '/api/templates/nosuchtemplate', { name: 'x' }), 404);
    st(await s.rest('DELETE', `/api/templates/${t}`), 204);
    st(await s.rest('DELETE', `/api/templates/${t}`), 404);
    st(await s.rest('GET', '/api/projects/nosuchproject/templates'), 404);
    st(await s.rest('POST', '/api/projects/nosuchproject/templates', { name: 'x', subtasks: ['y'] }), 404);
    s.db(['task_templates']);
  },
);

parity(
  target,
  [
    'GET /api/projects/:id/milestones',
    'GET /api/projects/:id/milestones/page',
    'POST /api/projects/:id/milestones',
    'GET /api/milestones/:id/forecast',
    'PATCH /api/milestones/:id',
    'DELETE /api/milestones/:id',
  ],
  'milestones create page forecast update delete',
  async (s) => {
    const p = await mkProject(s, 'Milestones Project');
    st(await s.rest('GET', `/api/projects/${p}/milestones`), 200);
    st(await s.rest('POST', `/api/projects/${p}/milestones`, {}), 400);
    st(await s.rest('POST', `/api/projects/${p}/milestones`, { name: 'M', dueDate: '31-12-2030' }), 400);
    const a = idOf(
      st(
        await s.rest(
          'POST',
          `/api/projects/${p}/milestones`,
          { name: 'Alpha', description: 'first', dueDate: '2030-01-31' },
          { schema: MilestoneSchema },
        ),
        201,
      ),
    );
    const b = idOf(st(await s.rest('POST', `/api/projects/${p}/milestones`, { name: 'Beta' }), 201));
    st(await s.rest('POST', `/api/projects/${p}/milestones`, { name: 'alpha' }), 409);
    st(await s.rest('POST', `/api/projects/${p}/milestones`, { name: 'Typed', appType: 'nosuchtype' }), 404);
    // Tasks in the milestones give the forecast and the counts something to count.
    const mk = async (title: string, milestoneId: string, extra: Record<string, unknown> = {}) =>
      idOf(st(await s.rest('POST', '/api/tasks', { projectId: p, title, milestoneId, ...extra }), 201));
    const t1 = await mk('M task 1', a, { estimate: 'M' });
    await mk('M task 2', a);
    await mk('M task 3', b);
    st(await s.rest('PATCH', `/api/tasks/${t1}`, { status: 'done' }), 200);
    st(await s.rest('GET', `/api/projects/${p}/milestones`), 200);
    st(await s.rest('GET', `/api/projects/${p}/milestones/page?limit=1`), 200);
    await s.rest('GET', `/api/projects/${p}/milestones/page?limit=0`);
    await s.rest('GET', `/api/projects/${p}/milestones/page?cursor=garbage`);
    st(await s.rest('GET', '/api/projects/nosuchproject/milestones/page'), 404);
    st(await s.rest('GET', '/api/projects/nosuchproject/milestones'), 404);
    st(await s.rest('GET', `/api/milestones/${a}/forecast`), 200);
    st(await s.rest('GET', '/api/milestones/nosuchmilestone/forecast'), 404);
    st(
      await s.rest(
        'PATCH',
        `/api/milestones/${a}`,
        { name: 'Alpha 2', description: null, dueDate: null },
        { schema: MilestoneSchema },
      ),
      200,
    );
    st(await s.rest('PATCH', `/api/milestones/${a}`, { name: 'Beta' }), 409);
    st(await s.rest('PATCH', `/api/milestones/${a}`, { dueDate: 'soon' }), 400);
    st(await s.rest('PATCH', '/api/milestones/nosuchmilestone', { name: 'x' }), 404);
    st(await s.rest('DELETE', `/api/milestones/${b}`), 204);
    st(await s.rest('DELETE', `/api/milestones/${b}`), 404);
    st(await s.rest('GET', `/api/projects/${p}/milestones`), 200);
    s.db(['milestones']);
  },
  { volatile: ['etaDate'] },
);

parity(
  target,
  [
    'GET /api/projects/:id/sprints',
    'POST /api/projects/:id/sprints',
    'PATCH /api/sprints/:id',
    'POST /api/sprints/:id/start',
    'POST /api/sprints/:id/complete',
    'DELETE /api/sprints/:id',
  ],
  'sprints plan start complete delete',
  async (s) => {
    const p = await mkProject(s, 'Sprints Project');
    st(await s.rest('GET', `/api/projects/${p}/sprints`), 200);
    st(await s.rest('POST', `/api/projects/${p}/sprints`, {}), 400);
    st(await s.rest('POST', `/api/projects/${p}/sprints`, { name: 'active' }), 400);
    st(
      await s.rest('POST', `/api/projects/${p}/sprints`, {
        name: 'Backwards',
        startDate: '2030-02-10',
        endDate: '2030-02-01',
      }),
      400,
    );
    const one = idOf(
      st(
        await s.rest(
          'POST',
          `/api/projects/${p}/sprints`,
          { name: 'Sprint 1', goal: 'learn', startDate: '2030-01-01', endDate: '2030-01-14', capacityHours: 40 },
          { schema: SprintSchema.partial() },
        ),
        201,
      ),
    );
    const two = idOf(
      st(
        await s.rest('POST', `/api/projects/${p}/sprints`, {
          name: 'Sprint 2',
          startDate: '2030-01-15',
          endDate: '2030-01-28',
        }),
        201,
      ),
    );
    const three = idOf(
      st(
        await s.rest('POST', `/api/projects/${p}/sprints`, {
          name: 'Sprint 3',
          startDate: '2030-01-29',
          endDate: '2030-02-11',
        }),
        201,
      ),
    );
    st(await s.rest('POST', `/api/projects/${p}/sprints`, { name: 'sprint 1' }), 409);
    const mk = async (title: string, sprintId: string) =>
      idOf(st(await s.rest('POST', '/api/tasks', { projectId: p, title, sprintId }), 201));
    const t1 = await mk('Sprint task 1', one);
    await mk('Sprint task 2', one);
    st(await s.rest('PATCH', `/api/tasks/${t1}`, { status: 'done' }), 200);
    st(await s.rest('PATCH', `/api/sprints/${one}`, { goal: null, capacityHours: null, name: 'Sprint One' }), 200);
    st(await s.rest('PATCH', `/api/sprints/${one}`, { endDate: '2029-12-01' }), 400);
    st(await s.rest('PATCH', '/api/sprints/nosuchsprint', { name: 'x' }), 404);
    st(await s.rest('POST', `/api/sprints/${one}/start`), 200);
    st(await s.rest('POST', `/api/sprints/${one}/start`), 409);
    st(await s.rest('POST', `/api/sprints/${two}/start`), 409);
    st(await s.rest('POST', '/api/sprints/nosuchsprint/start'), 404);
    st(await s.rest('GET', `/api/projects/${p}/sprints`), 200);
    st(await s.rest('POST', `/api/sprints/${one}/complete`, {}), 400);
    st(await s.rest('POST', `/api/sprints/${one}/complete`, { openTasks: 'move' }), 400);
    st(await s.rest('POST', `/api/sprints/${one}/complete`, { openTasks: 'move', toSprintId: 'nosuchsprint' }), 404);
    st(await s.rest('POST', `/api/sprints/${one}/complete`, { openTasks: 'move', toSprintId: two }), 200);
    st(await s.rest('POST', `/api/sprints/${one}/complete`, { openTasks: 'backlog' }), 409);
    st(await s.rest('PATCH', `/api/sprints/${one}`, { name: 'Closed' }), 409);
    st(await s.rest('POST', `/api/sprints/${two}/start`), 200);
    st(await s.rest('POST', `/api/sprints/${two}/complete`, { openTasks: 'backlog' }), 200);
    st(await s.rest('POST', '/api/sprints/nosuchsprint/complete', { openTasks: 'keep' }), 404);
    st(await s.rest('DELETE', `/api/sprints/${three}`), 204);
    st(await s.rest('DELETE', `/api/sprints/${three}`), 404);
    st(await s.rest('GET', `/api/projects/${p}/sprints`), 200);
    st(await s.rest('GET', '/api/projects/nosuchproject/sprints'), 404);
    st(await s.rest('POST', '/api/projects/nosuchproject/sprints', { name: 'x' }), 404);
    s.db(['sprints']);
  },
);

parity(
  target,
  [
    'GET /api/projects/:id/schedules',
    'POST /api/projects/:id/schedules',
    'PATCH /api/schedules/:id',
    'POST /api/schedules/:id/run',
    'DELETE /api/schedules/:id',
  ],
  'schedules create update run delete',
  async (s) => {
    const p = await mkProject(s, 'Schedules Project');
    st(await s.rest('POST', `/api/projects/${p}/labels`, { name: 'chore' }), 201);
    st(await s.rest('POST', `/api/projects/${p}/templates`, { name: 'Weekly', subtasks: ['a', 'b'] }), 201);
    st(await s.rest('POST', `/api/projects/${p}/milestones`, { name: 'Ops' }), 201);
    st(await s.rest('GET', `/api/projects/${p}/schedules`), 200);
    st(await s.rest('POST', `/api/projects/${p}/schedules`, {}), 400);
    st(await s.rest('POST', `/api/projects/${p}/schedules`, { name: 'Bad', cron: 'not a cron', title: 'x' }), 400);
    st(
      await s.rest('POST', `/api/projects/${p}/schedules`, {
        name: 'Bad Zone',
        cron: '0 9 * * 1',
        timezone: 'Mars/Base',
        title: 'x',
      }),
      400,
    );
    const sch = idOf(
      st(
        await s.rest(
          'POST',
          `/api/projects/${p}/schedules`,
          {
            name: 'Weekly review',
            cron: '0 9 * * 1',
            timezone: 'UTC',
            title: 'Weekly review',
            description: 'look around',
            template: 'Weekly',
            milestone: 'Ops',
            labels: ['chore'],
          },
          { schema: ScheduleSchema },
        ),
        201,
      ),
    );
    st(
      await s.rest('POST', `/api/projects/${p}/schedules`, { name: 'weekly REVIEW', cron: '0 9 * * 2', title: 'dup' }),
      409,
    );
    st(
      await s.rest('POST', `/api/projects/${p}/schedules`, {
        name: 'Bad Template',
        cron: '0 9 * * 2',
        title: 't',
        template: 'nosuch',
      }),
      404,
    );
    st(await s.rest('GET', `/api/projects/${p}/schedules`), 200);
    st(
      await s.rest(
        'PATCH',
        `/api/schedules/${sch}`,
        { enabled: false, description: null, template: null, labels: [] },
        { schema: ScheduleSchema },
      ),
      200,
    );
    st(await s.rest('PATCH', `/api/schedules/${sch}`, { cron: 'nope' }), 400);
    st(await s.rest('PATCH', '/api/schedules/nosuchschedule', { enabled: true }), 404);
    // The task title carries the run date (today): that date is replaced, the rest is compared.
    const run = st(await s.target.rest('POST', `/api/schedules/${sch}/run`), 201);
    s.record('POST /api/schedules/:id/run', {
      status: run.status,
      body: JSON.parse(JSON.stringify(run.body).replace(/\d{4}-\d{2}-\d{2}(?!T)/g, '<date>')),
    });
    st(await s.rest('POST', '/api/schedules/nosuchschedule/run'), 404);
    st(await s.rest('DELETE', `/api/schedules/${sch}`), 204);
    st(await s.rest('DELETE', `/api/schedules/${sch}`), 404);
    st(await s.rest('GET', '/api/projects/nosuchproject/schedules'), 404);
    st(
      await s.rest('POST', '/api/projects/nosuchproject/schedules', { name: 'x', cron: '0 9 * * 1', title: 'y' }),
      404,
    );
  },
  { volatile: ['nextRunAt', 'lastRunAt'] },
);

parity(
  target,
  [
    'GET /api/projects/:id/decisions',
    'POST /api/projects/:id/decisions',
    'GET /api/decisions/:id',
    'PATCH /api/decisions/:id',
    'PUT /api/decisions/:id/vote',
    'DELETE /api/decisions/:id/vote',
    'GET /api/decisions/:id/votes',
  ],
  'decisions create list update vote',
  async (s) => {
    const p = await mkProject(s, 'Decisions Project');
    const task = idOf(st(await s.rest('POST', '/api/tasks', { projectId: p, title: 'Decision task' }), 201));
    st(await s.rest('GET', `/api/projects/${p}/decisions`), 200);
    st(await s.rest('POST', `/api/projects/${p}/decisions`, {}), 400);
    const proposed = idOf(
      st(
        await s.rest(
          'POST',
          `/api/projects/${p}/decisions`,
          {
            title: 'Use SQLite',
            context: 'embedded',
            decision: 'We use SQLite',
            consequences: 'single file',
            taskId: task,
          },
          { schema: DecisionSchema },
        ),
        201,
      ),
    );
    const accepted = idOf(
      st(
        await s.rest('POST', `/api/projects/${p}/decisions`, {
          title: 'Use Hono',
          decision: 'We use Hono',
          status: 'accepted',
        }),
        201,
      ),
    );
    st(
      await s.rest('POST', `/api/projects/${p}/decisions`, { title: 'Bad task', decision: 'x', taskId: 'nosuchtask' }),
      404,
    );
    st(
      await s.rest('POST', `/api/projects/${p}/decisions`, {
        title: 'Bad supersede',
        decision: 'x',
        supersedesId: proposed,
      }),
      409,
    );
    st(
      await s.rest('POST', `/api/projects/${p}/decisions`, {
        title: 'Use Axum',
        decision: 'We use Axum',
        supersedesId: accepted,
      }),
      201,
    );
    st(await s.rest('GET', `/api/projects/${p}/decisions`), 200);
    st(await s.rest('GET', `/api/projects/${p}/decisions?status=proposed`), 200);
    st(await s.rest('GET', `/api/projects/${p}/decisions?taskId=${task}`), 200);
    st(await s.rest('GET', `/api/projects/${p}/decisions?status=bogus`), 400);
    st(await s.rest('GET', '/api/projects/nosuchproject/decisions'), 404);
    st(await s.rest('POST', '/api/projects/nosuchproject/decisions', { title: 'x', decision: 'y' }), 404);
    st(await s.rest('GET', `/api/decisions/${proposed}`, undefined, { schema: DecisionSchema }), 200);
    st(await s.rest('GET', '/api/decisions/nosuchdecision'), 404);
    st(
      await s.rest('PATCH', `/api/decisions/${proposed}`, { title: 'Use SQLite WAL', context: '', taskId: null }),
      200,
    );
    st(await s.rest('PATCH', `/api/decisions/${proposed}`, { title: '' }), 400);
    st(await s.rest('PATCH', `/api/decisions/${accepted}`, { title: 'locked' }), 409);
    st(await s.rest('PATCH', '/api/decisions/nosuchdecision', { title: 'x' }), 404);
    st(await s.rest('PUT', `/api/decisions/${proposed}/vote`, { vote: 'for' }), 200);
    st(await s.rest('PUT', `/api/decisions/${proposed}/vote`, { vote: 'against' }), 200);
    st(await s.rest('PUT', `/api/decisions/${proposed}/vote`, { vote: 'maybe' }), 400);
    st(await s.rest('PUT', '/api/decisions/nosuchdecision/vote', { vote: 'for' }), 404);
    st(await s.rest('GET', `/api/decisions/${proposed}/votes`), 200);
    st(await s.rest('GET', '/api/decisions/nosuchdecision/votes'), 404);
    st(await s.rest('DELETE', `/api/decisions/${proposed}/vote`), 200);
    st(await s.rest('DELETE', '/api/decisions/nosuchdecision/vote'), 404);
    st(await s.rest('GET', `/api/decisions/${proposed}/votes`), 200);
    st(await s.rest('PATCH', `/api/decisions/${proposed}`, { status: 'accepted' }), 200);
    st(await s.rest('PATCH', `/api/decisions/${proposed}`, { status: 'rejected' }), 409);
    st(await s.rest('GET', `/api/projects/${p}/decisions`), 200);
    s.db(['decisions', 'decision_votes']);
  },
);

parity(
  target,
  ['GET /api/projects/:id/fields', 'POST /api/projects/:id/fields', 'PATCH /api/fields/:id', 'DELETE /api/fields/:id'],
  'custom fields create list update delete',
  async (s) => {
    const p = await mkProject(s, 'Fields Project');
    st(await s.rest('GET', `/api/projects/${p}/fields`), 200);
    st(await s.rest('POST', `/api/projects/${p}/fields`, {}), 400);
    st(await s.rest('POST', `/api/projects/${p}/fields`, { name: 'Bad choice', type: 'choice' }), 400);
    st(
      await s.rest('POST', `/api/projects/${p}/fields`, { name: 'Bad text', type: 'text', options: [{ name: 'x' }] }),
      400,
    );
    const text = idOf(
      st(
        await s.rest(
          'POST',
          `/api/projects/${p}/fields`,
          { name: 'Customer', type: 'text', required: true },
          { schema: CustomFieldSchema },
        ),
        201,
      ),
    );
    const choice = st(
      await s.rest('POST', `/api/projects/${p}/fields`, {
        name: 'Severity',
        type: 'choice',
        options: [{ name: 'low' }, { name: 'high', color: 'red' }],
        filterable: true,
      }),
      201,
    );
    const choiceId = idOf(choice);
    const opts = (choice.body as { options: { id: string; name: string }[] }).options;
    for (const type of ['number', 'date', 'boolean']) {
      st(await s.rest('POST', `/api/projects/${p}/fields`, { name: `A ${type}`, type }), 201);
    }
    st(
      await s.rest('POST', `/api/projects/${p}/fields`, {
        name: 'multi',
        type: 'multi_choice',
        options: [{ name: 'a' }, { name: 'A' }],
      }),
      400,
    );
    st(await s.rest('POST', `/api/projects/${p}/fields`, { name: 'customer', type: 'text' }), 409);
    st(await s.rest('GET', `/api/projects/${p}/fields`), 200);
    st(
      await s.rest('PATCH', `/api/fields/${text}`, { name: 'Client', position: 3 }, { schema: CustomFieldSchema }),
      200,
    );
    st(await s.rest('PATCH', `/api/fields/${text}`, { type: 'number' }), 400);
    st(
      await s.rest('PATCH', `/api/fields/${choiceId}`, {
        options: [{ id: opts[0]?.id, name: 'minor' }, { name: 'critical' }],
      }),
      200,
    );
    st(await s.rest('PATCH', `/api/fields/${text}`, { options: [{ name: 'x' }] }), 409);
    st(await s.rest('PATCH', `/api/fields/${text}`, { archived: true }), 200);
    st(await s.rest('GET', `/api/projects/${p}/fields`), 200);
    st(await s.rest('GET', `/api/projects/${p}/fields?includeArchived=true`), 200);
    st(await s.rest('PATCH', '/api/fields/nosuchfield', { name: 'x' }), 404);
    st(await s.rest('DELETE', `/api/fields/${text}`), 204);
    st(await s.rest('DELETE', `/api/fields/${text}`), 404);
    st(await s.rest('GET', '/api/projects/nosuchproject/fields'), 404);
    st(await s.rest('POST', '/api/projects/nosuchproject/fields', { name: 'x', type: 'text' }), 404);
    s.db(['custom_fields']);
  },
);

parity(
  target,
  ['GET /api/projects/:id/labels', 'POST /api/projects/:id/labels', 'PATCH /api/labels/:id', 'DELETE /api/labels/:id'],
  'labels create list update delete',
  async (s) => {
    const p = await mkProject(s, 'Labels Project');
    st(await s.rest('GET', `/api/projects/${p}/labels`), 200);
    st(await s.rest('POST', `/api/projects/${p}/labels`, {}), 400);
    st(await s.rest('POST', `/api/projects/${p}/labels`, { name: 'x', color: 'plaid' }), 400);
    const a = idOf(
      st(await s.rest('POST', `/api/projects/${p}/labels`, { name: 'bug' }, { schema: LabelSchema.partial() }), 201),
    );
    st(await s.rest('POST', `/api/projects/${p}/labels`, { name: 'feature', color: 'green' }), 201);
    st(await s.rest('POST', `/api/projects/${p}/labels`, { name: 'BUG' }), 409);
    const task = idOf(
      st(await s.rest('POST', '/api/tasks', { projectId: p, title: 'Labelled', labels: ['bug'] }), 201),
    );
    st(await s.rest('GET', `/api/projects/${p}/labels`), 200);
    st(
      await s.rest('PATCH', `/api/labels/${a}`, { name: 'defect', color: 'orange' }, { schema: LabelSchema.partial() }),
      200,
    );
    st(await s.rest('PATCH', `/api/labels/${a}`, { name: 'feature' }), 409);
    st(await s.rest('PATCH', `/api/labels/${a}`, { color: 'plaid' }), 400);
    st(await s.rest('PATCH', '/api/labels/nosuchlabel', { name: 'x' }), 404);
    st(await s.rest('GET', `/api/tasks/${task}`), 200);
    st(await s.rest('DELETE', `/api/labels/${a}`), 204);
    st(await s.rest('DELETE', `/api/labels/${a}`), 404);
    st(await s.rest('GET', `/api/projects/${p}/labels`), 200);
    st(await s.rest('GET', '/api/projects/nosuchproject/labels'), 404);
    st(await s.rest('POST', '/api/projects/nosuchproject/labels', { name: 'x' }), 404);
    s.db(['labels', 'task_labels']);
  },
);

parity(
  target,
  [
    'GET /api/projects/:id/app-types',
    'POST /api/projects/:id/app-types',
    'PATCH /api/app-types/:id',
    'DELETE /api/app-types/:id',
  ],
  'app types create list update delete',
  async (s) => {
    const p = await mkProject(s, 'App Types Project');
    st(await s.rest('GET', `/api/projects/${p}/app-types`), 200);
    st(await s.rest('POST', `/api/projects/${p}/app-types`, {}), 400);
    const a = idOf(
      st(
        await s.rest('POST', `/api/projects/${p}/app-types`, { name: 'backend' }, { schema: AppTypeSchema.partial() }),
        201,
      ),
    );
    st(await s.rest('POST', `/api/projects/${p}/app-types`, { name: 'frontend', color: 'blue' }), 201);
    st(await s.rest('POST', `/api/projects/${p}/app-types`, { name: 'BACKEND' }), 409);
    st(await s.rest('POST', '/api/tasks', { projectId: p, title: 'Typed task', appType: 'backend' }), 201);
    st(await s.rest('GET', `/api/projects/${p}/app-types`), 200);
    st(await s.rest('PATCH', `/api/app-types/${a}`, { name: 'server', color: 'violet' }), 200);
    st(await s.rest('PATCH', `/api/app-types/${a}`, { name: 'frontend' }), 409);
    st(await s.rest('PATCH', `/api/app-types/${a}`, { color: 'plaid' }), 400);
    st(await s.rest('PATCH', '/api/app-types/nosuchtype', { name: 'x' }), 404);
    st(await s.rest('DELETE', `/api/app-types/${a}`), 204);
    st(await s.rest('DELETE', `/api/app-types/${a}`), 404);
    st(await s.rest('GET', `/api/projects/${p}/app-types`), 200);
    st(await s.rest('GET', '/api/projects/nosuchproject/app-types'), 404);
    st(await s.rest('POST', '/api/projects/nosuchproject/app-types', { name: 'x' }), 404);
    s.db(['app_types']);
  },
);

parity(
  target,
  [
    'GET /api/projects/:id/views',
    'POST /api/projects/:id/views',
    'PATCH /api/projects/:id/views/:viewId',
    'DELETE /api/projects/:id/views/:viewId',
  ],
  'saved views create list update delete',
  async (s) => {
    const p = await mkProject(s, 'Views Project');
    const other = await mkProject(s, 'Views Other');
    st(await s.rest('GET', `/api/projects/${p}/views`), 200);
    st(await s.rest('POST', `/api/projects/${p}/views`, {}), 400);
    st(await s.rest('POST', `/api/projects/${p}/views`, { name: 'Bad', tab: 'gantt', query: {} }), 400);
    st(await s.rest('POST', `/api/projects/${p}/views`, { name: 'Bad', tab: 'list', query: { nonsense: '1' } }), 400);
    const a = idOf(
      st(
        await s.rest(
          'POST',
          `/api/projects/${p}/views`,
          { name: 'Open P1', tab: 'list', query: { status: 'todo', priority: 'p1' } },
          { schema: SavedViewSchema },
        ),
        201,
      ),
    );
    const b = idOf(
      st(
        await s.rest('POST', `/api/projects/${p}/views`, { name: 'Board', tab: 'board', query: {}, isDefault: true }),
        201,
      ),
    );
    st(await s.rest('POST', `/api/projects/${p}/views`, { name: 'open p1', tab: 'list', query: {} }), 409);
    st(await s.rest('GET', `/api/projects/${p}/views`), 200);
    st(
      await s.rest(
        'PATCH',
        `/api/projects/${p}/views/${a}`,
        { isDefault: true, name: 'Open P1 first' },
        { schema: SavedViewSchema },
      ),
      200,
    );
    st(await s.rest('GET', `/api/projects/${p}/views`), 200);
    st(await s.rest('PATCH', `/api/projects/${p}/views/${a}`, { name: 'Board' }), 409);
    st(await s.rest('PATCH', `/api/projects/${p}/views/${a}`, { tab: 'gantt' }), 400);
    st(await s.rest('PATCH', `/api/projects/${p}/views/nosuchview`, { name: 'x' }), 404);
    st(await s.rest('PATCH', `/api/projects/${other}/views/${a}`, { name: 'x' }), 404);
    st(await s.rest('DELETE', `/api/projects/${other}/views/${a}`), 404);
    st(await s.rest('DELETE', `/api/projects/${p}/views/${b}`), 204);
    st(await s.rest('DELETE', `/api/projects/${p}/views/${b}`), 404);
    st(await s.rest('GET', `/api/projects/${p}/views`), 200);
    st(await s.rest('GET', '/api/projects/nosuchproject/views'), 404);
    st(await s.rest('POST', '/api/projects/nosuchproject/views', { name: 'x', tab: 'list', query: {} }), 404);
    s.db(['views']);
  },
);

parity(
  target,
  [
    'GET /api/projects/:id/counters',
    'POST /api/projects/:id/counters/:name/reserve',
    'POST /api/projects/:id/reservations/:rid/release',
  ],
  'number counters reserve list release',
  async (s) => {
    const p = await mkProject(s, 'Counters Project', { key: 'CNT' });
    const other = await mkProject(s, 'Counters Other', { key: 'CNO' });
    const task = idOf(st(await s.rest('POST', '/api/tasks', { projectId: p, title: 'Counter task' }), 201));
    const foreign = idOf(st(await s.rest('POST', '/api/tasks', { projectId: other, title: 'Foreign task' }), 201));
    st(await s.rest('GET', `/api/projects/${p}/counters`), 200);
    st(await s.rest('GET', `/api/projects/${p}/counters?counter=Bad_Name`), 400);
    st(await s.rest('POST', `/api/projects/${p}/counters/migration/reserve`, {}), 400);
    st(await s.rest('POST', `/api/projects/${p}/counters/Bad_Name/reserve`, { taskId: task }), 400);
    st(await s.rest('POST', `/api/projects/${p}/counters/migration/reserve`, { taskId: 'nosuchtask' }), 404);
    st(await s.rest('POST', `/api/projects/${p}/counters/migration/reserve`, { taskId: foreign }), 400);
    const first = st(
      await s.rest('POST', `/api/projects/${p}/counters/migration/reserve`, {
        taskId: task,
        floor: '12',
        note: 'schema',
      }),
      200,
    );
    st(await s.rest('POST', `/api/projects/${p}/counters/migration/reserve`, { taskId: task, floor: '12' }), 200);
    st(
      await s.rest('POST', `/api/projects/${p}/counters/migration/reserve`, { taskId: task, floor: '20', count: 2 }),
      200,
    );
    st(
      await s.rest('POST', `/api/projects/${p}/counters/plugin-version/reserve`, {
        taskId: task,
        floor: '0.63.13',
        bump: 'minor',
      }),
      200,
    );
    st(await s.rest('POST', `/api/projects/${p}/counters/protocol/reserve`, { taskId: task, floor: 'abc' }), 400);
    st(await s.rest('GET', `/api/projects/${p}/counters`), 200);
    st(await s.rest('GET', `/api/projects/${p}/counters?counter=migration`), 200);
    const rid = (first.body as { reservation: { id: string } }).reservation.id;
    NumberReservationSchema.parse((first.body as { reservation: unknown }).reservation);
    st(await s.rest('POST', `/api/projects/${p}/reservations/${rid}/release`), 200);
    st(await s.rest('POST', `/api/projects/${p}/reservations/${rid}/release`), 200);
    st(await s.rest('POST', `/api/projects/${other}/reservations/${rid}/release`), 404);
    st(await s.rest('POST', `/api/projects/${p}/reservations/nosuchreservation/release`), 404);
    st(await s.rest('GET', `/api/projects/${p}/counters?includeReleased=true`), 200);
    st(await s.rest('GET', '/api/projects/nosuchproject/counters'), 404);
    st(await s.rest('POST', '/api/projects/nosuchproject/counters/migration/reserve', { taskId: task }), 404);
    st(await s.rest('POST', '/api/projects/nosuchproject/reservations/x/release'), 404);
    s.db(['project_counters', 'number_reservations']);
  },
);
