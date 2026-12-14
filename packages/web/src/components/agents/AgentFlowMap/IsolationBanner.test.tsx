import { describe, expect, it } from 'vitest';
import { renderStatic } from '@/test/renderStatic';
import { IsolationBanner } from './IsolationBanner';

describe('IsolationBanner', () => {
  it('is a status with the branch name, the hint and a close button', () => {
    const html = renderStatic(<IsolationBanner name="ui-implementer" onClear={() => {}} />);
    expect(html).toContain('role="status"');
    expect(html).toContain('Isolated branch: ui-implementer and sub-tree');
    expect(html).toContain('Esc or click canvas to');
    expect(html).toContain('aria-label="Clear isolation"');
  });
});
