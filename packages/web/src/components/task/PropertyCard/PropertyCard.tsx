import type { ReactNode } from 'react';
import { formatMinutes, SUBTASK_MODELS, type CustomField, type Estimate, type FieldValue, type Label, type Milestone, type Priority, type SprintWithStats, type Status, type TaskDetail, type TaskLabelRef, type TaskRelationKind, type TaskRef } from '@awm/shared';
import { ModelChip } from '@/components/common/ModelChip';
import { MutationError } from '@/components/common/MutationError';
import { FieldValueEditor } from '@/components/fields/FieldValueEditor';
import { RelativeTime } from '@/components/common/RelativeTime';
import { LabelChip } from '@/components/labels/LabelChip';
import { taskStatusOptions } from '@/components/task/statusOptions';
import { SprintSelect } from '@/components/sprints/SprintSelect';
import { DueChip } from '@/components/tasks/DueChip';
import { DueDateInput } from '@/components/tasks/DueDateInput';
import { EstimateChip } from '@/components/tasks/EstimateChip';
import { EstimateSelect } from '@/components/tasks/EstimateSelect';
import { PrioritySelect } from '@/components/tasks/PrioritySelect';
import { Card } from '@/components/ui/Card';
import { MultiSelect } from '@/components/ui/MultiSelect';
import { Select } from '@/components/ui/Select';
import { liveFields, valueOf } from '@/lib/fields/fields';
import { localToday, shortDate } from '@/lib/tasks/dueDate';
import { labelOptions } from '@/lib/tasks/labels';
import { STATUS_STYLE } from '@/lib/tasks/status';
import { AssigneeValue } from './AssigneeValue';
import { BlockedByValue } from './BlockedByValue';
import { RelationsValue } from '@/components/task/RelationsValue';
import { ParentValue } from './ParentValue';
import { PropertyRow } from './PropertyRow';
import { TaskLink } from './TaskLink';

