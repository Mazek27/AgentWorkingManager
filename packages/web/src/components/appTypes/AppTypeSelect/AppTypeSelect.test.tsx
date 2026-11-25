import { describe, expect, it } from 'vitest';
import { keys } from '@/api/keys';
import { renderStatic } from '@/test/renderStatic';
import { AppTypeSelect } from './AppTypeSelect';

const t = { id: 'a1', projectId: 'p1', name: 'UI', color: 'teal', taskCount: 0, milestoneCount: 0 };

describe('AppTypeSelect', () => {
  it('shows the selected type name in the trigger', () => {
    const html = renderStatic(<AppTypeSelect projectId="p1" id="at" value="a1" onValueChange={() => {}} />, {
      data: [[keys.appTypes('p1'), [t]]],
    });
    expect(html).toContain('id="at"');
    expect(html).toContain('UI');
  });

  it('shows the none label when empty', () => {
    const html = renderStatic(
      <AppTypeSelect projectId="p1" value="" noneLabel="Inherit from epic" onValueChange={() => {}} />,
    );
    expect(html).toContain('Inherit from epic');
  });
});
