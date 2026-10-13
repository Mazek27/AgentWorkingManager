import { Link } from 'react-router';
import { useDraggable } from '@dnd-kit/core';
import type { TaskWithCounts } from '@awm/shared';
import { DragHandle, DragHandleProvider, type HandleProps } from '@/components/common/DragHandle';
import { StatusBadge } from '@/components/common/StatusBadge';
import { WarningIcon } from '@/components/common/BadgeIcons';
import { LabelChips } from '@/components/labels/LabelChips';
import { Badge } from '@/components/ui/Badge';
import { Button } from '@/components/ui/Button';
import { Checkbox } from '@/components/ui/Checkbox';
import { Tip } from '@/components/ui/Tooltip';
import { EstimateChip } from '@/components/tasks/EstimateChip';
import { PriorityBadge } from '@/components/tasks/PriorityBadge';
import { taskHref } from '@/lib/nav/hrefs';
import type { PlanningPanelId } from '@/lib/sprints/planning';
import { cn } from '@/lib/utils';

export interface PlanningRowProps {
  task: TaskWithCounts;
  /** The panel the row sits in: the backlog row adds to the sprint, the sprint row sends back to the backlog. */
  panel: PlanningPanelId;
  selected: boolean;
  onToggle: () => void;
  onMove: () => void;
  /** No target sprint (nothing to add to): the `+` button is disabled. */
  disabled?: boolean;
}

/**
 * A planning row: checkbox, drag handle, title (link to the task), then the chips in family order (`unestimated` alert, priority, status, estimate, labels) and the `+` / `-` button.
 * The whole row is draggable through its handle (dnd-kit `useDraggable`); the checkbox and buttons never start a drag.
 */
export function PlanningRow({ task, panel, selected, onToggle, onMove, disabled }: PlanningRowProps) {
  const { attributes, listeners, setNodeRef, setActivatorNodeRef, isDragging } = useDraggable({ id: task.id, data: { from: panel } });
  const handle = { attributes, listeners, setActivatorNodeRef } as HandleProps;
  const adding = panel === 'backlog';
  const label = adding ? 'Add to sprint' : 'Move to backlog';
  return (
    <li
      ref={setNodeRef}
      className={cn('flex items-center gap-2 px-3 py-2 transition-colors hover:bg-bg', selected && 'bg-accent-row', isDragging && 'opacity-40')}
    >
      <Checkbox checked={selected} onCheckedChange={onToggle} aria-label={`Select ${task.title}`} />
      <DragHandleProvider value={handle}>
        <DragHandle tip="Drag to the other panel" />
      </DragHandleProvider>
      <Link to={taskHref(task)} className="flex min-w-0 flex-1 flex-wrap items-center gap-x-2 gap-y-1">
        <span className="min-w-0 truncate text-sm font-medium text-fg">{task.title}</span>
        {/* TaskChips order: Alert, Priority, (State), Data, Meta */}
        {task.estimate == null && (
          <Badge tone="amber" semantic icon={<WarningIcon />} tip="No estimate: it does not count towards the planned hours">
            unestimated
          </Badge>
        )}
        <PriorityBadge priority={task.priority} />
        <StatusBadge status={task.status} />
        <EstimateChip estimate={task.estimate} actualMinutes={task.actualMinutes} />
        <LabelChips labels={task.labels ?? []} />
      </Link>
      <Tip content={label}>
        <Button variant="icon" aria-label={`${label}: ${task.title}`} disabled={disabled} onClick={onMove}>
          {adding ? '+' : '−'}
        </Button>
      </Tip>
    </li>
  );
}
