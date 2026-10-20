import { describe, expect, it } from 'vitest';
import { renderStatic } from '@/test/renderStatic';
import { GroupSelect, groupOptions } from './GroupSelect';

describe('GroupSelect', () => {
  it('renders the Group trigger with the current grouping', () => {
    const none = renderStatic(<GroupSelect value="none" onChange={() => {}} />);
    expect(none).toContain('role="combobox"');
    expect(none).toContain('aria-label="Group"');
    expect(none).toContain('Group: none');
    expect(renderStatic(<GroupSelect value="priority" onChange={() => {}} />)).toContain('Group: priority');
  });

  it('offers each live choice / boolean field after the built-ins, in position order', () => {
    const def = (id: string, name: string, type: string, position: number, archivedAt: string | null = null) =>
      ({ id, name, type, position, archivedAt, options: [] }) as never;
    const fields = [
      def('f2', 'Flag', 'boolean', 2),
      def('f1', 'Severity', 'choice', 1),
      def('f3', 'Notes', 'text', 3),
      def('f4', 'Areas', 'multi_choice', 4),
      def('f5', 'Old', 'choice', 5, '2026-01-01T00:00:00.000Z'),
    ];
    expect(groupOptions(fields).map((o) => o.value)).toEqual([
      'none',
      'agent',
      'priority',
      'label',
      'milestone',
      'field:f1',
      'field:f2',
    ]);
    expect(renderStatic(<GroupSelect value="field:f1" onChange={() => {}} fields={fields} />)).toContain(
      'Group: Severity',
    );
  });

  it('offers Group: sprint only with sprints or when it is the current value', () => {
    expect(groupOptions().map((o) => o.value)).not.toContain('sprint');
    expect(groupOptions([], true).map((o) => o.value)).toContain('sprint');
    expect(renderStatic(<GroupSelect value="sprint" onChange={() => {}} />)).toContain('Group: sprint');
    expect(renderStatic(<GroupSelect value="none" onChange={() => {}} hasSprints />)).toContain('Group: none');
  });
});
