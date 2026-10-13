import { FieldValueSchema, type TaskLabelRef, type TaskWithCounts, type UpdateTaskInput } from '@awm/shared';

/** Drops sent but not settled yet: task id -> the PATCH body. */
export type PendingDrops = ReadonlyMap<string, UpdateTaskInput>;

/**
 * The task as the dropped PATCH will leave it (status, agent, priority, milestone, sprint, labels, custom field values), so
 * the card sits in its target cell until the request settles and the refetch lands. Labels unknown to `labels` keep
 * their ref from the task, ids found nowhere are skipped; a `fieldValues` null removes that field's value.
 */
export function applyDrop(task: TaskWithCounts, patch: UpdateTaskInput, labels: readonly TaskLabelRef[]): TaskWithCounts {
  const next: TaskWithCounts = { ...task };
  if (patch.status) next.status = patch.status;
  if (patch.priority) next.priority = patch.priority;
  if (patch.assignedAgentId !== undefined) next.assignedAgentId = patch.assignedAgentId;
  if (patch.milestoneId !== undefined) next.milestoneId = patch.milestoneId;
  if (patch.sprintId !== undefined) next.sprintId = patch.sprintId;
  if (patch.labelIds) {
    const known = new Map<string, TaskLabelRef>([...labels, ...task.labels].map((l) => [l.id, l]));
    next.labels = patch.labelIds.flatMap((id) => {
      const ref = known.get(id);
      return ref ? [ref] : [];
    });
  }
  if (patch.fieldValues) {
    const fields = { ...task.fields };
    for (const [id, raw] of Object.entries(patch.fieldValues)) {
      const value = FieldValueSchema.safeParse(raw);
      if (value.success) fields[id] = value.data;
      else delete fields[id];
    }
    next.fields = fields;
  }
  return next;
}

/** `tasks` with every pending drop applied (same array when nothing is pending). */
export function withPendingDrops(
  tasks: TaskWithCounts[],
  pending: PendingDrops,
  labels: readonly TaskLabelRef[],
): TaskWithCounts[] {
  if (pending.size === 0) return tasks;
  return tasks.map((t) => {
    const patch = pending.get(t.id);
    return patch ? applyDrop(t, patch, labels) : t;
  });
}
