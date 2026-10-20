import { SUBTASK_MODELS, type SubtaskSpec, subtaskSpecOf } from '@awm/shared';

/**
 * Soft warning on a create / add / sync result (MCP and REST) when new steps have no `model` (never blocks), e.g.
 * `2 subtask(s) have no model (opus|sonnet|haiku): A; B. Set it with ...`. Undefined when none is missing.
 */
export function modelWarning(titles: string[]): string | undefined {
  if (titles.length === 0) return undefined;
  return (
    `${titles.length} subtask(s) have no model (${SUBTASK_MODELS.join('|')}): ${titles.join('; ')}. ` +
    'Set it with update_subtask model so an orchestrator knows which model executes each step.'
  );
}

/** Titles of the explicit `subtasks` input items without a model (template steps are not in the input). */
export const unmodelled = (specs: SubtaskSpec[] | undefined): string[] =>
  (specs ?? [])
    .map(subtaskSpecOf)
    .filter((s) => s.model === null)
    .map((s) => s.title);

/** `{ modelWarning }` to spread into a result, or `{}` when every step has a model. */
export const withModelWarning = (titles: string[]): { modelWarning?: string } => {
  const warning = modelWarning(titles);
  return warning ? { modelWarning: warning } : {};
};
