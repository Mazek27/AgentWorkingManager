import { DEFAULT_PRIORITY, type Estimate, type Priority, type TaskTemplate } from '@awm/shared';

export interface PrefillFields {
  description: string;
  priority: Priority;
  estimate: Estimate | null;
}

/** What a template fills into the form (the form defaults for a missing template or a null field). */
export function templateDefaults(t: TaskTemplate | null): PrefillFields {
  return {
    description: t?.taskDescription ?? '',
    priority: t?.priority ?? DEFAULT_PRIORITY,
    estimate: t?.estimate ?? null,
  };
}

/**
 * The form values after switching from template `prev` to `next`: a field takes the new template's value only when the
 * user has not edited it (it still equals what `prev` filled, or the form default when `prev` is null). Edited values stay.
 */
export function templatePrefill(
  prev: TaskTemplate | null,
  next: TaskTemplate | null,
  current: PrefillFields,
): PrefillFields {
  const was = templateDefaults(prev);
  const now = templateDefaults(next);
  return {
    description: current.description === was.description ? now.description : current.description,
    priority: current.priority === was.priority ? now.priority : current.priority,
    estimate: current.estimate === was.estimate ? now.estimate : current.estimate,
  };
}
