import type { TipsReport } from '@awm/shared';
import { EmptyState } from '@/components/common/EmptyState';
import { TipsReportCard } from '@/components/tips/TipsReportCard';

/** The latest Features tips reports, newest day first (sorted here too, so the order never depends on the server). */
export function TipsReportList({
  reports,
  projectNames,
}: {
  reports: ReadonlyArray<TipsReport>;
  projectNames?: ReadonlyMap<string, string>;
}) {
  if (reports.length === 0) {
    return (
      <EmptyState
        title="No Features tips yet"
        description="A report is produced once a day from check failures, flaky tests, retros and warnings. The first one appears after the next daily run."
      />
    );
  }
  const sorted = [...reports].sort((a, b) => b.day.localeCompare(a.day));
  return (
    <div className="flex flex-col gap-4">
      {sorted.map((r) => (
        <TipsReportCard key={r.id} report={r} projectNames={projectNames} />
      ))}
    </div>
  );
}
