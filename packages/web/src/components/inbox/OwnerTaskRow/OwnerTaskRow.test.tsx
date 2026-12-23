import type { WaitingItem } from '@awm/shared';
import { describe, expect, it } from 'vitest';
import { renderStatic } from '@/test/renderStatic';
import { OwnerTaskRow } from './OwnerTaskRow';

const item: WaitingItem = {
  kind: 'task',
  id: 't1',
  projectId: 'p1',
  projectName: 'AWM',
  taskId: 't1',
  taskKey: 'AWM-9',
  taskTitle: 'Rotate the token',
  since: '2026-10-13T09:00:00.000Z',
  blocks: [{ id: 't2', key: 'AWM-12', title: 'Deploy', status: 'todo' }],
  question: null,
};

describe('OwnerTaskRow', () => {
  it('links to the task and shows key, age and what it blocks', () => {
    const html = renderStatic(<OwnerTaskRow item={item} now={Date.parse('2026-10-13T10:00:00.000Z')} />);
    expect(html).toContain('href="/projects/p1/tasks/t1"');
    expect(html).toContain('AWM-9');
    expect(html).toContain('<time');
    expect(html).toContain('blocks AWM-12');
  });

  it('shows the action of a handoff with its task', () => {
    const handoff: WaitingItem = { ...item, kind: 'handoff', id: 't1:0', blocks: [], text: 'Revoke the old key' };
    const html = renderStatic(<OwnerTaskRow item={handoff} now={Date.parse('2026-10-13T10:00:00.000Z')} />);
    expect(html).toContain('href="/projects/p1/tasks/t1"');
    expect(html).toContain('Revoke the old key');
    expect(html).toContain('Rotate the token');
    expect(html).toContain('handed off');
  });
});