export interface PropertyCardProps {
  task: TaskDetail;
  now: number;
  /** A property mutation is in flight: controls are disabled. */
  pending?: boolean;
  /** The project's milestones (the row is hidden when there are none and the task has none). */
  milestones: readonly Milestone[];
  /** The project's sprints (the Sprint row shows with `onSprintChange`, when there are any or the task has one). */
  sprints?: readonly SprintWithStats[];
  /** The task's new sprint (null = backlog). Completed sprints cannot be chosen. */
  onSprintChange?: (id: string | null) => void;
  /** The project's labels (the row is hidden when there are none and the task has none). */
  labels: readonly Label[];
  /** The task's new label set (ids; replaces the current one). */
  onLabelsChange: (ids: string[]) => void;
  /** Tasks that can be added as a prerequisite (not this task, not already a prerequisite). */
  dependencyCandidates: readonly TaskRef[];
  /** Tasks that can become this task's parent (see `parentCandidates`); the Parent row shows when `onParentChange` is set. */
  parentCandidates?: readonly TaskRef[];
  /** The task's new parent (null clears it). */
  onParentChange?: (parentId: string | null) => void;
  onStatusChange: (status: Status) => void;
  onPriorityChange: (priority: Priority) => void;
  /** The task's new estimate (null clears it). */
  onEstimateChange?: (estimate: Estimate | null) => void;
  /** The task's new due date (`YYYY-MM-DD`; null clears it). */
  onDueDateChange?: (dueDate: string | null) => void;
  /** The project's review gate (CONTRACT "Review gate"): offer `In review` in the status select. */
  reviewRequired?: boolean;
  onUnassign: () => void;
  onAddDependency: (id: string) => void;
  onRemoveDependency: (id: string) => void;
  /** Tasks that can be related to this one (not this task, not already related). */
  relationCandidates?: readonly TaskRef[];
  onAddRelation?: (kind: TaskRelationKind, id: string) => void;
  onRemoveRelation?: (id: string) => void;
  onMilestoneChange: (id: string | null) => void;
  /** The project's custom field definitions (live ones get a row each, after Labels). */
  fields?: readonly CustomField[];
  /** A custom field's new value (option ids for choice types; null clears it). */
  onFieldChange?: (fieldId: string, value: FieldValue | null) => void;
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

/** Label options: the project's labels (by name) and the task's own labels when they are not among them. */
function taskLabelOptions(labels: readonly Label[], current: readonly TaskLabelRef[]) {
  const extra = current.filter((l) => !labels.some((p) => p.id === l.id));
  return labelOptions([...labels, ...extra]);
}

/**
 * Task properties in the aside of the task page (spec 3.6): Status select, Priority select, Estimate select (+ Actual time), Due date
 * (date input + Clear, with the due chip while open and dated), Assignee (+ Unassign), Blocked by
 * (+ Add dependency), Blocks, Related (relates to / duplicate chips + add), Milestone, Sprint, Labels (chips + multi-select), GitHub issue and Updated, as rows divided by hairlines. Pure: every
 * change goes through a callback, so it renders statically in tests.
 */
export function PropertyCard({
  task,
  now,
  pending = false,
  milestones,
  sprints = [],
  onSprintChange,
  labels,
  dependencyCandidates,
  parentCandidates = [],
  onParentChange,
  onStatusChange,
  onPriorityChange,
  onEstimateChange,
  onDueDateChange,
  reviewRequired = false,
  onUnassign,
  onAddDependency,
  onRemoveDependency,
  relationCandidates = [],
  onAddRelation,
  onRemoveRelation,
  onMilestoneChange,
  onLabelsChange,
  fields = [],
  onFieldChange,
  github,
  error,
}: PropertyCardProps) {
  // One chip per model with subtasks (`opus ×2`); subtasks without a model are not listed.
  const modelCounts = SUBTASK_MODELS.map((m) => [m, task.subtasks.filter((st) => st.model === m).length] as const).filter(([, n]) => n > 0);
  const dueDate = task.status !== 'done' ? task.dueDate : null;
  const showMilestone = milestones.length > 0 || !!task.milestoneId;
  const showSprint = !!onSprintChange && (sprints.length > 0 || !!task.sprintId);
  const showLabels = labels.length > 0 || task.labels.length > 0;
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
          options={taskStatusOptions(reviewRequired || task.status === 'in_review')}
          disabled={pending}
          onValueChange={onStatusChange}
        />
      </PropertyRow>

      <PropertyRow label={label('Priority', 'task-priority')}>
        <PrioritySelect id="task-priority" value={task.priority} disabled={pending} onValueChange={onPriorityChange} />
      </PropertyRow>

      <PropertyRow label={label('Estimate', 'task-estimate')}>
        <EstimateSelect id="task-estimate" value={task.estimate ?? null} disabled={pending || !onEstimateChange} onValueChange={(e) => onEstimateChange?.(e)} />
      </PropertyRow>

      {/* `!= null`: a server from before 0033_estimates (blue/green overlap) omits the field. */}
      {task.actualMinutes != null && (
        <PropertyRow label={label('Actual time')}>
          <span className="flex items-center gap-1.5" data-testid="task-actual">
            {task.estimate != null ? (
              <EstimateChip estimate={task.estimate} actualMinutes={task.actualMinutes} />
            ) : (
              <span className="font-mono text-[12px]">{formatMinutes(task.actualMinutes)}</span>
            )}
            <span className="text-[12px] text-muted">{task.actualSource === 'effort' ? 'measured effort' : 'in progress'}</span>
          </span>
        </PropertyRow>
      )}

      {modelCounts.length > 0 && (
        <PropertyRow label={label('Models')} align="start">
          <span className="flex flex-wrap justify-end gap-1" data-testid="task-models">
            {modelCounts.map(([m, n]) => (
              <ModelChip key={m} model={m} count={n} />
            ))}
          </span>
        </PropertyRow>
      )}

      <PropertyRow label={label('Due date', 'task-due')} align="start">
        <div className="flex min-w-0 flex-col items-end gap-1">
          <DueDateInput
            id="task-due"
            size="xs"
            value={task.dueDate ?? null}
            disabled={pending || !onDueDateChange}
            onValueChange={(d) => onDueDateChange?.(d)}
          />
          <span className="flex items-center gap-1.5">
            <DueChip task={task} />
            {dueDate && <span className="text-xs text-muted">{shortDate(dueDate, localToday(now))}</span>}
          </span>
        </div>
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

      {onParentChange && (
        <PropertyRow label={label('Parent')} align="start">
          <ParentValue task={task} candidates={parentCandidates} pending={pending} onChange={onParentChange} />
        </PropertyRow>
      )}

      {task.blocks.length > 0 && (
        <PropertyRow label={label('Blocks')} align="start">
          <div className="flex min-w-0 flex-col items-end gap-1">
            {task.blocks.map((t) => (
              <TaskLink key={t.id} projectId={task.projectId} task={t} />
            ))}
          </div>
        </PropertyRow>
      )}

      <PropertyRow label={label('Related')} align="start">
        <RelationsValue
          task={task}
          candidates={relationCandidates}
          pending={pending}
          onAdd={(kind, id) => onAddRelation?.(kind, id)}
          onRemove={(id) => onRemoveRelation?.(id)}
        />
      </PropertyRow>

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

      {showSprint && (
        <PropertyRow label={label('Sprint', 'task-sprint')}>
          <SprintSelect
            id="task-sprint"
            mode="assign"
            className="max-w-[14rem]"
            sprints={sprints}
            value={task.sprintId ?? ''}
            disabled={pending}
            onValueChange={(v) => onSprintChange?.(v || null)}
          />
        </PropertyRow>
      )}

      {showLabels && (
        <PropertyRow label={label('Labels', 'task-labels')} align="start">
          <div className="flex min-w-0 flex-col items-end gap-1.5">
            {task.labels.length > 0 && (
              <div className="flex flex-wrap justify-end gap-1">
                {task.labels.map((l) => (
                  <LabelChip key={l.id} label={l} />
                ))}
              </div>
            )}
            <MultiSelect
              id="task-labels"
              aria-label="Labels"
              size="sm"
              className="w-auto max-w-[14rem]"
              options={taskLabelOptions(labels, task.labels).map((o) => ({ ...o, disabled: pending }))}
              value={task.labels.map((l) => l.id)}
              onValueChange={onLabelsChange}
              placeholder="Add labels"
              summary={() => 'Edit labels'}
              disabled={pending}
            />
          </div>
        </PropertyRow>
      )}

      {liveFields(fields).map((f) => (
        <PropertyRow
          key={f.id}
          align="start"
          label={
            <label htmlFor={`task-field-${f.id}`} className="text-muted">
              {f.name}
              {f.required && (
                <span aria-label="required" className="ml-0.5 text-red-text">
                  *
                </span>
              )}
            </label>
          }
        >
          <FieldValueEditor
            id={`task-field-${f.id}`}
            field={f}
            value={valueOf(task.fields, f)}
            disabled={pending || !onFieldChange}
            onChange={(v) => onFieldChange?.(f.id, v)}
          />
        </PropertyRow>
      ))}

      {github !== undefined && <PropertyRow label={label('GitHub issue')}>{github}</PropertyRow>}

      <PropertyRow label={label('Updated')}>
        <RelativeTime iso={task.updatedAt} now={now} />
      </PropertyRow>

      <MutationError error={error} className="py-2" />
    </Card>
  );
}
