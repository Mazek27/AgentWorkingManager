import type { TaskPark } from '@awm/shared';
import { absoluteTime, compactAgo, formatClock } from '@/lib/format';

const KIND_WORDS: Record<TaskPark['kind'], string> = {
  command: 'run',
  file: 'file',
  lease: 'lease',
  task: 'task',
  question: 'question',
};

export const isParkOverdue = (park: Pick<TaskPark, 'deadline'>, now: number) => Date.parse(park.deadline) < now;

/** `run "related tests", until 18:30`; a deadline on another day carries its date. */
export function parkDetail(park: Pick<TaskPark, 'kind' | 'target' | 'deadline'>, now: number): string {
  const end = new Date(park.deadline);
  const sameDay = end.toDateString() === new Date(now).toDateString();
  const until = sameDay ? formatClock(end.getTime()) : absoluteTime(park.deadline);
  return `${KIND_WORDS[park.kind]} "${park.target}", until ${until}`;
}

/** `Parked 42m: run "related tests", until 18:30`, prefixed `Wait overdue. ` past the deadline. */
export function parkText(park: TaskPark, now: number): string {
  const overdue = isParkOverdue(park, now) ? 'Wait overdue. ' : '';
  return `${overdue}Parked ${compactAgo(park.since, now)}: ${parkDetail(park, now)}`;
}
