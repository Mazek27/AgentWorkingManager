import type { Project } from '@awm/shared';
import { describe, expect, it } from 'vitest';
import { keys } from '@/api/keys';
import { renderStatic } from '@/test/renderStatic';
import { DangerSection } from './DangerSection';

const project = { id: 'p1', name: 'Empty' } as Project;

function render({ canManageUsers = true, todo = 0, archived = 0, notes = null as string | null, decisions = 0 } = {}) {
  return renderStatic(<DangerSection project={project} />, {
    data: [
      [keys.me(), { canManageUsers }],
      [
        keys.projectCounts('p1'),
        { trash: { tasks: 2, subtasks: 0 }, archived, byStatus: { todo, in_progress: 0, done: 0 } },
      ],
      [keys.projectNotes('p1'), { notes }],
      [keys.decisionsFor('p1'), Array.from({ length: decisions }, () => ({ status: 'rejected' }))],
    ],
  });
}

const DISABLED = /<button[^>]*disabled=""[^>]*>Delete project<\/button>/;

describe('DangerSection', () => {
  it('is hidden from callers who cannot manage users', () => {
    expect(render({ canManageUsers: false })).toBe('');
  });

  it('is disabled with the reason while anything but trash is left', () => {
    const html = render({ todo: 1, archived: 1, notes: 'keep', decisions: 1 });
    expect(html).toMatch(DISABLED);
    expect(html).toContain('still has: tasks, archived tasks, project notes, decisions.');
    expect(render({ archived: 1 })).toContain('still has: archived tasks.');
  });

  it('is enabled for an empty project (trashed tasks do not block)', () => {
    const html = render();
    expect(html).toContain('>Delete project</button>');
    expect(html).not.toMatch(DISABLED);
  });
});
