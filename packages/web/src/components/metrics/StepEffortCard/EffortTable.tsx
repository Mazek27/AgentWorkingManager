import type { StepEffort } from '@awm/shared';
import { type MetricsColumn, MetricsTable } from '@/components/metrics/MetricsTable';
import { avgTokensText, formatDuration } from '@/lib/tasks/effort';

export interface EffortRow extends Omit<StepEffort, 'title'> {
  key: string;
  label: string;
  /** Drawn muted (the UI pseudo agent). */
  muted?: boolean;
}

const VALUE_COLUMNS: MetricsColumn<EffortRow>[] = [
  { header: 'Count', cell: (r) => r.count },
  { header: 'Avg time', cell: (r) => formatDuration(r.avgSeconds) },
  { header: 'Avg in', cell: (r) => avgTokensText(r.avgInputTokens) },
  { header: 'Avg out', cell: (r) => avgTokensText(r.avgOutputTokens) },
  { header: 'Total', cell: (r) => formatDuration(r.totalSeconds) },
];

/** One effort table: name · Count · Avg time · Avg in · Avg out · Total (server order). */
export function EffortTable({
  caption,
  nameHeader,
  rows,
}: {
  caption: string;
  nameHeader: string;
  rows: readonly EffortRow[];
}) {
  const columns: MetricsColumn<EffortRow>[] = [
    {
      header: nameHeader,
      cell: (r) => r.label,
      className: (r) => `max-w-64 truncate ${r.muted ? 'text-muted' : 'font-semibold'}`,
    },
    ...VALUE_COLUMNS,
  ];
  return (
    <MetricsTable caption={caption} columns={columns} rows={rows} rowKey={(r) => r.key} className="min-w-[460px]" />
  );
}
