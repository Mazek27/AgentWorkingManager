import { describe, expect, it } from 'vitest';
import { renderStatic } from '@/test/renderStatic';
import { DueDateInput } from './DueDateInput';

describe('DueDateInput', () => {
  it('renders a date input with the value and a Clear button while set', () => {
    const html = renderStatic(<DueDateInput id="d" value="2026-10-20" onValueChange={() => {}} />);
    expect(html).toContain('type="date"');
    expect(html).toContain('id="d"');
    expect(html).toContain('value="2026-10-20"');
    expect(html).toContain('aria-label="Clear due date"');
  });

  it('has no Clear button without a value and can be disabled', () => {
    const html = renderStatic(<DueDateInput value={null} onValueChange={() => {}} disabled />);
    expect(html).toContain('value=""');
    expect(html).not.toContain('Clear');
    expect(html).toContain('disabled');
  });
});
