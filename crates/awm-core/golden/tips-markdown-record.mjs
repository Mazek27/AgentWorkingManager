// Records the golden output of the Node tips renderer (packages/server/src/services/tips-markdown.ts) for the Rust
// port (crates/awm-core/src/services/tips_markdown/tests.rs): `node --experimental-transform-types --import ./crates/awm-cli/golden/register-ts.mjs crates/awm-core/golden/tips-markdown-record.mjs`.
// Inputs are full-shape `{ data: TipsReportData, title }` objects; `expected` is what Node renders. Never edit
// tips-markdown.json by hand, never re-record it to make the Rust side pass.
import { writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const { renderTipsMarkdown } = await import(join(here, '../../../packages/server/src/services/tips-markdown.ts'));

const totals = (over = {}) => ({ checks: 0, checkFailures: 0, flakyTests: 0, retros: 0, warnings: 0, ...over });
const data = (over = {}) => ({
  windowStart: '2026-10-27T10:00:00.000Z',
  windowEnd: '2026-10-28T10:00:00.000Z',
  totals: totals(),
  sections: [],
  ...over,
});
const section = (id, title, items) => ({ id, title, items });

const fixtures = [
  ['empty report', data({ totals: totals({ checks: 1 }) }), 'Tips *x*'],
  ['plain title, zero totals', data(), 'Tips for 2026-10-28: demo'],
  [
    'singular totals',
    data({ totals: totals({ checks: 1, checkFailures: 1, flakyTests: 1, retros: 1, warnings: 1 }) }),
    'Tips for 2026-10-28: all projects',
  ],
  [
    'plural totals',
    data({ totals: totals({ checks: 12, checkFailures: 3, flakyTests: 2, retros: 4, warnings: 11 }) }),
    'Tips',
  ],
  ['title with whitespace and escapes', data(), '  Tips\n_a_ `b` [c](d) <@1> ~e~ \\f  '],
  [
    'every section, singular and plural counts, details',
    data({
      totals: totals({ checks: 6, checkFailures: 3, flakyTests: 2, retros: 4, warnings: 11 }),
      sections: [
        section('friction', 'Recurring friction', [
          { label: 'Flaky tests.', count: 3, taskIds: ['a', 'b'] },
          { label: 'unclear brief', count: 1 },
        ]),
        section('checks', 'Failing checks', [
          { label: 'test runs failed', count: 2, detail: '2 of 5 runs failed; most failing: src/a.test.ts > a (2)' },
          { label: 'lint runs failed', count: 1, detail: '1 of 1 runs failed' },
        ]),
        section('flaky', 'Flaky tests', [
          { label: 'src/f.test.ts > timing', count: 2, detail: '2 retried passes in total' },
          { label: 'src/g.test.ts > race', count: 1, detail: '1 retried pass in total', projectId: 'p1' },
        ]),
        section('budget', 'Tasks over budget', [
          { label: 'AWM-1 B', count: 2, detail: '130% of $5.00 used ($6.50 spent)' },
        ]),
        section('overlaps', 'Repeated file overlaps', [{ label: 'AWM-1 ↔ AWM-2', count: 2, detail: 'x.ts, y.ts' }]),
        section('path_conflicts', 'Path conflicts', [{ label: 'AWM-3 C', count: 1, detail: 'shared.ts' }]),
        section('auto_resume', 'Auto-resumed tasks', [
          { label: 'AWM-4 D', count: 2, detail: 'gave up: the task stays orphaned' },
          { label: 'AWM-5 E', count: 1, detail: 'resumed by a worker' },
        ]),
      ],
    }),
    'Tips for 2026-10-28: demo',
  ],
  [
    'escaping and whitespace in labels and details, unicode',
    data({
      sections: [
        section('friction', 'Recurring *friction*', [
          { label: '  a\n\n b *bold* _it_ `c` [l](u) <@123> ~s~ \\ ', count: 1, detail: ' x\t*y*\n z ' },
          { label: 'ünï ↔ 日本語 😀', count: 2, detail: '' },
          { label: 'empty detail is dropped', count: 5 },
        ]),
      ],
    }),
    'T',
  ],
  [
    'timestamps with other times and millis',
    data({ windowStart: '2026-01-02T03:04:05.678Z', windowEnd: '2026-01-03T23:59:59.999Z' }),
    'T',
  ],
];

const out = fixtures.map(([name, d, title]) => ({
  name,
  input: { data: d, title },
  expected: renderTipsMarkdown(d, { title }),
}));
writeFileSync(join(here, 'tips-markdown.json'), `${JSON.stringify(out, null, 2)}\n`);
