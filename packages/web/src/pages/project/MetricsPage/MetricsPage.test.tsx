import type { Project, ProjectMetrics } from '@awm/shared';
import { Outlet, Route, Routes } from 'react-router';
import { describe, expect, it } from 'vitest';
import { keys } from '@/api/keys';
import type { ProjectOutletContext } from '@/components/shell/ProjectLayout';
import { DEFAULT_METRICS_RANGE } from '@/lib/projects/metrics';
import { DEFAULT_METRICS_WEEKS } from '@/lib/projects/throughput';
import { renderStatic } from '@/test/renderStatic';
import { MetricsPage } from './MetricsPage';

const ctx = {
  project: { id: 'p1', name: 'AWM', key: 'AWM' } as Project,
  agents: [],
  tab: 'metrics',
} as unknown as ProjectOutletContext;

const group = { key: null, name: 'All', count: 0, medianRatio: 0, estimateMinutes: 0, actualMinutes: 0, buckets: [] };
const metrics = {
  projectId: 'p1',
  from: '2026-01-01T00:00:00.000Z',
  to: '2026-01-31T00:00:00.000Z',
  generatedAt: '2026-01-31T00:00:00.000Z',
  totals: {
    statusMs: {},
    tasksCompleted: 0,
    subtasksCompleted: 0,
    cycleMs: { count: 0, medianMs: null, avgMs: null },
    taskCount: 0,
  },
  tasks: [],
  agents: [],
  effort: { steps: [], agents: [], models: [] },
  estimates: { total: group, templates: [], agents: [] },
  throughput: { weeks: 8, buckets: [{ weekStart: '2026-01-05', created: 1, completed: 2 }] },
  byAgent: [],
} as unknown as ProjectMetrics;

function render(data: ReadonlyArray<readonly [readonly unknown[], unknown]> = []) {
  return renderStatic(
    <Routes>
      <Route element={<Outlet context={ctx} />}>
        <Route path="/projects/:projectId/metrics" element={<MetricsPage />} />
      </Route>
    </Routes>,
    { route: '/projects/p1/metrics', data },
  );
}

describe('MetricsPage', () => {
  it('lays out tiles, Throughput and two 2-column grids with the four cards', () => {
    const html = render([
      [keys.metricsFor('p1', DEFAULT_METRICS_RANGE, false, Number(DEFAULT_METRICS_WEEKS)), metrics],
    ]);
    for (const label of ['done / week', 'cycle time', 'lead time', 'WIP', 'estimate accuracy'])
      expect(html).toContain(label);
    expect(html).toContain('Throughput');
    expect(html.match(/grid grid-cols-1 items-start gap-4 lg:grid-cols-2/g)).toHaveLength(2);
    const grids = html.split('lg:grid-cols-2"').slice(1);
    expect(grids[0]).toContain('Time in status');
    expect(grids[0]).toContain('Agents');
    expect(grids[1]).toContain('Effort');
    expect(grids[1]).toContain('Estimate');
  });

  it('reads the project agents with removed ones from its own key, a child of agentsFor (so agent.changed refreshes it)', () => {
    const key = keys.agentsForWithRemoved('p1');
    expect(key.slice(0, keys.agentsFor('p1').length)).toEqual([...keys.agentsFor('p1')]);
    expect(key.slice(0, keys.agentsForAll().length)).toEqual([...keys.agentsForAll()]);
    const html = render([
      [keys.metricsFor('p1', DEFAULT_METRICS_RANGE, false, Number(DEFAULT_METRICS_WEEKS)), metrics],
      [key, []],
    ]);
    expect(html).toContain('Agents');
  });

  it('shows no cards while the metrics are pending', () => {
    expect(render()).not.toContain('lg:grid-cols-2');
  });
});
