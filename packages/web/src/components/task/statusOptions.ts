import { STATUSES, type Status, SUBTASK_STATUSES, type SubtaskStatus } from '@awm/shared';
import type { SelectOption } from '@/components/ui/Select';
import { statusLabel } from '@/lib/tasks/status';

/** The subtask statuses as Select options (subtask status in its details; subtasks never take `in_review`). */
export const STATUS_OPTIONS: ReadonlyArray<SelectOption<SubtaskStatus>> = SUBTASK_STATUSES.map((s) => ({
  value: s,
  label: statusLabel(s),
}));

/** Task status options of the property card: `in_review` only with the review gate (or while the task is in review). */
export function taskStatusOptions(showReview: boolean): ReadonlyArray<SelectOption<Status>> {
  return STATUSES.filter((s) => s !== 'in_review' || showReview).map((s) => ({ value: s, label: statusLabel(s) }));
}
