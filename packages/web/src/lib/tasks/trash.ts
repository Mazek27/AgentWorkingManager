// Pure helpers for the trash (CONTRACT "Soft delete"): confirm texts, the toggle and the deleted-task banner.
import type { Trash } from '@awm/shared';
import { countLabel } from '@/lib/format';

/** Confirm text for deleting a task: it goes to the trash with its subtasks (and says how many are open). */
export function deleteTaskText(title: string, counts: { total: number; done: number }, childTotal = 0): string {
  const open = counts.total - counts.done;
  const subs =
    counts.total > 0 ? ` and its ${countLabel(counts.total, 'subtask')}${open > 0 ? ` (${open} open)` : ''}` : '';
  const kids =
    childTotal > 0
      ? ` Its ${countLabel(childTotal, 'child task')} (and their children) move to the trash with it; restoring it brings them back.`
      : '';
  return `Move task "${title}"${subs} to the trash? You can restore it from the project's Trash.${kids}`;
}

/** Confirm text for deleting a subtask. */
export function deleteSubtaskText(title: string): string {
  return `Move subtask "${title}" to the trash? You can restore it from the project's Trash.`;
}

/** Items in the trash: deleted tasks plus deleted subtasks of live tasks (0 while not loaded). */
export function trashCount(trash: Trash | undefined): number {
  return trash ? trash.tasks.length + trash.subtasks.length : 0;
}

/** The toggle shows while the trash has something, and stays while it is open (so it can be closed). */
export function showTrashToggle(count: number, open: boolean): boolean {
  return count > 0 || open;
}

/** Banner of a task page while the task is in the trash: `In the trash since <time>.` + this note. */
export const DELETED_BANNER_NOTE = 'It is hidden from the board and from agents; restore it to edit it again.';

/** Search params with the trash view toggled (`trash=1`); other params are kept. */
export function toggleTrashParam(params: URLSearchParams): URLSearchParams {
  const next = new URLSearchParams(params);
  if (next.get('trash') === '1') next.delete('trash');
  else next.set('trash', '1');
  return next;
}
