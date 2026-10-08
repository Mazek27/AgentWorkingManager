import type { StatusMs } from '@awm/shared';
import { formatDuration } from '@/lib/format';
import { STATUS_ORDER, statusLabel } from '@/lib/status';

/** Tooltip of a stacked bar: `To do: 1h 05m · In progress: 3h 20m`. */
export function barTitle(ms: StatusMs): string {
  return STATUS_ORDER.filter((s) => ms[s] > 0)
    .map((s) => `${statusLabel(s)}: ${formatDuration(ms[s])}`)
    .join(' · ');
}
