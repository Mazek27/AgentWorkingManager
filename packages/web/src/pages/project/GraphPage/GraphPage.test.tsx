import type { Project, TaskWithCounts } from '@awm/shared';
import { DEFAULT_PROJECT_GATES } from '@awm/shared';
import type { QueryKey } from '@tanstack/react-query';
import { Outlet, Route, Routes } from 'react-router';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { keys } from '@/api/keys';
import type { GraphToolbarProps } from '@/components/graph/GraphToolbar/GraphToolbar';
import type { ProjectOutletContext } from '@/components/shell/ProjectLayout';
import { readViewPref, resetViewPrefMemory, writeViewPref } from '@/lib/nav/viewPrefs';
import { graphTask } from '@/test/graphFixtures';
import { renderStatic } from '@/test/renderStatic';
import { GraphPage, refocusSelector } from './GraphPage';

// The real toolbar, keeping its last props: static markup cannot click, so tests call the change handlers directly.
const toolbar = vi.hoisted(() => ({ props: null as unknown }));
vi.mock('@/components/graph/GraphToolbar', async (importOriginal) => {
  const real = await importOriginal<typeof import('@/components/graph/GraphToolbar')>();
  return {
    GraphToolbar: (props: GraphToolbarProps) => {
      toolbar.props = props;
      return <real.GraphToolbar {...props} />;
    },
  };
});

const project: Project = {
  id: 'p1',
  name: 'AgentWorkingManager',
  rootPath: null,
  rootPaths: [],
  repoUrl: null,
  githubRepo: null,
  description: null,
  agentCleanup: { enabled: false, idleMinutes: 30, onTaskDone: true },
  autoResume: { enabled: false, delayMin: 30, maxAttempts: 2 },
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
      [[...keys.tasks('p1'), { view: 'graph' }], tasks],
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

  it('draws the nodes as HTML boxes inside the data-graph group: link + handle each, what drag, drop and refocus look up', () => {
    const html = page('/projects/p1/graph', [[[...keys.tasks('p1'), { view: 'graph' }], tasks]]);
    const graph = html.slice(
      html.indexOf('<div role="group" aria-label="Dependency graph" data-graph=""'),
      html.indexOf('>Unlinked tasks</h2>'),
    );
    expect(graph).not.toBe('');
    for (const id of ['b', 'c']) {
      // `nodeIdAt` (closest('[data-node-id]')) finds the box; the box holds the task link and the keyboard-pick handle.
      expect(graph).toMatch(
        new RegExp(`<div data-node-id="${id}"[^>]*class="absolute"[^>]*><a href="/projects/p1/tasks/${id}"`),
      );
      expect(graph).toMatch(new RegExp(`<span data-handle="${id}" role="button" tabindex="0" aria-pressed="false"`));
    }
    expect(graph).not.toContain('foreignObject');
  });

  it('builds the refocus selectors: the graph node link after a save, any node or row link after a cancel', () => {
    expect(refocusSelector('b', true)).toBe('[data-graph] [data-node-id="b"] a');
    expect(refocusSelector('lone', false)).toBe('[data-node-id="lone"] a');
    expect(refocusSelector('a"b\\c', false)).toBe('[data-node-id="a\\"b\\\\c"] a');
    // The rendered markup has what the selectors name: a [data-graph] ancestor > [data-node-id] > <a>, and an
    // unlinked row [data-node-id] > <a>.
    const html = page('/projects/p1/graph', [[[...keys.tasks('p1'), { view: 'graph' }], tasks]]);
    expect(html).toMatch(/data-graph=""[^>]*>[\s\S]*<div data-node-id="b"[^>]*><a href=/);
    expect(html).toMatch(/<li data-node-id="lone"[^>]*><a [^>]*href="\/projects\/p1\/tasks\/lone"/);
  });

  it('every graph node and unlinked row has a keyboard pick button (keyboard connect)', () => {
    // Static markup cannot press Enter: the pick-mode label of a node is checked in the GraphNodeCard test.
    const html = page('/projects/p1/graph', [[[...keys.tasks('p1'), { view: 'graph' }], tasks]]);
    for (const id of ['b', 'c', 'lone']) expect(html).toContain(`data-handle="${id}" role="button" tabindex="0"`);
    expect(html).toContain('aria-label="Drag, or press Enter, to make another task wait for this one"');
  });

  it('shows done tasks with ?done=1', () => {
    const html = page('/projects/p1/graph?done=1', [[[...keys.tasks('p1'), { view: 'graph' }], tasks]]);
    expect(html).toContain('aria-label="#a Schema (Done)"');
    expect(html).toContain('data-edge="a-&gt;b"');
    expect(html).toMatch(/aria-pressed="true"[^>]*>Show done</);
  });

  it('reads the milestone filter from the URL (its own query)', () => {
    const html = page('/projects/p1/graph?milestone=m1', [
      [
        [...keys.tasks('p1'), { view: 'graph', milestone: 'm1' }],
        [graphTask('x', { title: 'In v1', milestoneId: 'm1' })],
      ],
      [keys.milestones('p1'), milestones],
    ]);
    expect(html).toMatch(/min-w-0 truncate">Milestone: <span[^>]*>v1\.0</);
    expect(html).toContain('In v1');
  });

  it('without any dependency: no graph, the unlinked tasks are the drag sources and targets', () => {
    const html = page('/projects/p1/graph', [
      [
        [...keys.tasks('p1'), { view: 'graph' }],
        [graphTask('u1'), graphTask('u2')],
      ],
    ]);
    expect(html).not.toContain('aria-label="Dependency graph"');
    expect(html).toContain('No dependencies yet');
    expect(html).toContain(
      'Drag the handle of a task below onto another task (or press Enter on the handle, then on the other task) to make that task wait for it',
    );
    expect(html).toContain('data-handle="u1"');
    expect(html).toContain('<li data-node-id="u2"');
  });

  it('shows an empty view without tasks (no drag hint)', () => {
    const html = page('/projects/p1/graph', [[[...keys.tasks('p1'), { view: 'graph' }], []]]);
    expect(html).toContain('No tasks in this view');
    expect(html).not.toContain('No dependencies yet');
    expect(html).not.toContain('Unlinked tasks');
  });

  describe('relations', () => {
    const relations = [{ taskId: 'lone', relatedTaskId: 'c', kind: 'relates', createdAt: '2026-10-09T00:00:00.000Z' }];
    const data = [
      [[...keys.tasks('p1'), { view: 'graph' }], tasks],
      [keys.taskRelations('p1'), relations],
    ] as const;

    it('draws relation edges and the toggle by default; a related task is a node, not unlinked', () => {
      const html = page('/projects/p1/graph', data);
      expect(html).toContain('data-relation="lone-&gt;c"');
      expect(html).toContain('aria-label="Dependency graph with relations"');
      expect(html).toMatch(/aria-pressed="true"[^>]*>Show relations</);
      expect(html).not.toContain('Unlinked tasks');
    });

    it('hides them with ?rel=0 (toggle stays, off)', () => {
      const html = page('/projects/p1/graph?rel=0', data);
      expect(html).not.toContain('data-relation=');
      expect(html).toMatch(/aria-pressed="false"[^>]*>Show relations</);
      expect(html).toContain('Unlinked tasks');
    });

    it('has no toggle without relations', () => {
      expect(page('/projects/p1/graph', [[[...keys.tasks('p1'), { view: 'graph' }], tasks]])).not.toContain(
        '>Show relations<',
      );
    });
  });
});

