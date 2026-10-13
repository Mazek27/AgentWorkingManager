/**
 * In-app link targets (react-router paths). Ids are nanoids, so `encodeURIComponent` is a no-op for real data; it
 * only guards against odd ids. The project tab hrefs live in `lib/nav.ts`.
 */

const enc = encodeURIComponent;

/** A project's default tab (the board). */
export const projectHref = (projectId: string) => `/projects/${enc(projectId)}`;

/** The task page; `focusQuestion` scrolls to (and focuses) its open question. */
export function taskPath(projectId: string, taskId: string, opts: { focusQuestion?: boolean } = {}): string {
  return `${projectHref(projectId)}/tasks/${enc(taskId)}${opts.focusQuestion ? '?focus=question' : ''}`;
}

/** Link target of a task card / row: straight to the open question when there is one. */
export function taskHref(task: { id: string; projectId: string; openQuestions: number }): string {
  return taskPath(task.projectId, task.id, { focusQuestion: task.openQuestions > 0 });
}

/** The Inbox with the question selected ("Answer in Inbox"). */
export const inboxQuestionHref = (questionId: string) => `/inbox?question=${enc(questionId)}`;

/** The List tab filtered by a milestone (CONTRACT "Task list filters"). */
export const milestoneTasksHref = (projectId: string, milestoneId: string) =>
  `${projectHref(projectId)}/list?milestone=${enc(milestoneId)}`;

/** The List tab filtered by a sprint (CONTRACT "Task list filters"). */
export const sprintTasksHref = (projectId: string, sprintId: string) =>
  `${projectHref(projectId)}/list?sprint=${enc(sprintId)}`;

/** The List tab showing archived tasks too (`?archived=1`, see `lib/taskFilters.ts`). */
export const archivedTasksHref = (projectId: string) => `${projectHref(projectId)}/list?archived=1`;

/** The List tab's trash view (`?trash=1`, see `lib/trash.ts`). */
export const trashHref = (projectId: string) => `${projectHref(projectId)}/list?trash=1`;
