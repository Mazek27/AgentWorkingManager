import type { Project } from '@awm/shared';
import { Outlet, Route, Routes } from 'react-router';
import { describe, expect, it } from 'vitest';
import type { ProjectOutletContext } from '@/components/shell/ProjectLayout';
import { renderStatic } from '@/test/renderStatic';
import { NotesPage } from './NotesPage';

const ctx = {
  project: { id: 'p1', name: 'AWM', key: 'AWM' } as Project,
  agents: [],
  tab: 'notes',
} as unknown as ProjectOutletContext;

const render = () =>
  renderStatic(
    <Routes>
      <Route element={<Outlet context={ctx} />}>
        <Route path="/projects/:projectId/notes" element={<NotesPage />} />
      </Route>
    </Routes>,
    { route: '/projects/p1/notes' },
  );

describe('NotesPage', () => {
  it('lays out a flexible left column and a fixed 340px messages column', () => {
    const html = render();
    expect(html).toContain('flex-1');
    expect(html).toContain('lg:w-[340px]');
    expect(html).toContain('gap-5');
    expect(html).toContain('id="messages-heading"');
  });
});
