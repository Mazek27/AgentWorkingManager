// Pure helpers of the project Settings tab (docs/plans/ui-redesign-a.md section 3.9): the General form's
// dirty state and patch, server 400 details per field, and the "Export and trash" counts line.
import { type Project, type UpdateProjectInput, WIP_LIMIT_MAX } from '@awm/shared';
import { isApiError, zodIssues } from '@/lib/common/errors';
import { countLabel } from '@/lib/format';

/** The General form's fields as strings (null values of the project show as ''). */
export interface GeneralDraft {
  name: string;
  rootPath: string;
  /** Other checkout roots (`Project.rootPaths`), one per line. */
  rootPaths: string;
  repoUrl: string;
  description: string;
  /** WIP limit per agent as typed (`0` = off). */
  wipLimit: string;
}

export const GENERAL_FIELDS = [
  'name',
  'rootPath',
  'rootPaths',
  'repoUrl',
  'description',
  'wipLimit',
] as const satisfies readonly (keyof GeneralDraft)[];

type GeneralSource = Pick<Project, 'name' | 'rootPath' | 'repoUrl' | 'description' | 'wipLimit'> &
  Partial<Pick<Project, 'rootPaths'>>;

/** The typed root path list: one path per line, trimmed, blank lines dropped. */
const rootPathsOf = (text: string) =>
  text
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);

export function generalDraftOf(project: GeneralSource): GeneralDraft {
  return {
    name: project.name,
    rootPath: project.rootPath ?? '',
    rootPaths: (project.rootPaths ?? []).join('\n'),
    repoUrl: project.repoUrl ?? '',
    description: project.description ?? '',
    wipLimit: String(project.wipLimit),
  };
}

/** Client-side problem of the name (the server checks the same): it is required. */
export function generalProblem(draft: Pick<GeneralDraft, 'name'>): string | null {
  return draft.name.trim() === '' ? 'Name is required.' : null;
}

/** The typed WIP limit as a number, or null when it is not a whole number in 0..WIP_LIMIT_MAX. */
function wipLimitOf(draft: Pick<GeneralDraft, 'wipLimit'>): number | null {
  const text = draft.wipLimit.trim();
  if (!/^\d+$/.test(text)) return null;
  const n = Number(text);
  return n <= WIP_LIMIT_MAX ? n : null;
}

/** Client-side problem of the WIP limit (the server checks the same range). */
export function wipLimitProblem(draft: Pick<GeneralDraft, 'wipLimit'>): string | null {
  return wipLimitOf(draft) === null ? `Enter a whole number from 0 to ${WIP_LIMIT_MAX} (0 = off).` : null;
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
  const rootPaths = rootPathsOf(draft.rootPaths);
  const curRoots = project.rootPaths ?? [];
  if (rootPaths.length !== curRoots.length || rootPaths.some((r, i) => r !== curRoots[i])) patch.rootPaths = rootPaths;
  const repoUrl = draft.repoUrl.trim() || null;
  if (repoUrl !== project.repoUrl) patch.repoUrl = repoUrl;
  const description = draft.description.trim() || null;
  if (description !== project.description) patch.description = description;
  const wipLimit = wipLimitOf(draft);
  if (wipLimit !== null && wipLimit !== project.wipLimit) patch.wipLimit = wipLimit;
  return Object.keys(patch).length > 0 ? patch : null;
}

/** Per-field messages of a server 400 (`details` = zod issues); `form` for anything not tied to a field. */
export type FieldErrors = Partial<Record<keyof GeneralDraft, string>> & { form?: string };

const FIELD_HINTS: Partial<Record<keyof GeneralDraft, string>> = {
  repoUrl: 'Expected an http(s) URL such as https://github.com/owner/repo.',
};

export function fieldErrorsOf(err: unknown): FieldErrors {
  if (!err) return {};
  if (isApiError(err, 400) && Array.isArray(err.details)) {
    const out: FieldErrors = {};
    for (const issue of zodIssues(err)) {
      const field = issue.path.split('.')[0] ?? '';
      const message = issue.message || 'Invalid value';
      if ((GENERAL_FIELDS as readonly string[]).includes(field)) {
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

/** `14 archived tasks · 2 tasks in the trash` (`· 1 subtask` appended when subtasks are in the trash). */
export function exportCountsText(archived: number, trash: { tasks: number; subtasks: number }): string {
  const inTrash =
    trash.subtasks > 0
      ? `${countLabel(trash.tasks, 'task')} and ${countLabel(trash.subtasks, 'subtask')}`
      : countLabel(trash.tasks, 'task');
  return `${countLabel(archived, 'archived task')} · ${inTrash} in the trash`;
}
