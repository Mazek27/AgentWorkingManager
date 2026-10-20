import { describe, expect, it } from 'vitest';
import { renderStatic } from '@/test/renderStatic';
import { AT, ttBoard } from '@/test/timeTravelFixtures';
import { RestoreBoardDialog } from './RestoreBoardDialog';
import { RestorePlanSummary } from './RestorePlanSummary';

describe('RestorePlanSummary', () => {
  it('states the scope, the backup, the trash rule and the fields left as they are', () => {
    const html = renderStatic(<RestorePlanSummary plan={ttBoard().restore} />);
    expect(html).toContain('<strong>3 tasks and 1 subtask</strong> (4 changes)');
    expect(html).toContain('saves a copy of the database first');
    expect(html).toContain('created since go to the trash');
    expect(html).toContain('aria-label="Unrecoverable fields"');
    expect(html).toContain('&quot;Task c&quot;: notes');
    expect(html).toContain('and 2 more items');
  });

  it('warns about tasks held by live agents, who get a direct message', () => {
    const plan = {
      ...ttBoard().restore,
      liveAgentTasks: [
        { taskId: 'a', title: 'Task a', agentId: 'ag1', agentName: 'alice' },
        { taskId: 'c', title: 'Task c', agentId: 'ag2', agentName: 'bob' },
      ],
    };
    const html = renderStatic(<RestorePlanSummary plan={plan} />);
    expect(html).toContain('role="alert"');
    expect(html).toContain('Agents are working on 2 tasks this changes');
    expect(html).toContain('direct message after the restore');
    expect(html).toContain('aria-label="Tasks held by live agents"');
    expect(html).toContain('&quot;Task a&quot;: alice');
    expect(html).toContain('&quot;Task c&quot;: bob');
    expect(renderStatic(<RestorePlanSummary plan={ttBoard().restore} />)).not.toContain('Tasks held by live agents');
  });

  it('has no unrecoverable list when everything can be restored', () => {
    const plan = { ...ttBoard().restore, unrecoverable: [], unrecoverableTotal: 0 };
    expect(renderStatic(<RestorePlanSummary plan={plan} />)).not.toContain('Unrecoverable fields');
  });
});

describe('RestoreBoardDialog', () => {
  it('renders nothing inline (the dialog lives in a portal)', () => {
    const html = renderStatic(
      <RestoreBoardDialog
        projectId="p1"
        at={AT}
        plan={ttBoard().restore}
        open
        onOpenChange={() => {}}
        onRestored={() => {}}
      />,
    );
    expect(html).not.toContain('This writes back');
  });
});
