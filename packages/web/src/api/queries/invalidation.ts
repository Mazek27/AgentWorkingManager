import type { Question } from '@awm/shared';
import type { QueryClient } from '@tanstack/react-query';
import { invalidateForEvent } from '@/api/invalidate';

// Invalidation helpers shared by the mutation modules (live events also invalidate; double invalidation is fine).

export function invalidateTask(qc: QueryClient, projectId: string, taskId: string) {
  invalidateForEvent(qc, { type: 'task.changed', projectId, taskId });
  invalidateForEvent(qc, { type: 'activity.added', projectId, taskId });
}

export function invalidateSubtask(qc: QueryClient, projectId: string, taskId: string) {
  // A subtask change may also promote the parent task, which changes counts/status.
  invalidateForEvent(qc, { type: 'subtask.changed', projectId, taskId });
  invalidateForEvent(qc, { type: 'task.changed', projectId, taskId });
  invalidateForEvent(qc, { type: 'activity.added', projectId, taskId });
}

export function invalidateTemplates(qc: QueryClient, projectId: string) {
  invalidateForEvent(qc, { type: 'template.changed', projectId });
  invalidateForEvent(qc, { type: 'activity.added', projectId });
}

export function invalidateSchedules(qc: QueryClient, projectId: string) {
  invalidateForEvent(qc, { type: 'schedule.changed', projectId });
  invalidateForEvent(qc, { type: 'activity.added', projectId });
}

/** The digest schedule hangs off the project (`project.changed` refetches `keys.digestSettings`). */
export function invalidateDigest(qc: QueryClient, projectId: string) {
  invalidateForEvent(qc, { type: 'project.changed', projectId });
  invalidateForEvent(qc, { type: 'activity.added', projectId });
}

/** Board review settings / last result / report (`review.changed` refetches `keys.review(projectId)`). */
export function invalidateReview(qc: QueryClient, projectId: string) {
  invalidateForEvent(qc, { type: 'review.changed', projectId });
  invalidateForEvent(qc, { type: 'activity.added', projectId });
}

export function invalidateMilestones(qc: QueryClient, projectId: string) {
  invalidateForEvent(qc, { type: 'milestone.changed', projectId });
  invalidateForEvent(qc, { type: 'activity.added', projectId });
}

export function invalidateDecisions(qc: QueryClient, projectId: string) {
  invalidateForEvent(qc, { type: 'decision.changed', projectId });
  invalidateForEvent(qc, { type: 'activity.added', projectId });
}

export function invalidateViews(qc: QueryClient, projectId: string) {
  invalidateForEvent(qc, { type: 'view.changed', projectId });
  invalidateForEvent(qc, { type: 'activity.added', projectId });
}

export function invalidateLabels(qc: QueryClient, projectId: string) {
  invalidateForEvent(qc, { type: 'label.changed', projectId });
  invalidateForEvent(qc, { type: 'activity.added', projectId });
}

export function invalidateAppTypes(qc: QueryClient, projectId: string) {
  invalidateForEvent(qc, { type: 'app_type.changed', projectId });
  invalidateForEvent(qc, { type: 'activity.added', projectId });
}

export function invalidateFields(qc: QueryClient, projectId: string) {
  invalidateForEvent(qc, { type: 'field.changed', projectId });
  invalidateForEvent(qc, { type: 'activity.added', projectId });
}

// Questions: the server's question.changed event drives the refresh; invalidate here too so the
// answering tab updates even without live updates.
export function invalidateQuestion(qc: QueryClient, q: Pick<Question, 'id' | 'projectId' | 'taskId'>) {
  invalidateForEvent(qc, { type: 'question.changed', projectId: q.projectId, taskId: q.taskId, questionId: q.id });
  invalidateForEvent(qc, { type: 'activity.added', projectId: q.projectId, taskId: q.taskId });
}

export function invalidateWebhooks(qc: QueryClient, projectId: string, webhookId?: string) {
  invalidateForEvent(qc, { type: 'webhook.changed', projectId, ...(webhookId ? { webhookId } : {}) });
  invalidateForEvent(qc, { type: 'activity.added', projectId });
}

/** A sprint write: `sprint.changed` (task lists are refetched by its handler). */
export function invalidateSprints(qc: QueryClient, projectId: string) {
  invalidateForEvent(qc, { type: 'sprint.changed', projectId });
  invalidateForEvent(qc, { type: 'activity.added', projectId });
}
