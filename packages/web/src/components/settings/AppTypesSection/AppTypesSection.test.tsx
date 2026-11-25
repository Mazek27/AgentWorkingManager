import type { AppTypeWithCount } from '@awm/shared';
import { describe, expect, it } from 'vitest';
import { keys } from '@/api/keys';
import { renderStatic } from '@/test/renderStatic';
import { AppTypeForm, appTypeDeleteText } from './AppTypeForm';
import { AppTypesSection } from './AppTypesSection';

const type = (id: string, name: string, color: AppTypeWithCount['color'], t: number, m: number): AppTypeWithCount => ({
  id,
  projectId: 'p1',
  name,
  color,
  taskCount: t,
  milestoneCount: m,
  createdAt: '2026-10-08T00:00:00.000Z',
  updatedAt: '2026-10-08T00:00:00.000Z',
});

describe('AppTypesSection', () => {
  it('is the #app-types card with the New app type action', () => {
    const html = renderStatic(<AppTypesSection projectId="p1" />);
    expect(html).toContain('<section id="app-types"');
    expect(html).toContain('>New app type</button>');
  });

  it('lists types with chip and counts', () => {
    const html = renderStatic(<AppTypesSection projectId="p1" />, {
      data: [[keys.appTypes('p1'), [type('a1', 'UI', 'teal', 3, 1)]]],
    });
    expect(html).toContain('aria-label="Label: UI"');
    expect(html).toContain('bg-label-teal-bg');
    expect(html).toContain('3 tasks');
    expect(html).toContain('1 milestone');
  });
});

describe('AppTypeForm', () => {
  it('edit form is prefilled and deletable', () => {
    const html = renderStatic(
      <AppTypeForm projectId="p1" appType={type('a1', 'UI', 'violet', 0, 0)} onDone={() => {}} />,
    );
    expect(html).toContain('value="UI"');
    expect(html).toContain('>Delete</button>');
  });

  it('delete text names the affected tasks and milestones', () => {
    expect(appTypeDeleteText({ name: 'UI', taskCount: 2, milestoneCount: 1 })).toBe(
      'Delete app type "UI"? It is removed from 2 tasks and 1 milestone.',
    );
    expect(appTypeDeleteText({ name: 'UI', taskCount: 0, milestoneCount: 0 })).toBe('Delete app type "UI"?');
  });
});
