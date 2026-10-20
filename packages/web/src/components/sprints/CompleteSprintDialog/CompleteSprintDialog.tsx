import type { SprintCarryOver, SprintWithStats } from '@awm/shared';
import { type ReactNode, useState } from 'react';
import { useCompleteSprint } from '@/api/queries';
import { MutationError } from '@/components/common/MutationError';
import { Button } from '@/components/ui/Button';
import { Dialog, DialogContent } from '@/components/ui/Dialog';
import { Select } from '@/components/ui/Select';
import { countLabel } from '@/lib/format';
import { formatHours } from '@/lib/sprints/sprints';

export interface CompleteSprintDialogProps {
  /** The sprint being completed; null = closed. */
  sprint: SprintWithStats | null;
  /** Planned sprints of the project (targets of "Move them to"). */
  planned: readonly SprintWithStats[];
  onClose: () => void;
}

function Body({
  sprint,
  planned,
  onClose,
}: {
  sprint: SprintWithStats;
  planned: readonly SprintWithStats[];
  onClose: () => void;
}) {
  const complete = useCompleteSprint();
  const [choice, setChoice] = useState<SprintCarryOver>('backlog');
  const [toSprintId, setToSprintId] = useState(planned[0]?.id ?? '');
  const { stats } = sprint;
  const open = stats.open;
  const noun = countLabel(open, 'open task');

  const submit = () =>
    complete.mutate(
      {
        id: sprint.id,
        projectId: sprint.projectId,
        input: choice === 'move' ? { openTasks: 'move', toSprintId } : { openTasks: choice },
      },
      { onSuccess: onClose },
    );

  const radio = (value: SprintCarryOver, label: string, extra?: ReactNode, disabled = false) => (
    <label className={`flex flex-wrap items-center gap-2 text-sm ${disabled ? 'opacity-50' : ''}`}>
      <input
        type="radio"
        name="carry-over"
        checked={choice === value}
        disabled={disabled}
        onChange={() => setChoice(value)}
      />
      <span>{label}</span>
      {extra}
    </label>
  );

  return (
    <form
      className="space-y-3"
      onSubmit={(e) => {
        e.preventDefault();
        if (!complete.isPending && (choice !== 'move' || toSprintId)) submit();
      }}
    >
      <p className="text-sm text-fg-body">
        {stats.done} of {countLabel(stats.total, 'task')} done · {formatHours(stats.doneMinutes)} of{' '}
        {formatHours(stats.estimatedMinutes)} estimated.
      </p>
      {open > 0 ? (
        <fieldset className="space-y-2">
          <legend className="mb-1 text-xs text-muted">What happens to the {noun}?</legend>
          {radio('backlog', `Move ${noun} to the backlog`)}
          {radio('keep', 'Keep them in this sprint (it becomes read-only; move them out later)')}
          {radio(
            'move',
            'Move them to',
            <Select
              aria-label="Target sprint"
              size="sm"
              value={toSprintId}
              onValueChange={(v) => {
                setToSprintId(v);
                setChoice('move');
              }}
              disabled={planned.length === 0}
              placeholder="No planned sprint"
              options={planned.map((p) => ({ value: p.id, label: p.name }))}
            />,
            planned.length === 0,
          )}
        </fieldset>
      ) : (
        <p className="text-sm text-muted">All tasks are done. Nothing to carry over.</p>
      )}
      <MutationError error={complete.error} />
      <div className="flex justify-end gap-2">
        <Button onClick={onClose}>Cancel</Button>
        <Button
          type="submit"
          variant="primary"
          disabled={complete.isPending || (choice === 'move' && open > 0 && !toSprintId)}
        >
          {complete.isPending ? 'Completing...' : 'Complete sprint'}
        </Button>
      </div>
    </form>
  );
}

/** Completes the active sprint: summary done vs planned and the carry-over choice for its open tasks. */
export function CompleteSprintDialog({ sprint, planned, onClose }: CompleteSprintDialogProps) {
  return (
    <Dialog open={sprint !== null} onOpenChange={(o) => !o && onClose()}>
      {sprint && (
        <DialogContent title={`Complete ${sprint.name}`}>
          <Body key={sprint.id} sprint={sprint} planned={planned} onClose={onClose} />
        </DialogContent>
      )}
    </Dialog>
  );
}
