import type { Activity } from '@awm/shared';
import { useTaskActivity } from '@/api/queries';
import { Badge } from '@/components/ui/Badge';

export type AutoResumeState = { attempt: number; maxAttempts: number; gaveUp: boolean };

const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0);

/**
 * Orphan auto-resume progress of a task: the server's attempt count, with `maxAttempts` and whether
 * `task.auto_resume_gave_up` was logged read from the activity. Null when the task was never auto-resumed.
 */
export function autoResumeState(activity: readonly Activity[], attempts = 0): AutoResumeState | null {
  let attempt = attempts;
  let maxAttempts = 0;
  let gaveUp = false;
  for (const a of activity) {
    if (a.type === 'task.auto_resumed') {
      attempt = Math.max(attempt, num(a.payload.attempt));
      maxAttempts = Math.max(maxAttempts, num(a.payload.maxAttempts));
    } else if (a.type === 'task.auto_resume_gave_up') {
      gaveUp = true;
      attempt = Math.max(attempt, num(a.payload.attempts));
      maxAttempts = Math.max(maxAttempts, num(a.payload.maxAttempts));
    }
  }
  return attempt === 0 && !gaveUp ? null : { attempt, maxAttempts, gaveUp };
}

/** Chip text: "auto-resumed n/max", or "auto-resume gave up (n/max)". */
export function autoResumeLabel(s: AutoResumeState): string {
  const count = s.maxAttempts > 0 ? `${s.attempt}/${s.maxAttempts}` : String(s.attempt);
  return s.gaveUp ? `auto-resume gave up (${count})` : `auto-resumed ${count}`;
}

export function AutoResumeChip({ state }: { state: AutoResumeState | null }) {
  if (!state) return null;
  return (
    <Badge tone={state.gaveUp ? 'red' : 'amber'} mono ring>
      {autoResumeLabel(state)}
    </Badge>
  );
}

/** Auto-resume chip of an orphaned task (the task page loads the activity feed anyway). */
export function AutoResumeBadge({ taskId, attempts }: { taskId: string; attempts?: number }) {
  const activity = useTaskActivity(taskId);
  return <AutoResumeChip state={autoResumeState(activity.data?.pages.flat() ?? [], attempts)} />;
}
