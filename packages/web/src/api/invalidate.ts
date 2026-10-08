import type { QueryClient } from '@tanstack/react-query';
import type { ServerEvent } from '@awm/shared';
import { keys } from './keys';

/** Maps a server event to query invalidations (see docs/CONTRACT.md). */
export function invalidateForEvent(qc: QueryClient, ev: ServerEvent): void {
  const inv = (queryKey: readonly unknown[]) => void qc.invalidateQueries({ queryKey });
  switch (ev.type) {
    case 'project.changed':
      inv(keys.projects());
      inv(keys.project(ev.projectId));
      inv(keys.overview());
      break;
    case 'task.changed':
      inv(keys.projects());
      inv(keys.tasks(ev.projectId));
      if (ev.taskId) inv(keys.task(ev.taskId));
      // Status / milestone changes move the milestones' task counts.
      inv(keys.milestones(ev.projectId));
      // Notes may have been replaced (a new history entry); only fetched while a History panel is open.
      if (ev.taskId) inv(keys.noteVersionsOf(ev.taskId));
      // A deleted or finished task removes its open questions.
      inv(keys.questions(ev.projectId));
      inv(keys.overview());
      // Completions, summaries and links feed an open Export preview.
      inv(keys.changelog(ev.projectId));
      // Delete / restore (and purge) move tasks in and out of the trash.
      inv(keys.trash(ev.projectId));
      break;
    case 'question.changed':
      inv(keys.projects());
      inv(keys.tasks(ev.projectId));
      if (ev.taskId) inv(keys.task(ev.taskId));
      inv(keys.questions(ev.projectId));
      inv(keys.overview());
      break;
    case 'subtask.changed':
      inv(keys.tasks(ev.projectId));
      if (ev.taskId) inv(keys.task(ev.taskId));
      if (ev.taskId) inv(keys.noteVersionsOf(ev.taskId));
      inv(keys.overview());
      inv(keys.changelog(ev.projectId));
      inv(keys.trash(ev.projectId));
      break;
    case 'activity.added':
      if (ev.taskId) inv(keys.task(ev.taskId));
      inv(keys.activity(ev.projectId));
      // Every state change writes activity, so metrics (time in status, sessions, completions) follow it.
      inv(keys.metrics(ev.projectId));
      inv(keys.timeline(ev.projectId));
      break;
    case 'message.changed':
      inv(keys.messages(ev.projectId));
      break;
    case 'template.changed':
      inv(keys.templates(ev.projectId));
      break;
    case 'milestone.changed':
      inv(keys.milestones(ev.projectId));
      break;
    case 'webhook.changed':
      // Config, enqueue, attempt results and auto-disable (the timeline entry comes via activity.added).
      inv(keys.webhooks(ev.projectId));
      if (ev.webhookId) inv(keys.webhookDeliveries(ev.webhookId));
      break;
    case 'agent.changed':
      inv(keys.agents());
      inv(keys.agentsFor(ev.projectId));
      inv(keys.tasks(ev.projectId));
      inv(keys.overview());
      // lastSeenAt extends the latest session (and decides whether a timeline bar is still open).
      inv(keys.metrics(ev.projectId));
      inv(keys.timeline(ev.projectId));
      break;
  }
}
