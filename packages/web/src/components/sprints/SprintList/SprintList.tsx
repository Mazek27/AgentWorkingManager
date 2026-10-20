import type { SprintWithStats } from '@awm/shared';
import { Link } from 'react-router';
import { useDeleteSprint, useStartSprint } from '@/api/queries';
import { ConfirmDialog } from '@/components/common/ConfirmDialog';
import { MutationError } from '@/components/common/MutationError';
import { Button, buttonVariants } from '@/components/ui/Button';
import { Tip } from '@/components/ui/Tooltip';
import { useConfirm } from '@/hooks/useConfirm';
import { countLabel } from '@/lib/format';
import { sprintTasksHref } from '@/lib/nav/hrefs';
import { formatHours, formatSprintRange } from '@/lib/sprints/sprints';
import { cn } from '@/lib/utils';

export interface SprintListProps {
  projectId: string;
  /** Planned sprints (rows with Start / Edit / Delete) or completed ones (read-only rows). */
  kind: 'planned' | 'completed';
  sprints: readonly SprintWithStats[];
  /** A sprint is active: Start is disabled. */
  hasActive: boolean;
  onEdit: (sprint: SprintWithStats) => void;
  /** Tighter rows for the "Other sprints" card: 13px name, no goal line, no border. */
  compact?: boolean;
}

function PlannedRow({
  projectId,
  sprint,
  hasActive,
  onEdit,
  compact,
}: {
  projectId: string;
  sprint: SprintWithStats;
  hasActive: boolean;
  onEdit: () => void;
  compact: boolean;
}) {
  const start = useStartSprint();
  const remove = useDeleteSprint();
  const confirm = useConfirm();
  const { stats } = sprint;
  return (
    <li className={cn('flex flex-wrap items-center justify-between gap-x-4 gap-y-2 px-3', compact ? 'py-2' : 'py-2.5')}>
      <div className="min-w-0 flex-1 basis-56">
        <p className={cn('truncate font-medium', compact ? 'text-[13px]' : 'text-sm')}>{sprint.name}</p>
        <p className="text-xs text-muted">
          {formatSprintRange(sprint.startDate, sprint.endDate)} · {countLabel(stats.total, 'task')}
          {stats.estimatedMinutes > 0 ? ` · ${formatHours(stats.estimatedMinutes)} estimated` : ''}
        </p>
        {sprint.goal && !compact && <p className="mt-0.5 text-xs text-fg-body">{sprint.goal}</p>}
        <MutationError error={start.error} size="xs" />
      </div>
      <div className="flex flex-wrap gap-2">
        <Tip
          content={
            hasActive ? 'Complete the active sprint first (one active sprint per project).' : 'Start this sprint'
          }
          wrap={hasActive}
        >
          <Button
            size="sm"
            disabled={hasActive || start.isPending}
            onClick={() => start.mutate({ id: sprint.id, projectId })}
          >
            {start.isPending ? 'Starting...' : 'Start'}
          </Button>
        </Tip>
        <Button size="sm" onClick={onEdit}>
          Edit
        </Button>
        <Button size="sm" variant="danger" onClick={() => confirm.ask()}>
          Delete
        </Button>
      </div>
      <ConfirmDialog
        {...confirm.dialogProps}
        title="Delete sprint"
        confirmLabel="Delete"
        pendingLabel="Deleting..."
        mutation={remove}
        onConfirm={() => remove.mutate({ id: sprint.id, projectId }, { onSuccess: confirm.close })}
      >
        {stats.total > 0
          ? `Delete sprint "${sprint.name}"? Its ${countLabel(stats.total, 'task')} go back to the backlog.`
          : `Delete sprint "${sprint.name}"?`}
      </ConfirmDialog>
    </li>
  );
}

function CompletedRow({
  projectId,
  sprint,
  compact,
}: {
  projectId: string;
  sprint: SprintWithStats;
  compact: boolean;
}) {
  const s = sprint.completedStats ?? { ...sprint.stats, carriedOver: 0 };
  return (
    <li className={cn('flex flex-wrap items-center justify-between gap-x-4 gap-y-2 px-3', compact ? 'py-2' : 'py-2.5')}>
      <div className="min-w-0 flex-1 basis-56">
        <p className={cn('truncate font-medium', compact ? 'text-[13px]' : 'text-sm')}>{sprint.name}</p>
        <p className="text-xs text-muted">
          {formatSprintRange(sprint.startDate, sprint.endDate)} · {s.done} of {s.total} done ·{' '}
          {formatHours(s.doneMinutes)} / {formatHours(s.estimatedMinutes)}
          {s.carriedOver > 0 ? ` · ${s.carriedOver} carried over` : ''}
        </p>
      </div>
      <Link to={sprintTasksHref(projectId, sprint.id)} className={buttonVariants({ variant: 'link' })}>
        Show tasks
      </Link>
    </li>
  );
}

/** Planned sprints (Start, Edit, Delete) or completed ones (read-only, frozen stats, "Show tasks"). */
export function SprintList({ projectId, kind, sprints, hasActive, onEdit, compact = false }: SprintListProps) {
  return (
    <ul
      className={cn(
        'divide-y divide-divider overflow-hidden rounded-board border border-divider',
        compact && 'border-0 rounded-none',
      )}
    >
      {sprints.map((s) =>
        kind === 'planned' ? (
          <PlannedRow
            key={s.id}
            projectId={projectId}
            sprint={s}
            hasActive={hasActive}
            onEdit={() => onEdit(s)}
            compact={compact}
          />
        ) : (
          <CompletedRow key={s.id} projectId={projectId} sprint={s} compact={compact} />
        ),
      )}
    </ul>
  );
}
