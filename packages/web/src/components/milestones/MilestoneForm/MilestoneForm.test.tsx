import type { ReactNode } from 'react';
import type { MilestoneWithCounts } from '@awm/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { describe, expect, it } from 'vitest';
import { MilestoneForm } from './MilestoneForm';
import { milestoneProgressText } from './milestoneProgressText';

const withProviders = (client: QueryClient, url: string, ui: ReactNode) => (
  <QueryClientProvider client={client}>
    <MemoryRouter initialEntries={[url]}>{ui}</MemoryRouter>
  </QueryClientProvider>
);

const milestone: MilestoneWithCounts = {
  id: 'm1',
  projectId: 'p1',
  name: 'v1.0',
  description: 'First release',
  dueDate: '2026-12-01',
  createdAt: '2026-10-08T00:00:00.000Z',
  updatedAt: '2026-10-08T00:00:00.000Z',
  taskCounts: { total: 8, todo: 4, in_progress: 2, blocked: 1, done: 1 },
};

describe('milestone form', () => {
  it('summarises progress with only the non-zero parts', () => {
    expect(milestoneProgressText({ total: 0, todo: 0, in_progress: 0, blocked: 0, done: 0 })).toBe('no tasks');
    expect(milestoneProgressText(milestone.taskCounts)).toBe('1 of 8 done · 2 in progress · 1 blocked');
    expect(milestoneProgressText({ total: 2, todo: 0, in_progress: 0, blocked: 0, done: 2 })).toBe('2 of 2 done');
  });

  it('create form has no Delete, the edit form is prefilled and has Delete', () => {
    const create = renderToStaticMarkup(
      withProviders(new QueryClient(), '/', <MilestoneForm projectId="p1" milestone={null} onDone={() => {}} />),
    );
    expect(create).toContain('Create milestone');
    expect(create).not.toContain('>Delete<');
    const edit = renderToStaticMarkup(
      withProviders(new QueryClient(), '/', <MilestoneForm projectId="p1" milestone={milestone} onDone={() => {}} />),
    );
    expect(edit).toContain('value="v1.0"');
    expect(edit).toContain('>Delete<');
  });
});
