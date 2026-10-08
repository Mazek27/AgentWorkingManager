// Pure helpers of the project Settings tab (docs/plans/ui-redesign-a.md section 3.9): the General form's
// dirty state and patch, server 400 details per field, and the "Export and trash" counts line.
import type { Project, UpdateProjectInput } from '@awm/shared';
import { ApiError } from '../api/client';

/** The General form's fields as strings (null values of the project show as ''). */
export interface GeneralDraft {
  name: string;
  rootPath: string;
  repoUrl: string;
  description: string;
}

export const GENERAL_FIELDS = ['name', 'rootPath', 'repoUrl', 'description'] as const satisfies readonly (keyof GeneralDraft)[];

type GeneralSource = Pick<Project, 'name' | 'rootPath' | 'repoUrl' | 'description'>;

export function generalDraftOf(project: GeneralSource): GeneralDraft {
  return {
    name: project.name,
    rootPath: project.rootPath ?? '',
    repoUrl: project.repoUrl ?? '',
    description: project.description ?? '',
  };
}

/** Client-side problem of the draft (the server checks the same): only the name is required. */
export function generalProblem(draft: GeneralDraft): string | null {
  return draft.name.trim() === '' ? 'Name is required.' : null;
}

/**
 * `PATCH /api/projects/:id` body with only the fields that differ from the project (trimmed; an emptied
 * optional field becomes null). Null when nothing changed, so the Save button can stay disabled.
 */
export function generalPatch(project: GeneralSource, draft: GeneralDraft): UpdateProjectInput | null {
  const patch: UpdateProjectInput = {};
  const name = draft.name.trim();
  if (name !== project.name) patch.name = name;
  const rootPath = draft.rootPath.trim() || null;
  if (rootPath !== project.rootPath) patch.rootPath = rootPath;
  const repoUrl = draft.repoUrl.trim() || null;
  if (repoUrl !== project.repoUrl) patch.repoUrl = repoUrl;
  const description = draft.description.trim() || null;
  if (description !== project.description) patch.description = description;
  return Object.keys(patch).length > 0 ? patch : null;
}

/** Per-field messages of a server 400 (`details` = zod issues); `form` for anything not tied to a field. */
export type FieldErrors = Partial<Record<keyof GeneralDraft, string>> & { form?: string };

const FIELD_HINTS: Partial<Record<keyof GeneralDraft, string>> = {
  repoUrl: 'Expected an http(s) URL such as https://github.com/owner/repo.',
};

export function fieldErrorsOf(err: unknown): FieldErrors {
  if (!err) return {};
  if (err instanceof ApiError && err.status === 400 && Array.isArray(err.details)) {
    const out: FieldErrors = {};
    for (const issue of err.details as Array<{ path?: unknown[]; message?: string }>) {
      const field = Array.isArray(issue.path) ? issue.path[0] : undefined;
      const message = issue.message ?? 'Invalid value';
      if (typeof field === 'string' && (GENERAL_FIELDS as readonly string[]).includes(field)) {
        const key = field as keyof GeneralDraft;
        if (!out[key]) out[key] = FIELD_HINTS[key] ? `${message}. ${FIELD_HINTS[key]}` : message;
      } else if (!out.form) {
        out.form = message;
      }
    }
    return Object.keys(out).length > 0 ? out : { form: err.message };
  }
  return { form: err instanceof Error ? err.message : String(err) };
}

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;

/** `14 archived tasks · 2 tasks in the trash` (`· 1 subtask` appended when subtasks are in the trash). */
export function exportCountsText(archived: number, trash: { tasks: number; subtasks: number }): string {
  const inTrash = trash.subtasks > 0 ? `${plural(trash.tasks, 'task')} and ${plural(trash.subtasks, 'subtask')}` : plural(trash.tasks, 'task');
  return `${plural(archived, 'archived task')} · ${inTrash} in the trash`;
}
