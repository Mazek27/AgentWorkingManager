import type { ModelEffort } from '@awm/shared';
import { type MetricsColumn, MetricsTable } from '@/components/metrics/MetricsTable';
import { formatDuration, formatTokens, modelLabel } from '@/lib/tasks/effort';

const tokens = (r: ModelEffort, n: number) => (r.withTokens === 0 ? '-' : formatTokens(n));

const COLUMNS: MetricsColumn<ModelEffort>[] = [
  { header: 'Model', cell: (r) => modelLabel(r.model), className: (r) => `max-w-64 truncate ${r.model === null ? 'text-muted' : 'font-semibold'}` },
  { header: 'Count', cell: (r) => r.count },
  { header: 'Avg time', cell: (r) => formatDuration(r.avgSeconds) },
  { header: 'Input', cell: (r) => tokens(r, r.inputTokens) },
  { header: 'Output', cell: (r) => tokens(r, r.outputTokens) },
  { header: 'Cache read', cell: (r) => tokens(r, r.cacheReadTokens) },
  { header: 'Total', cell: (r) => formatDuration(r.totalSeconds) },
];

/**
 * Effort per model: Model · Count · Avg time · Input · Output · Cache read (token sums over the entries with token
 * counts) · Total time (server order: most output first, unknown last).
 */
export function ModelEffortTable({ rows }: { rows: readonly ModelEffort[] }) {
  return <MetricsTable caption="Per model" columns={COLUMNS} rows={rows} rowKey={(r) => r.model ?? 'unknown'} className="min-w-[520px]" />;
}
