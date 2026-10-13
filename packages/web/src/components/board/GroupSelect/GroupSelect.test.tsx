import { describe, expect, it } from 'vitest';
import { renderStatic } from '@/test/renderStatic';
import { GroupSelect } from './GroupSelect';

describe('GroupSelect', () => {
  it('renders the Group trigger with the current grouping', () => {
    const none = renderStatic(<GroupSelect value="none" onChange={() => {}} />);
    expect(none).toContain('role="combobox"');
    expect(none).toContain('aria-label="Group"');
    expect(none).toContain('Group: none');
    expect(renderStatic(<GroupSelect value="priority" onChange={() => {}} />)).toContain('Group: priority');
  });
});
