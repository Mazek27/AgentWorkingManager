import type { QueryKey } from '@tanstack/react-query';
import type { Project, TaskWithCounts } from '@awm/shared';
import { DEFAULT_PROJECT_GATES } from '@awm/shared';
import { Outlet, Route, Routes } from 'react-router';
import { describe, expect, it } from 'vitest';
import { keys } from '@/api/keys';
import type { ProjectOutletContext } from '@/components/shell/ProjectLayout';
import { graphTask } from '@/test/graphFixtures';
import { renderStatic } from '@/test/renderStatic';
import { GraphPage } from './GraphPage';

const project: Project = {
  id: 'p1',
  name: 'AgentWorkingManager',
  rootPath: null,
  rootPaths: [],
  repoUrl: null,
  githubRepo: null,
  description: null,
  agentCleanup: { enabled: false, idleMinutes: 30, onTaskDone: true },
  definitionOfDone: [],
  wipLimit: 0,
  reviewRequired: false,
  requireCriteria: false,
  gates: DEFAULT_PROJECT_GATES,
  prKeyMatch: true,
  visibility: 'open',
  prMergeAction: 'none',
  createdAt: '2026-10-08T00:00:00.000Z',
  updatedAt: '2026-10-08T00:00:00.000Z',
};

const ctx: ProjectOutletContext = { project, agents: [], tab: 'graph' };

const page = (url: string, data: ReadonlyArray<readonly [QueryKey, unknown]>) =>
  renderStatic(
    <Routes>
      <Route element={<Outlet context={ctx} />}>
        <Route path="/projects/:projectId/graph" element={<GraphPage />} />
      </Route>
    </Routes>,
    { route: url, data },
  );

const tasks: TaskWithCounts[] = [
  graphTask('a', { title: 'Schema', status: 'done' }),
  graphTask('b', { title: 'API', blockedBy: ['a'] }),
  graphTask('c', { title: 'UI', blockedBy: ['b'] }),
  graphTask('lone', { title: 'Lonely task' }),
];
const milestones = [{ id: 'm1', name: 'v1.0' }];

describe('GraphPage', () => {
  it('shows Loading while the tasks load', () => {
    expect(page('/projects/p1/graph', [])).toContain('Loading...');
  });

  it('draws the graph with done hidden by default and lists unlinked tasks below', () => {
    const html = page('/projects/p1/graph', [
      [keys.tasks('p1'), tasks],
      [keys.milestones('p1'), milestones],
    ]);
    expect(html).toContain('aria-label="Dependency graph"');
    expect(html).toContain('aria-label="#b API (To do)"');
    expect(html).toContain('aria-label="#c UI (To do)"');
    expect(html).not.toContain('aria-label="#a Schema');
    // b waits on the hidden done task a.
    expect(html).toContain('data-tip="1 prerequisite outside this view"');
    expect(html).toMatch(/data-node-id="b" data-critical="true"/);
    expect(html).toContain('>Unlinked tasks</h2>');
    expect(html).toContain('href="/projects/p1/tasks/lone"');
    // The unlinked row takes part in drags too: a drop target with its own handle.
    expect(html).toContain('<li data-node-id="lone"');
    expect(html).toContain('data-handle="lone"');
    expect(html).toContain('3 tasks · 1 dependency · 1 unlinked');
    expect(html).not.toContain('data-drag-line');
    expect(html).toMatch(/aria-pressed="false"[^>]*>Show done</);
    // The keyboard-connect live region is mounted (empty) up front, so its later text is announced.
    expect(html).toContain('<p role="status" class="sr-only"></p>');
  });

  it('shows done tasks with ?done=1', () => {
    const html = page('/projects/p1/graph?done=1', [[keys.tasks('p1'), tasks]]);
    expect(html).toContain('aria-label="#a Schema (Done)"');
    expect(html).toContain('data-edge="a-&gt;b"');
    expect(html).toMatch(/aria-pressed="true"[^>]*>Show done</);
  });

  it('reads the milestone filter from the URL (its own query)', () => {
    const html = page('/projects/p1/graph?milestone=m1', [
      [[...keys.tasks('p1'), { milestone: 'm1' }], [graphTask('x', { title: 'In v1', milestoneId: 'm1' })]],
      [keys.milestones('p1'), milestones],
    ]);
    expect(html).toMatch(/row-start-1 min-w-0 truncate"><span[^>]*>v1\.0</);
    expect(html).toContain('In v1');
  });

  it('without any dependency: no graph, the unlinked tasks are the drag sources and targets', () => {
    const html = page('/projects/p1/graph', [[keys.tasks('p1'), [graphTask('u1'), graphTask('u2')]]]);
    expect(html).not.toContain('aria-label="Dependency graph"');
    expect(html).toContain('No dependencies yet');
    expect(html).toContain(
      'Drag the handle of a task below onto another task (or press Enter on the handle, then on the other task) to make that task wait for it',
    );
    expect(html).toContain('data-handle="u1"');
    expect(html).toContain('<li data-node-id="u2"');
  });

  it('shows an empty view without tasks (no drag hint)', () => {
    const html = page('/projects/p1/graph', [[keys.tasks('p1'), []]]);
    expect(html).toContain('No tasks in this view');
    expect(html).not.toContain('No dependencies yet');
    expect(html).not.toContain('Unlinked tasks');
  });

  describe('relations', () => {
    const relations = [{ taskId: 'lone', relatedTaskId: 'c', kind: 'relates', createdAt: '2026-10-09T00:00:00.000Z' }];
    const data = [
      [keys.tasks('p1'), tasks],
      [keys.taskRelations('p1'), relations],
    ] as const;

    it('draws relation edges and the toggle by default; a related task is a node, not unlinked', () => {
      const html = page('/projects/p1/graph', data);
      expect(html).toContain('data-relation="lone-&gt;c"');
      expect(html).toContain('aria-label="Dependency graph with relations"');
      expect(html).toMatch(/aria-pressed="true"[^>]*>Relations</);
      expect(html).not.toContain('Unlinked tasks');
    });

    it('hides them with ?rel=0 (toggle stays, off)', () => {
      const html = page('/projects/p1/graph?rel=0', data);
      expect(html).not.toContain('data-relation=');
      expect(html).toMatch(/aria-pressed="false"[^>]*>Relations</);
      expect(html).toContain('Unlinked tasks');
    });

    it('has no toggle without relations', () => {
      expect(page('/projects/p1/graph', [[keys.tasks('p1'), tasks]])).not.toContain('>Relations<');
    });
  });
});
