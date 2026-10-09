import type { ReactNode } from 'react';
import type { Milestone, Priority, Status, TaskDetail, TaskRef } from '@awm/shared';
import { MutationError } from '@/components/common/MutationError';
import { RelativeTime } from '@/components/common/RelativeTime';
import { STATUS_OPTIONS } from '@/components/task/statusOptions';
import { PrioritySelect } from '@/components/tasks/PrioritySelect';
import { Card } from '@/components/ui/Card';
import { Select } from '@/components/ui/Select';
import { STATUS_STYLE } from '@/lib/status';
import { AssigneeValue } from './AssigneeValue';
import { BlockedByValue } from './BlockedByValue';
import { PropertyRow } from './PropertyRow';
import { TaskLink } from './TaskLink';

export interface PropertyCardProps {
  task: TaskDetail;
  now: number;
  /** A property mutation is in flight: controls are disabled. */
  pending?: boolean;
  /** The project's milestones (the row is hidden when there are none and the task has none). */
  milestones: readonly Milestone[];
  /** Tasks that can be added as a prerequisite (not this task, not already a prerequisite). */
  dependencyCandidates: readonly TaskRef[];
  onStatusChange: (status: Status) => void;
  onPriorityChange: (priority: Priority) => void;
  onUnassign: () => void;
  onAddDependency: (id: string) => void;
  onRemoveDependency: (id: string) => void;
  onMilestoneChange: (id: string | null) => void;
  /** Content of the "GitHub issue" row (link + Unlink, or "Create GitHub issue"). */
  github?: ReactNode;
  error?: Error | null;
}

/** Milestone options: None, the project's milestones, and the task's own milestone when it is not among them. */
function milestoneOptions(milestones: readonly Milestone[], current: string | null) {
  const options = [{ value: '', label: 'None' }, ...milestones.map((m) => ({ value: m.id, label: m.name }))];
  if (current && !milestones.some((m) => m.id === current)) options.push({ value: current, label: 'Unknown milestone' });
  return options;
}

/**
 * Task properties in the aside of the task page (spec 3.6): Status select, Priority select, Assignee (+ Unassign), Blocked by
 * (+ Add dependency), Blocks, Milestone, GitHub issue and Updated, as rows divided by hairlines. Pure: every
 * change goes through a callback, so it renders statically in tests.
 */
export function PropertyCard({
  task,
  now,
  pending = false,
  milestones,
  dependencyCandidates,
  onStatusChange,
  onPriorityChange,
  onUnassign,
  onAddDependency,
  onRemoveDependency,
  onMilestoneChange,
  github,
  error,
}: PropertyCardProps) {
  const showMilestone = milestones.length > 0 || !!task.milestoneId;
  const label = (text: string, htmlFor?: string) =>
    htmlFor ? (
      <label htmlFor={htmlFor} className="text-muted">
        {text}
      </label>
    ) : (
      <span className="text-muted">{text}</span>
    );

  return (
    <Card className="px-4 py-1.5" data-testid="property-card">
      <PropertyRow label={label('Status', 'task-status')}>
        <Select
          id="task-status"
          className={`font-semibold ${STATUS_STYLE[task.status].text}`}
          value={task.status}
          options={STATUS_OPTIONS}
          disabled={pending}
          onValueChange={onStatusChange}
        />
      </PropertyRow>

      <PropertyRow label={label('Priority', 'task-priority')}>
        <PrioritySelect id="task-priority" value={task.priority} disabled={pending} onValueChange={onPriorityChange} />
      </PropertyRow>

      <PropertyRow label={label('Assignee')}>
        <AssigneeValue agent={task.assignedAgent} now={now} pending={pending} onUnassign={onUnassign} />
      </PropertyRow>

      <PropertyRow label={label('Blocked by')} align="start">
        <BlockedByValue
          task={task}
          candidates={dependencyCandidates}
          pending={pending}
          onAdd={onAddDependency}
          onRemove={onRemoveDependency}
        />
      </PropertyRow>

      {task.blocks.length > 0 && (
        <PropertyRow label={label('Blocks')} align="start">
          <div className="flex min-w-0 flex-col items-end gap-1">
            {task.blocks.map((t) => (
              <TaskLink key={t.id} projectId={task.projectId} task={t} />
            ))}
          </div>
        </PropertyRow>
      )}

      {showMilestone && (
        <PropertyRow label={label('Milestone', 'task-milestone')}>
          <Select
            id="task-milestone"
            className="max-w-[14rem]"
            value={task.milestoneId ?? ''}
            options={milestoneOptions(milestones, task.milestoneId)}
            disabled={pending}
            onValueChange={(v) => onMilestoneChange(v || null)}
          />
        </PropertyRow>
      )}

      {github !== undefined && <PropertyRow label={label('GitHub issue')}>{github}</PropertyRow>}

      <PropertyRow label={label('Updated')}>
        <RelativeTime iso={task.updatedAt} now={now} />
      </PropertyRow>

      <MutationError error={error} className="py-2" />
    </Card>
  );
}
