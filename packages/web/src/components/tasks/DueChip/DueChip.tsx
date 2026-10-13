import type { Status } from '@awm/shared';
import { useTick } from '@/hooks/useTick';
import { Badge } from '@/components/ui/Badge';
import { dueLabel, dueState, dueTip, localToday } from '@/lib/tasks/dueDate';

const TONE = { overdue: 'red', soon: 'amber', later: 'neutral' } as const;

/**
 * Due-date chip (CONTRACT "Due dates"): `3d overdue` (red), `Due today` / `Due tomorrow` / `Due Oct 15` (amber while
 * due soon), `Due Oct 20` (neutral later); nothing without a due date or for a done task. Judged against the viewer's
 * local day, re-checked every minute so it flips at midnight.
 */
export function DueChip({ task }: { task: { dueDate?: string | null; status: Status } }) {
  const today = localToday(useTick(60_000));
  // `dueDate` may be missing: list items of a server from before the due-date column (blue/green overlap).
  const state = dueState(task, today);
  if (!state || !task.dueDate) return null;
  const tip = dueTip(task.dueDate, today);
  return (
    <Badge tone={TONE[state]} semantic={state === 'overdue'} tip={tip} aria-label={tip}>
      {dueLabel(task.dueDate, today)}
    </Badge>
  );
}
