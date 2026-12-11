// Records the golden output of the Node board-review renderer (packages/server/src/services/review-markdown.ts) for the
// Rust port (crates/awm-core/src/services/review_markdown/tests.rs):
// `node --experimental-transform-types --import ./crates/awm-cli/golden/register-ts.mjs crates/awm-core/golden/review-markdown-record.mjs`.
// Inputs are full-shape `ReviewReport` objects; `expected` is `{ markdown, counts, lines }` as Node renders them (the
// whole report, `reviewCountsText`, and `reviewFindingLine` of each finding). Never edit review-markdown.json by hand,
// never re-record it to make the Rust side pass.
import { writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const { renderReviewMarkdown, reviewCountsText, reviewFindingLine } = await import(
  join(here, '../../../packages/server/src/services/review-markdown.ts')
);

const KINDS = ['stale_in_progress', 'thin_todo', 'duplicate_title', 'orphaned', 'old_question', 'overdue_milestone'];
const settings = { staleDays: 3, questionDays: 2, minSteps: 2, duplicateThreshold: 0.8 };
const counts = (over = {}) => ({ ...Object.fromEntries(KINDS.map((k) => [k, 0])), ...over });
const f = (kind, title, detail, over = {}) => ({ kind, taskId: 't1', title, detail, ...over });
const report = (items, over = {}) => {
  const c = counts();
  for (const i of items) c[i.kind]++;
  const total = items.length;
  return {
    project: { id: 'p1', name: 'demo' },
    generatedAt: '2026-10-05T08:00:00.000Z',
    settings,
    counts: c,
    total,
    findings: { total, items },
    ...over,
  };
};

const listed = [f('orphaned', 'Only one listed', 'Held by stale agent a', { ageDays: 7 })];
const fixtures = [
  ['no findings', report([])],
  [
    'no findings, escaped project name and other thresholds',
    report([], {
      project: { id: 'p1', name: '  *My*\n_proj_ `x` [a](b) <c> ~d~ \\ ' },
      generatedAt: '2026-01-02T03:04:05.678Z',
      settings: { staleDays: 10, questionDays: 1, minSteps: 0, duplicateThreshold: 0.55 },
    }),
  ],
  [
    'one finding of each kind',
    report([
      f('stale_in_progress', 'Refactor the importer', 'No activity for 15 days', { ageDays: 15, taskKey: 'AWM-1' }),
      f('thin_todo', 'Thin todo', 'no description, 1 step (min 2)', { ageDays: 1 }),
      f('duplicate_title', 'New one', 'Similar to "Old one" (0.92)', {
        otherTaskId: 't2',
        otherTitle: 'Old one',
        score: 0.92,
      }),
      f('orphaned', 'Write the exporter', 'Held by stale agent bob', { ageDays: 0 }),
      f('old_question', 'Pick a chart library', 'Unanswered: Recharts or visx?', { ageDays: 2 }),
      f('overdue_milestone', 'v1', 'Due 2026-10-01, 1 open task', { taskId: null, milestoneId: 'm1', ageDays: 4 }),
    ]),
  ],
  [
    'several in one kind, with ageDays missing and escapes',
    report([
      f('thin_todo', 'a *b* _c_', 'detail `x`\n\n [l](u) <@1>  ~s~ \\', { ageDays: 3 }),
      f('thin_todo', 'ünï ↔ 日本語 😀', 'no description', {}),
      f('thin_todo', '  spaced \t out  ', '  ', { ageDays: 10 }),
    ]),
  ],
  [
    'more findings than listed',
    report(listed, {
      counts: counts({ orphaned: 25, thin_todo: 3 }),
      total: 28,
      findings: { total: 28, items: listed },
    }),
  ],
  [
    'count with exactly the listed items',
    report([
      f('old_question', 'Q', 'Unanswered: why?', { ageDays: 5 }),
      f('old_question', 'R', 'Unanswered: how?', { ageDays: 6 }),
    ]),
  ],
];

const out = fixtures.map(([name, r]) => ({
  name,
  input: r,
  expected: {
    markdown: renderReviewMarkdown(r),
    counts: reviewCountsText(r),
    lines: r.findings.items.map(reviewFindingLine),
  },
}));
writeFileSync(join(here, 'review-markdown.json'), `${JSON.stringify(out, null, 2)}\n`);
