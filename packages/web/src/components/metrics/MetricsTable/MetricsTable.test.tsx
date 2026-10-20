import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { MetricsTable } from './MetricsTable';

describe('MetricsTable', () => {
  const rows = [
    { id: 'a', name: 'Alpha', n: 1 },
    { id: 'b', name: 'Beta', n: 2 },
  ];

  it('renders caption, edge paddings, row dividers and per-row classes', () => {
    const html = renderToStaticMarkup(
      <MetricsTable
        caption="Per thing"
        rows={rows}
        rowKey={(r) => r.id}
        className="min-w-[300px]"
        columns={[
          { header: 'Name', cell: (r) => r.name, className: (r) => (r.id === 'b' ? 'text-muted' : 'font-semibold') },
          { header: 'Mid', cell: (r) => r.n * 10 },
          { header: 'Count', cell: (r) => r.n },
        ]}
      />,
    );
    expect(html).toContain('<table class="w-full border-collapse text-[13px] min-w-[300px]">');
    expect(html).toContain('<caption class="pb-1 text-left text-[13px] font-semibold">Per thing</caption>');
    expect(html).toContain('<th class="py-2 px-2 text-left font-semibold border-b border-line pl-0">Name</th>');
    expect(html).toContain('<th class="py-2 px-2 text-left font-semibold border-b border-line">Mid</th>');
    expect(html).toContain('<th class="py-2 px-2 text-left font-semibold border-b border-line pr-0">Count</th>');
    expect(html).toContain(
      '<td class="px-2 py-2.5 tabular-nums border-b border-divider pl-0 font-semibold">Alpha</td>',
    );
    // The last row has no divider.
    expect(html).toContain('<td class="px-2 py-2.5 tabular-nums pl-0 text-muted">Beta</td>');
    expect(html).toContain('<td class="px-2 py-2.5 tabular-nums pr-0">2</td>');
  });

  it('omits the caption when none is given', () => {
    const html = renderToStaticMarkup(
      <MetricsTable rows={rows} rowKey={(r) => r.id} columns={[{ header: 'Name', cell: (r) => r.name }]} />,
    );
    expect(html).not.toContain('<caption');
  });
});
