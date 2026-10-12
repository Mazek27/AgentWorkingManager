import type { Status } from '@awm/shared';
import { STATUS_ORDER } from '@/lib/tasks/status';

/** The slice of `Storage` the preference needs (so tests can pass a fake or a throwing one). */
export type ColumnStorage = Pick<Storage, 'getItem' | 'setItem'>;

export const hiddenColumnsKey = (projectId: string) => `awm.hiddenColumns.${projectId}`;

/** The board columns this browser hid for a project; any storage or parse failure reads as "none hidden". */
export function readHiddenColumns(projectId: string, storage?: ColumnStorage): Status[] {
  try {
    const parsed: unknown = JSON.parse((storage ?? localStorage).getItem(hiddenColumnsKey(projectId)) ?? '[]');
    return Array.isArray(parsed) ? STATUS_ORDER.filter((s) => parsed.includes(s)) : [];
  } catch {
    return [];
  }
}

/** Remembers the hidden columns; returns false when storage failed (the choice then lasts for the session only). */
export function writeHiddenColumns(projectId: string, hidden: readonly Status[], storage?: ColumnStorage): boolean {
  try {
    (storage ?? localStorage).setItem(hiddenColumnsKey(projectId), JSON.stringify(hidden));
    return true;
  } catch {
    return false;
  }
}
