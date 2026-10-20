import type { ModelEffort } from '@awm/shared';
import { type MetricsColumn, MetricsTable } from '@/components/metrics/MetricsTable';
import { formatDuration, formatTokens, formatUsd, modelLabel } from '@/lib/tasks/effort';

const tokens = (r: ModelEffort, n: number) => (r.withTokens === 0 ? '-' : formatTokens(n));

const BASE_COLUMNS: MetricsColumn<ModelEffort>[] = [
  {
    header: 'Model',
    cell: (r) => modelLabel(r.model),
    className: (r) => `max-w-64 truncate ${r.model === null ? 'text-muted' : 'font-semibold'}`,
  },
  { header: 'Count', cell: (r) => r.count },
  { header: 'Avg time', cell: (r) => formatDuration(r.avgSeconds) },
  { header: 'Input', cell: (r) => tokens(r, r.inputTokens) },
  { header: 'Output', cell: (r) => tokens(r, r.outputTokens) },
  { header: 'Cache read', cell: (r) => tokens(r, r.cacheReadTokens) },
  { header: 'Total', cell: (r) => formatDuration(r.totalSeconds) },
];

const COST_COLUMN: MetricsColumn<ModelEffort> = {
  header: 'Cost',
  cell: (r) => (r.costUsd == null ? '-' : formatUsd(r.costUsd)),
};

/**
 * Effort per model: Model · Count · Avg time · Input · Output · Cache read (token sums over the entries with token
 * counts) · Total time (server order: most output first, unknown last).
 */
export function ModelEffortTable({ rows, caption = 'Per model' }: { rows: readonly ModelEffort[]; caption?: string }) {
  // The Cost column only when the server sent costs (`costUsd` absent on older servers).
  const COLUMNS = rows.some((r) => r.costUsd !== undefined)
    ? [...BASE_COLUMNS.slice(0, 6), COST_COLUMN, ...BASE_COLUMNS.slice(6)]
    : BASE_COLUMNS;
  return (
    <MetricsTable
      caption={caption}
      columns={COLUMNS}
      rows={rows}
      rowKey={(r) => r.model ?? 'unknown'}
      className="min-w-[520px]"
    />
  );
}
