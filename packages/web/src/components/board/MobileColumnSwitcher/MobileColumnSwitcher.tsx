import type { Status } from '@awm/shared';
import { SegmentedControl } from '@/components/ui/SegmentedControl';
import { statusLabel } from '@/lib/tasks/status';

/**
 * The phone board's column switcher: a bar fixed to the bottom of the screen (below `md`) with one segment per
 * visible status, `To do · 12`. Hidden columns are left out (`pickMobileColumn` never picks one; the current value always stays). The board itself
 * keeps every column loaded; the switcher only picks which one shows (`KanbanBoard` `mobileColumn`).
 */
export function MobileColumnSwitcher({
  statuses,
  hidden = [],
  totals,
  value,
  onChange,
}: {
  statuses: readonly Status[];
  hidden?: readonly Status[];
  totals: Partial<Record<Status, number>>;
  value: Status;
  onChange: (status: Status) => void;
}) {
  const options = statuses
    .filter((s) => s === value || !hidden.includes(s))
    .map((s) => ({ id: s, label: `${statusLabel(s)} · ${totals[s] ?? 0}` }));
  return (
    <div className="fixed inset-x-0 bottom-0 z-30 border-t border-line bg-surface px-3 pt-2.5 pb-3.5 md:hidden">
      <SegmentedControl
        aria-label="Board column"
        options={options}
        value={value}
        onChange={onChange}
        className="flex w-full flex-nowrap"
        triggerClassName="min-w-0 flex-auto whitespace-nowrap px-1 text-xs"
      />
    </div>
  );
}
