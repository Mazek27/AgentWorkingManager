import type { Status } from '@awm/shared';
import { WarningIcon } from '@/components/common/BadgeIcons';
import { Badge } from '@/components/ui/Badge';
import { useTick } from '@/hooks/useTick';
import { dueLabel, dueState, dueTip, localToday } from '@/lib/tasks/dueDate';

type DueTask = { dueDate?: string | null; status: Status };

/** Which chip slot a due chip belongs in: overdue = Alert family, everything else = Data family. */
export type DueSlot = 'alert' | 'data';

/** True when the task is open and past its due date (the Alert-slot chip), judged against the local day `today`. */
export function isOverdue(task: DueTask, today: string = localToday()): boolean {
  return dueState(task, today) === 'overdue';
}

/**
 * Due-date chip (CONTRACT "Due dates"): `3d overdue` (Alert family: red, weight 600, warning icon), `Due today` /
 * `Due tomorrow` / `Due Oct 15` (Data family: amber `mono ring` while due soon, a value that needs attention), `Due Oct 20`
 * (neutral Data ring later); nothing without a due date or for a done task. Judged against the viewer's local day, re-checked every minute so it flips at
 * midnight. `only` renders just one slot (`'alert'` = overdue, `'data'` = soon / later) so TaskChips can place the two
 * kinds in different places; without it whatever applies is rendered.
 */
export function DueChip({ task, only }: { task: DueTask; only?: DueSlot }) {
  const today = localToday(useTick(60_000));
  // `dueDate` may be missing: list items of a server from before the due-date column (blue/green overlap).
  const state = dueState(task, today);
  if (!state || !task.dueDate) return null;
  if (only && (state === 'overdue') !== (only === 'alert')) return null;
  const tip = dueTip(task.dueDate, today);
  const label = dueLabel(task.dueDate, today);
  if (state === 'overdue') {
    return (
      <Badge tone="red" semantic icon={<WarningIcon />} tip={tip} aria-label={tip}>
        {label}
      </Badge>
    );
  }
  if (state === 'soon') {
    return (
      <Badge tone="amber" mono ring tip={tip} aria-label={tip}>
        {label}
      </Badge>
    );
  }
  return (
    <Badge tone="neutral" mono ring tip={tip} aria-label={tip}>
      {label}
    </Badge>
  );
}
