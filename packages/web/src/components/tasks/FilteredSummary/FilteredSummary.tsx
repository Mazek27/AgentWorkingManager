import { EmptyState } from '@/components/common/EmptyState';
import { Badge } from '@/components/ui/Badge';
import { Button } from '@/components/ui/Button';
import { Icon } from '@/components/ui/Icon';
import type { FilterChip } from '@/lib/filters/filterModel';
import { countLabel } from '@/lib/format';

/**
 * While filters are active (Board and List): the removable chips of the chosen filters with "Clear all", the muted
 * `3 of 12 tasks` line (live region) and, when nothing matches, the "No tasks match these filters" state with a
 * Clear filters button. Nothing without filters.
 */
export function FilteredSummary({
  active,
  shown,
  total,
  onClear,
  chips = [],
  onRemoveChip,
}: {
  active: boolean;
  /** Tasks left after the filters. */
  shown: number;
  /** Tasks of the project (unfiltered). */
  total: number;
  onClear: () => void;
  /** One chip per chosen filter option (`useFilterChips`). */
  chips?: readonly FilterChip[];
  onRemoveChip?: (chip: FilterChip) => void;
}) {
  if (!active) return null;
  return (
    <>
      {chips.length > 0 && (
        <ul className="m-0 flex list-none flex-wrap items-center gap-1.5 p-0" aria-label="Active filters">
          {chips.map((chip) => (
            <li key={chip.key}>
              <Badge tone="neutral" ring className="gap-1 pr-1 text-[12px]">
                {chip.label}
                <button
                  type="button"
                  aria-label={`Remove filter ${chip.label}`}
                  className="inline-flex size-4 cursor-pointer items-center justify-center rounded-full text-muted hover:text-fg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
                  onClick={() => onRemoveChip?.(chip)}
                >
                  <Icon name="close" className="size-3" />
                </button>
              </Badge>
            </li>
          ))}
          <li>
            <Button size="sm" variant="ghost" onClick={onClear}>
              Clear all
            </Button>
          </li>
        </ul>
      )}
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