describe('GraphPage remembered view settings (scope graph)', () => {
  afterEach(resetViewPrefMemory);

  const data = [
    [[...keys.tasks('p1'), { view: 'graph' }], tasks],
    [keys.taskRelations('p1'), [{ taskId: 'lone', relatedTaskId: 'c', kind: 'relates', createdAt: '2026-10-09' }]],
    [keys.milestones('p1'), milestones],
  ] as const;

  it('restores "Show done" on a bare URL and lets ?done= win', () => {
    writeViewPref('graph', 'done', '1');
    const restored = page('/projects/p1/graph', data);
    expect(restored).toMatch(/aria-pressed="true"[^>]*>Show done</);
    expect(restored).toContain('aria-label="#a Schema (Done)"');
    const url = page('/projects/p1/graph?done=0', data);
    expect(url).toMatch(/aria-pressed="false"[^>]*>Show done</);
    expect(url).not.toContain('aria-label="#a Schema');
  });

  it('restores hidden relations on a bare URL and lets ?rel= win', () => {
    writeViewPref('graph', 'rel', '0');
    const restored = page('/projects/p1/graph', data);
    expect(restored).toMatch(/aria-pressed="false"[^>]*>Show relations</);
    expect(restored).not.toContain('data-relation=');
    const url = page('/projects/p1/graph?rel=1', data);
    expect(url).toMatch(/aria-pressed="true"[^>]*>Show relations</);
    expect(url).toContain('data-relation="lone-&gt;c"');
  });

  it('does not restore a stored milestone', () => {
    writeViewPref('graph', 'milestone', 'm1');
    const html = page('/projects/p1/graph', data);
    expect(html).toMatch(/min-w-0 truncate">Milestone: <span[^>]*>all</);
    expect(html).toContain('aria-label="#b API (To do)"');
  });

  it('stores done and rel on change, never the milestone', () => {
    page('/projects/p1/graph', data);
    const props = toolbar.props as GraphToolbarProps;
    props.onMilestoneChange('m1');
    props.onShowDoneChange(true);
    props.onShowRelationsChange?.(false);
    expect(readViewPref('graph', 'milestone')).toBeNull();
    expect(readViewPref('graph', 'done')).toBe('1');
    expect(readViewPref('graph', 'rel')).toBe('0');
  });
});
