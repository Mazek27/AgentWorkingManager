import type { Activity } from '@awm/shared';

/**
 * Colour of the dot in front of an activity entry (spec 1.5): purple = a question to the human, green = something
 * finished, amber = something blocked, accent (blue) = claim / in progress / subtask work, neutral = everything else.
 * The names match `DotTone` of `components/ui/Dot`, so the result can be passed to `<Dot tone={...} />` directly.
 */
export type ActivityTone = 'purple' | 'green' | 'amber' | 'accent' | 'neutral';

function statusTone(to: unknown): ActivityTone {
  switch (to) {
    case 'done':
      return 'green';
    case 'blocked':
      return 'amber';
    case 'in_progress':
      return 'accent';
    default:
      return 'neutral';
  }
}

export function activityTone(a: Pick<Activity, 'type' | 'payload'>): ActivityTone {
  switch (a.type) {
    case 'question.asked':
    case 'question.answered':
      return 'purple';
    case 'task.status_changed':
    case 'subtask.status_changed':
      return statusTone(a.payload.to);
    case 'task.claimed':
    case 'subtask.created':
    case 'subtask.updated':
    case 'subtask.restored':
      return 'accent';
    case 'task.handoff':
      return 'green';
    case 'task.orphaned':
    case 'agent.stale':
      return 'amber';
    default:
      return 'neutral';
  }
}
