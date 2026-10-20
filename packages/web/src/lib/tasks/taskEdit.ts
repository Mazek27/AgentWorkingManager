/** Pure helpers of the task page's edit mode (title and description form). */

export interface TaskEditDraft {
  title: string;
  description: string;
}

export interface TaskEditPatch {
  title?: string;
  description?: string | null;
}

export const TITLE_MAX_LENGTH = 300;
export const DESCRIPTION_MAX_LENGTH = 10000;

/** Title is trimmed; description keeps leading whitespace but drops trailing whitespace (blank = empty). */
export function normalizeDraft(draft: TaskEditDraft): TaskEditDraft {
  return { title: draft.title.trim(), description: draft.description.replace(/\s+$/, '') };
}

/** A blank title cannot be saved (titles are required). */
export function canSaveDraft(draft: TaskEditDraft): boolean {
  return draft.title.trim().length > 0;
}

/**
 * Only the fields that differ from `base` (the values the edit started from, not the live task, so a change an agent
 * made meanwhile is not overwritten with the stale draft). A blank description clears it (`null`).
 * Returns `null` when nothing changed or the title is blank.
 */
export function buildTaskEditPatch(
  base: { title: string; description: string | null },
  draft: TaskEditDraft,
): TaskEditPatch | null {
  if (!canSaveDraft(draft)) return null;
  const next = normalizeDraft(draft);
  const patch: TaskEditPatch = {};
  if (next.title !== base.title) patch.title = next.title;
  if (next.description !== (base.description ?? ''))
    patch.description = next.description === '' ? null : next.description;
  return Object.keys(patch).length > 0 ? patch : null;
}

/** Notes as the replace-all notes editor saves them: trailing whitespace dropped, blank = `null` (clears them). */
export function normalizeNotes(text: string): string | null {
  return text.trim() ? text.replace(/\s+$/, '') : null;
}
