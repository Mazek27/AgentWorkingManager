import { describe, expect, it } from 'vitest';
import { renderStatic } from '@/test/renderStatic';
import { MilestoneTasks } from './MilestoneTasks';

describe('MilestoneTasks toggle', () => {
  it('reads "Show tasks" and aria-expanded=false while closed', () => {
    const html = renderStatic(<MilestoneTasks milestoneId="m1" open={false} onToggle={() => {}} />);
    expect(html).toContain('Show tasks');
    expect(html).toContain('aria-expanded="false"');
    expect(html).toContain('aria-controls="milestone-tasks-m1"');
  });

  it('reads "Hide tasks" and aria-expanded=true while open', () => {
    const html = renderStatic(<MilestoneTasks milestoneId="m1" open onToggle={() => {}} />);
    expect(html).toContain('Hide tasks');
    expect(html).toContain('aria-expanded="true"');
  });
});
