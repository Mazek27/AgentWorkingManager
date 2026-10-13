import { BoardGroupSchema, type BoardGroup } from '@awm/shared';

/** The slice of `Storage` the preference needs (so tests can pass a fake or a throwing one). */
export type GroupStorage = Pick<Storage, 'getItem' | 'setItem'>;

export const boardGroupKey = (projectId: string) => `awm.boardGroup.${projectId}`;

/** The Board grouping last chosen in this browser for a project (`'none'` is stored explicitly); null when nothing valid is stored or storage fails. */
export function readBoardGroup(projectId: string, storage?: GroupStorage): BoardGroup | null {
  try {
    const parsed = BoardGroupSchema.safeParse((storage ?? localStorage).getItem(boardGroupKey(projectId)));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

/** Remembers the grouping; returns false when storage failed. */
export function writeBoardGroup(projectId: string, group: BoardGroup, storage?: GroupStorage): boolean {
  try {
    (storage ?? localStorage).setItem(boardGroupKey(projectId), group);
    return true;
  } catch {
    return false;
  }
}
