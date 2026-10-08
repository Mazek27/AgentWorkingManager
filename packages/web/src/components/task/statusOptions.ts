import { STATUSES, type Status } from '@awm/shared';
import type { SelectOption } from '@/components/ui/Select';
import { statusLabel } from '@/lib/status';

/** The four statuses as Select options (task status in the property card, subtask status in its details). */
export const STATUS_OPTIONS: ReadonlyArray<SelectOption<Status>> = STATUSES.map((s) => ({ value: s, label: statusLabel(s) }));
