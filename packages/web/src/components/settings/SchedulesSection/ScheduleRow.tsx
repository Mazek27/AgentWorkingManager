import { Link } from 'react-router';
import type { Schedule } from '@awm/shared';
import { useRunSchedule } from '@/api/queries';
import { taskPath } from '@/lib/nav/hrefs';
import { formatRunTime, upcomingRuns } from '@/lib/projects/schedules';
import { MutationError } from '@/components/common/MutationError';
import { RelativeTime } from '@/components/common/RelativeTime';
import { PauseIcon, WarningIcon } from '@/components/common/BadgeIcons';
import { Badge } from '@/components/ui/Badge';
import { Button } from '@/components/ui/Button';
import { Tip } from '@/components/ui/Tooltip';

/**
 * One schedule of the "Recurring tasks" section: name + `cron · zone` (click = edit), the next 3 runs (or "Paused"),
 * the last run with a link to its task, failing runs (backoff / auto-disabled, with the last error), and "Run now".
 */
export function ScheduleRow({ schedule: s, now, onEdit }: { schedule: Schedule; now: number; onEdit: () => void }) {
  const run = useRunSchedule();
  const runs = upcomingRuns(s);
  return (
    <li className="px-3.5 py-2.5">
      <div className="flex items-start justify-between gap-3">
        <Tip content="Edit schedule">
          <button type="button" className="min-w-0 text-left hover:underline" onClick={onEdit}>
            <span className="font-semibold">{s.name}</span>
            <span className="block truncate font-mono text-xs text-muted">
              {s.cron} · {s.timezone}
            </span>
          </button>
        </Tip>
        <div className="flex shrink-0 items-center gap-2">
          {s.consecutiveFailures > 0 && (
            <Badge tone="red" semantic icon={<WarningIcon />}>
              {s.enabled ? `failing ×${s.consecutiveFailures}` : 'disabled'}
            </Badge>
          )}
          {!s.enabled && s.consecutiveFailures === 0 && (
            <Badge tone="amber" semantic icon={<PauseIcon />}>
              paused
            </Badge>
          )}
          {s.enabled && s.consecutiveFailures === 0 && (
            <Badge tone="green" semantic dot="green">
              enabled
            </Badge>
          )}
          <Button size="xs" onClick={() => run.mutate({ id: s.id, projectId: s.projectId })} disabled={run.isPending}>
            {run.isPending ? 'Running...' : 'Run now'}
          </Button>
        </div>
      </div>
      <div className="mt-1 space-y-0.5 text-xs text-muted">
        <p className="truncate">
          Creates <span className="text-fg-body">"{s.title} YYYY-MM-DD"</span>
          {s.template && <> · template {s.template}</>}
          {s.milestone && <> · milestone {s.milestone}</>}
          {s.labels.length > 0 && <> · labels {s.labels.join(', ')}</>}
        </p>
        {s.consecutiveFailures > 0 && (
          <p className="text-red-text" role="status">
            {s.enabled
              ? `Last ${s.consecutiveFailures === 1 ? 'run' : `${s.consecutiveFailures} runs`} failed, retrying with a backoff`
              : `Disabled after ${s.consecutiveFailures} failed runs in a row`}
            {s.lastError && <>: {s.lastError}</>}
          </p>
        )}
        {runs.length > 0 && (
          <p aria-label={`Next runs of ${s.name}`}>
            Next:{' '}
            {runs.map((r, i) => (
              <span key={r.toISOString()}>
                {i > 0 && ' · '}
                <time dateTime={r.toISOString()} className="font-mono">
                  {formatRunTime(r, s.timezone)}
                </time>
              </span>
            ))}
          </p>
        )}
        {s.lastRunAt && (
          <p>
            Last run <RelativeTime iso={s.lastRunAt} now={now} />
            {s.lastTaskId && (
              <>
                {' · '}
                <Link className="text-accent-text hover:underline" to={taskPath(s.projectId, s.lastTaskId)}>
                  open task
                </Link>
              </>
            )}
          </p>
        )}
      </div>
      <MutationError error={run.error} />
    </li>
  );
}
