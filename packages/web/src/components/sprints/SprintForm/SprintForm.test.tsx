import type { SprintWithStats } from '@awm/shared';
import { describe, expect, it } from 'vitest';
import { renderStatic } from '@/test/renderStatic';
import { SprintForm } from './SprintForm';

const stats = { total: 0, done: 0, open: 0, estimatedMinutes: 0, doneMinutes: 0, unestimated: 0 };
const sprint: SprintWithStats = {
  id: 's1',
  projectId: 'p1',
  name: 'Sprint 7',
  goal: 'Ship it',
  startDate: '2026-10-13',
  endDate: '2026-10-26',
  state: 'planned',
  startedAt: null,
  completedAt: null,
  createdAt: '2026-10-13T00:00:00.000Z',
  updatedAt: '2026-10-13T00:00:00.000Z',
  stats,
  completedStats: null,
};

describe('SprintForm', () => {
  it('create: empty fields, date hints, disabled submit without a name', () => {
    const html = renderStatic(<SprintForm projectId="p1" sprint={null} onDone={() => {}} />);
    expect(html).toContain('Create sprint');
    expect(html).toContain('type="date"');
    expect(html).toContain('Default: 14 days after the start.');
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*>Create sprint<\/button>/);
    expect(html).not.toContain('>Delete<');
  });

  it('edit: prefilled values', () => {
    const html = renderStatic(<SprintForm projectId="p1" sprint={sprint} onDone={() => {}} />);
    expect(html).toContain('value="Sprint 7"');
    expect(html).toContain('value="2026-10-13"');
    expect(html).toContain('value="2026-10-26"');
    expect(html).toContain('Ship it');
    expect(html).toContain('>Save<');
  });
});
