import { describe, expect, it } from 'vitest';
import { renderStatic } from '@/test/renderStatic';
import { ttBoard, ttTask } from '@/test/timeTravelFixtures';
import { TimeTravelBoard } from './TimeTravelBoard';

describe('TimeTravelBoard', () => {
  it('renders read-only columns (In review when a task was in review) with the difference to now and the tasks added since', () => {
    const html = renderStatic(<TimeTravelBoard projectId="p1" board={ttBoard()} />);
    for (const label of [
      'To do (1)',
      'In progress (0)',
      'Blocked (0)',
      'In review (1)',
      'Done (1)',
      'Added since (1)',
    ]) {
      expect(html).toContain(`aria-label="${label}"`);
    }
    expect(html).toMatch(/data-task-id="a" data-change="changed"/);
    expect(html).toContain('changed: title, status');
    expect(html).toContain('2/3 subtasks done');
    expect(html).toMatch(/data-task-id="b" data-change="removed"/);
    expect(html).toContain('removed since');
    expect(html).toContain('unknown: notes');
    expect(html).toContain('href="/projects/p1/tasks/n"');
    // Read only: no drag handles or editing controls.
    expect(html).not.toContain('aria-roledescription="sortable"');
    expect(html).not.toContain('<button');
  });

  it('shows the priority stripe and chip and the label chips of the moment, like a board card', () => {
    const labels = ['bug', 'ui', 'docs', 'infra'].map((name, i) => ({ id: `l${i}`, name, color: 'blue' as const }));
    const board = ttBoard({
      tasks: [ttTask('a', { priority: 'p0', labels, deletedLabels: 1 }), ttTask('b', { priority: 'p2' })],
    });
    const html = renderStatic(<TimeTravelBoard projectId="p1" board={board} />);
    expect(html).toContain('data-priority-stripe="p0"');
    expect(html).toContain('aria-label="Priority: Urgent"');
    expect(html).toContain('aria-label="Label: bug"');
    expect(html).toContain('aria-label="Label: docs"');
    expect(html).not.toContain('aria-label="Label: infra"');
    expect(html).toContain('aria-label="1 more labels"');
    expect(html).toContain('1 deleted label');
    // p2 (normal) has neither stripe nor chip.
    expect(html.match(/data-priority-stripe=/g)).toHaveLength(1);
  });

  it('draws changed / removed since as Alert chips with an icon and added as a State chip with a check', () => {
    const html = renderStatic(<TimeTravelBoard projectId="p1" board={ttBoard()} />);
    const chip = (text: string) =>
      html.match(new RegExp(`<span[^>]*>(?:(?!</span>).)*<svg[^>]*>.*?</svg>${text}`, 's'))?.[0] ?? '';
    expect(chip('changed: title, status')).toContain('text-amber');
    expect(chip('removed since')).toContain('text-red');
    expect(chip('added')).toContain('text-green');
    // Meta chips (unknown, archived, deleted labels) carry no icon and no ring.
    const unknown = html.match(/<span[^>]*>unknown: notes<\/span>/)?.[0] ?? '';
    expect(unknown).not.toContain('<svg');
    expect(unknown).not.toContain('ring');
  });
});
