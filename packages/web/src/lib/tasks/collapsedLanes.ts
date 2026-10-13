import type { BoardGroup } from '@awm/shared';

/** The slice of `Storage` the preference needs (so tests can pass a fake or a throwing one). */
export type LaneStorage = Pick<Storage, 'getItem' | 'setItem'>;

export const collapsedLanesKey = (projectId: string, group: BoardGroup) => `awm.collapsedLanes.${projectId}.${group}`;

/** The swimlane rows (lane keys) this browser collapsed for a project and grouping; any storage or parse failure reads as "none". */
export function readCollapsedLanes(projectId: string, group: BoardGroup, storage?: LaneStorage): string[] {
  try {
    const parsed: unknown = JSON.parse((storage ?? localStorage).getItem(collapsedLanesKey(projectId, group)) ?? '[]');
    return Array.isArray(parsed) ? parsed.filter((k): k is string => typeof k === 'string') : [];
  } catch {
    return [];
  }
}

/** Remembers the collapsed rows; returns false when storage failed (the choice then lasts for the session only). */
export function writeCollapsedLanes(
  projectId: string,
  group: BoardGroup,
  keys: readonly string[],
  storage?: LaneStorage,
): boolean {
  try {
    (storage ?? localStorage).setItem(collapsedLanesKey(projectId, group), JSON.stringify(keys));
    return true;
  } catch {
    return false;
  }
}
