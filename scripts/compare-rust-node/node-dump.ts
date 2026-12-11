// Dumps the read-model services of the Node server (overview, metrics, timeline, trace, agent costs, task actual time /
// effort) for every project and live task of a database copy, with a fixed clock, as one JSON file. The Rust side is
// the ignored test `crates/awm-core/tests/compare_node.rs`; `compare.mjs` diffs the two. See README.md here.
//
//   AWM_EMBED=off pnpm --filter @awm/server exec tsx ../../scripts/compare-rust-node/node-dump.ts <db copy> <out.json>
import { writeFileSync } from 'node:fs';
import { openDb } from '../../packages/server/src/db/index.js';
import { EventBus } from '../../packages/server/src/events.js';
import { createServices } from '../../packages/server/src/services/index.js';
import { summarizeOverview } from '../../packages/server/src/services/overview.js';

const [dbPath, out] = process.argv.slice(2);
if (!dbPath || !out) throw new Error('usage: node-dump.ts <db copy> <out.json>');
// The backup was taken at 03:00:17 UTC: a clock just after it keeps every row in the past and open intervals open.
const now = Date.parse('2026-12-11T03:30:00.000Z');
const DAY = 86_400_000;
const iso = (ms: number) => new Date(ms).toISOString();
// Windows as `resolveMetricsWindow` / `resolveTimelineWindow` resolve them; the Rust test reads them from the dump.
const metricsWindows = {
  default: { from: iso(now - 30 * DAY), to: iso(now) },
  week: { from: iso(now - 7 * DAY), to: iso(now) },
  max: { from: iso(now - 366 * DAY), to: iso(now) },
  past: { from: '2026-11-01T00:00:00.000Z', to: '2026-11-15T12:00:00.000Z' },
  subtasksArchived: { from: iso(now - 30 * DAY), to: iso(now), includeSubtasks: true, includeArchived: true },
  weeks4: { from: iso(now - 90 * DAY), to: iso(now), weeks: 4 },
};
const timelineWindows = {
  default: { from: iso(now - DAY), to: iso(now), gapMs: 30 * 60_000 },
  week: { from: iso(now - 7 * DAY), to: iso(now), gapMs: 30 * 60_000 },
  past: { from: '2026-12-01T06:00:00.000Z', to: '2026-12-03T06:00:00.000Z', gapMs: 5 * 60_000 },
};
// actualOfTask / subtaskActuals read Date.now(): pin it.
Date.now = () => now;

const { sqlite, db } = openDb(dbPath);
const services = createServices(db, new EventBus());
const safe = <T>(f: () => T) => {
  try {
    return f();
  } catch (e) {
    return { error: String((e as Error).message) };
  }
};

const projectIds = (sqlite.prepare('SELECT id FROM projects ORDER BY id').all() as { id: string }[]).map((r) => r.id);
const taskIds = (
  sqlite.prepare('SELECT id FROM tasks WHERE deleted_at IS NULL ORDER BY id').all() as { id: string }[]
).map((r) => r.id);

const overview = services.overview.get(now);
const result: Record<string, unknown> = {
  now,
  metricsWindows,
  timelineWindows,
  taskIds,
  overview,
  summary: summarizeOverview(overview),
  agentCosts: services.agentCost.list(),
  metrics: {},
  timeline: {},
  trace: {},
  actual: {},
};
for (const pid of projectIds) {
  const m: Record<string, unknown> = {};
  for (const [name, w] of Object.entries(metricsWindows))
    m[name] = safe(() => services.metrics.forProject(pid, w, now));
  (result.metrics as Record<string, unknown>)[pid] = m;
  const t: Record<string, unknown> = {};
  for (const [name, w] of Object.entries(timelineWindows)) t[name] = safe(() => services.timeline.get(pid, w, now));
  (result.timeline as Record<string, unknown>)[pid] = t;
}
for (const id of taskIds) {
  (result.trace as Record<string, unknown>)[id] = safe(() => services.trace.get(id, now));
  (result.actual as Record<string, unknown>)[id] = safe(() => {
    const d = services.tasks.get(id, { activityLimit: 0 });
    if (!d) return null;
    const { actualMinutes, actualSource, effort, subtaskActualMinutes } = d;
    return { actualMinutes, actualSource, effort, subtaskActualMinutes };
  });
}
writeFileSync(out, JSON.stringify(result));
console.log(`node: ${projectIds.length} projects, ${taskIds.length} tasks -> ${out}`);
