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

  it('has no unrecoverable list when everything can be restored', () => {
    const plan = { ...ttBoard().restore, unrecoverable: [], unrecoverableTotal: 0 };
    expect(renderStatic(<RestorePlanSummary plan={plan} />)).not.toContain('Unrecoverable fields');
  });
});

describe('RestoreBoardDialog', () => {
  it('renders nothing inline (the dialog lives in a portal)', () => {
    const html = renderStatic(
      <RestoreBoardDialog projectId="p1" at={AT} plan={ttBoard().restore} open onOpenChange={() => {}} onRestored={() => {}} />,
    );
    expect(html).not.toContain('This writes back');
  });
});
