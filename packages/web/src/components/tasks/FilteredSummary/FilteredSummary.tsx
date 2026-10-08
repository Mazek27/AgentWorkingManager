import { EmptyState } from '@/components/common/EmptyState';
import { Button } from '@/components/ui/Button';
import { countLabel } from '@/lib/format';

/**
 * While filters are active (Board and List): the muted `3 of 12 tasks` line (live region) and, when nothing
 * matches, the "No tasks match these filters" state with a Clear filters button. Nothing without filters.
 */
export function FilteredSummary({
  active,
  shown,
  total,
  onClear,
}: {
  active: boolean;
  /** Tasks left after the filters. */
  shown: number;
  /** Tasks of the project (unfiltered). */
  total: number;
  onClear: () => void;
}) {
  if (!active) return null;
  return (
    <>
      <p className="text-xs text-muted" aria-live="polite">
        {shown} of {countLabel(total, 'task')}
      </p>
      {shown === 0 && (
        <EmptyState title="No tasks match these filters">
          <Button onClick={onClear}>Clear filters</Button>
        </EmptyState>
      )}
    </>
  );
}
