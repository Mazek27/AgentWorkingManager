import type { Agent } from '@awm/shared';
import { describe, expect, it } from 'vitest';
import { renderStatic } from '@/test/renderStatic';
import { OrphanedBanner, type OrphanedTask } from './OrphanedBanner';

const NOW = Date.parse('2026-10-13T12:00:00.000Z');
const ago = new Date(NOW - 600_000).toISOString();

const task = (id: string, title: string): OrphanedTask =>
  ({
    id,
    projectId: 'p1',
    projectName: 'AWM',
    title,
    status: 'in_progress',
    orphaned: true,
    assignedAgent: { id: 'a1', name: 'impl-1', staleAt: ago, lastSeenAt: ago } as Agent,
  }) as unknown as OrphanedTask;

const render = (tasks: OrphanedTask[], defaultOpen = false) =>
  renderStatic(
    <OrphanedBanner
      tasks={tasks}
      now={NOW}
      pending={false}
      error={null}
      onUnassign={() => {}}
      defaultOpen={defaultOpen}
    />,
  );

describe('OrphanedBanner', () => {
  it('singular line with the orphaned chip, collapsed by default', () => {
    const html = render([task('t1', 'Badge pass')]);
    expect(html).toContain('role="status"');
    expect(html).toContain('Unassign tasks');
    expect(html).toContain('aria-label="Dismiss"');
    expect(html).toContain('1 task lost its agent · claim it or reassign');
    expect(html).toContain('aria-expanded="false"');
    expect(html).toContain('Show tasks');
    expect(html).not.toContain('>Unassign<');
    expect(html).not.toContain('Badge pass');
  });

  it('plural line', () => {
    expect(render([task('t1', 'A'), task('t2', 'B')])).toContain('2 tasks lost their agent · claim or reassign');
  });

  it('expanded lists the per-task details and Unassign', () => {
    const html = render([task('t1', 'Badge pass')], true);
    expect(html).toContain('aria-expanded="true"');
    expect(html).toContain('Hide tasks');
    expect(html).toContain('impl-1 stopped responding');
    expect(html).toContain('Badge pass');
    expect(html).toContain('in AWM.');
    expect(html).toContain('>Unassign<');
  });
});
