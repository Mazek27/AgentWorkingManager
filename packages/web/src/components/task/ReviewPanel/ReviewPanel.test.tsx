import type { Project } from '@awm/shared';
import { describe, expect, it } from 'vitest';
import type { TaskDetail } from '@/api/queries/taskDetail';
import { renderStatic } from '@/test/renderStatic';
import { ReviewPanel, reviewDodItems } from './ReviewPanel';

const project = {
  id: 'p1',
  definitionOfDone: [
    { id: 'd1', text: 'Tests pass' },
    { id: 'd2', text: 'Docs updated' },
  ],
  reviewRequired: true,
} as unknown as Project;

const task = (status: string) =>
  ({
    id: 't1',
    projectId: 'p1',
    status,
    prs: [],
    assignedAgent: { id: 'a1', name: 'claude-code-1' },
    dodCheck: {
      checkedAt: '2026-10-09T10:00:00.000Z',
      items: [
        { id: 'd1', text: 'Tests pass', confirmed: true },
        { id: 'd2', text: 'Docs updated', confirmed: false },
      ],
    },
  }) as unknown as TaskDetail;

describe('reviewDodItems', () => {
  it("is the project's DoD ticked where the agent confirmed it; empty without a loaded DoD", () => {
    expect(reviewDodItems(task('in_review'), project)).toEqual([
      { id: 'd1', text: 'Tests pass', confirmed: true },
      { id: 'd2', text: 'Docs updated', confirmed: false },
    ]);
    expect(reviewDodItems(task('in_review'), undefined)).toEqual([]);
    expect(reviewDodItems({ dodCheck: null }, project).map((i) => i.confirmed)).toEqual([false, false]);
  });
});

describe('ReviewPanel', () => {
  it('shows an n/a item with its reason', () => {
    const t = task('in_review');
    Object.assign(t.dodCheck?.items[1] as object, { notApplicable: 'no docs here' });
    expect(renderStatic(<ReviewPanel task={t} project={project} />)).toContain('n/a: no docs here');
  });

  it('renders nothing for a task that is not in review', () => {
    expect(renderStatic(<ReviewPanel task={task('in_progress')} project={project} />)).toBe('');
    expect(renderStatic(<ReviewPanel task={task('done')} project={project} />)).toBe('');
  });

  it('offers approve (with the DoD items, prefilled) and send back for a task in review', () => {
    const html = renderStatic(<ReviewPanel task={task('in_review')} project={project} />);
    expect(html).toContain('Waiting for your review');
    expect(html).toContain('claude-code-1 finished this task.');
    expect(html).toContain('Definition of done (tick what you verified)');
    const boxes = [...html.matchAll(/<input type="checkbox"[^>]*>/g)].map((m) => m[0]);
    expect(boxes).toHaveLength(2);
    expect(boxes[0]).toContain('checked=""');
    expect(boxes[1]).not.toContain('checked=""');
    expect(html).toContain('>Approve</button>');
    expect(html).toContain('>Send back…</button>');
    // The comment form opens on click only.
    expect(html).not.toContain('review-comment-t1');
  });

  it('shows the failed gates of the latest gate check', () => {
    const gateCheck = {
      checkedAt: '2026-10-13T00:00:00.000Z',
      step: 'pr-create',
      sha: 'abcdef1234567890abcdef1234567890abcdef12',
      base: 'origin/main',
      dirty: false,
      mode: 'warn',
      ok: false,
      results: [
        { gate: 'size', status: 'pass', detail: '10 lines, 1 file' },
        { gate: 'protectedPaths', status: 'fail', detail: 'touches protected paths: deploy/x' },
      ],
    };
    const html = renderStatic(
      <ReviewPanel task={{ ...task('in_review'), gateCheck } as TaskDetail} project={project} />,
    );
    expect(html).toContain('gates 1 failed');
    expect(html).toContain('Protected paths');
    expect(html).toContain('touches protected paths: deploy/x');
    expect(html).not.toContain('10 lines, 1 file');
    expect(renderStatic(<ReviewPanel task={task('in_review')} project={project} />)).not.toContain('Gates at');
  });

  it("links each github.com PR's Files changed page, and nothing without one", () => {
    const prs = ['https://github.com/o/r/pull/12', 'https://gitlab.com/o/r/-/merge_requests/3'];
    const html = renderStatic(<ReviewPanel task={{ ...task('in_review'), prs }} project={project} />);
    expect([...html.matchAll(/href="([^"]*)"/g)].map((m) => m[1])).toEqual(['https://github.com/o/r/pull/12/files']);
    expect(renderStatic(<ReviewPanel task={task('in_review')} project={project} />)).not.toContain('Files changed');
  });

  it('shows no checklist without a Definition of Done', () => {
    const html = renderStatic(<ReviewPanel task={task('in_review')} project={{ ...project, definitionOfDone: [] }} />);
    expect(html).not.toContain('type="checkbox"');
    expect(html).toContain('>Approve</button>');
  });
});
