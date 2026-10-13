import { readFileSync } from 'node:fs';
import { nanoid } from 'nanoid';
import type { SubtaskCounts, SubtaskModelCounts, TaskCounts } from '@awm/shared';

export const now = (): string => new Date().toISOString();

export const newId = (): string => nanoid(12);

/** Status histogram of subtasks (`subtaskCounts`). */
export type StatusCounts = SubtaskCounts;

export const emptyCounts = (): StatusCounts => ({ total: 0, todo: 0, in_progress: 0, done: 0, blocked: 0 });

/** Subtasks per model (`subtaskModels`), all zero. */
export const emptyModelCounts = (): SubtaskModelCounts => ({ opus: 0, sonnet: 0, haiku: 0, none: 0 });

/** Status histogram of tasks (project `taskCounts`): the subtask statuses plus `in_review`. */
export const emptyTaskCounts = (): TaskCounts => ({ ...emptyCounts(), in_review: 0 });

let cachedVersion: string | undefined;

/** Version of the server package (packages/server/package.json), read once; resolves from both src/ and dist/. */
export function serverVersion(): string {
  cachedVersion ??= (
    JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version: string }
  ).version;
  return cachedVersion;
}
