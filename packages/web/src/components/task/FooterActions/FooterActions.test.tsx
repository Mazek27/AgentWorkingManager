import type { TaskDetail } from '@awm/shared';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { FooterActions, archiveAction } from './FooterActions';


function task(over: Partial<TaskDetail> = {}): TaskDetail {
  return {
    id: 't1234567890',
    projectId: 'p1',
    title: 'GitHub import: map labels to templates',
    description: null,
    status: 'in_progress',
    assignedAgentId: null,
    notes: null,
    position: 1,
    createdAt: '2026-10-08T10:00:00.000Z',
    updatedAt: '2026-10-08T11:56:00.000Z',
    dodCheck: null,
    archivedAt: null,
    externalRef: null,
    deletedAt: null,
    milestoneId: null,
    subtaskCounts: { total: 4, todo: 2, in_progress: 1, done: 1, blocked: 0 },
    assignedAgent: null,
    blockedBy: [],
    isReady: true,
    orphaned: false,
    openQuestions: 0,
    summary: null,
    files: [],
    commits: [],
    subtasks: [],
    activity: [],
    blockedByTasks: [],
    blocks: [],
    questions: [],
    ...over,
  } as TaskDetail;
}


const noop = () => {};


describe('FooterActions', () => {
  const footer = (t: TaskDetail) =>
    renderToStaticMarkup(<FooterActions task={t} onArchiveToggle={noop} onTrash={noop} />);
  const archiveButton = (html: string) => [...html.matchAll(/<button[^>]*>[^<]*archive[^<]*<\/button>/gi)].map((m) => m[0])[0] ?? '';

  it('disables Archive unless the task is done', () => {
    expect(archiveAction({ status: 'todo', archivedAt: null }).enabled).toBe(false);
    expect(archiveAction({ status: 'done', archivedAt: null })).toMatchObject({ label: 'Archive', enabled: true });
    expect(archiveAction({ status: 'done', archivedAt: '2026-10-08T00:00:00.000Z' })).toMatchObject({ label: 'Unarchive', enabled: true });

    const open = archiveButton(footer(task({ status: 'in_progress' })));
    expect(open).toContain('disabled=""');
    expect(open).toContain('Archive (done tasks only)');
    const done = archiveButton(footer(task({ status: 'done' })));
    expect(done).not.toContain('disabled=""');
    expect(done).toContain('>Archive<');
    expect(archiveButton(footer(task({ status: 'done', archivedAt: '2026-10-08T00:00:00.000Z' })))).toContain('Unarchive');
  });

  it('has a danger-outline Move to trash button', () => {
    const html = footer(task());
    expect(html).toContain('Move to trash');
    expect(html).toContain('border-red-button');
  });
});
