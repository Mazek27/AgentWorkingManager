import type { TaskRef } from '@awm/shared';
import type { ChipTask } from './TaskChips';

/** "waiting on N" chip text and tooltip: unfinished prerequisites, named via `index` when known. */
export function waitingOn(task: Pick<ChipTask, 'blockedBy'>, index?: ReadonlyMap<string, TaskRef>) {
  const open = task.blockedBy.filter((id) => index?.get(id)?.status !== 'done');
  const ids = open.length > 0 ? open : task.blockedBy;
  const names = ids.map((id) => index?.get(id)?.title ?? `#${id}`);
  const shown = names.slice(0, 2).join(', ');
  const more = names.length > 2 ? ` +${names.length - 2}` : '';
  return { text: `waiting on ${ids.length}: ${shown}${more}`, title: `Waiting on: ${names.join(', ')}` };
}
