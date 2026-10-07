import { readFileSync } from 'node:fs';
import { nanoid } from 'nanoid';
import type { SubtaskCounts } from '@awm/shared';

export const now = (): string => new Date().toISOString();

export const newId = (): string => nanoid(12);

/** Status histogram shape shared by subtask counts and project task counts. */
export type StatusCounts = SubtaskCounts;

export const emptyCounts = (): StatusCounts => ({ total: 0, todo: 0, in_progress: 0, done: 0, blocked: 0 });

let cachedVersion: string | undefined;

/** Version of the server package (packages/server/package.json), read once; resolves from both src/ and dist/. */
export function serverVersion(): string {
  cachedVersion ??= (
    JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version: string }
  ).version;
  return cachedVersion;
}
