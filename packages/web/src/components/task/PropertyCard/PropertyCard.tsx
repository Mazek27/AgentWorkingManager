import {
  type CustomField,
  type Estimate,
  type FieldValue,
  formatMinutes,
  type Label,
  type Milestone,
  type Priority,
  type SprintWithStats,
  type Status,
  type TaskLabelRef,
  type TaskRef,
  type TaskRelationKind,
} from '@awm/shared';
import type { ReactNode } from 'react';
import { useAppTypes } from '@/api/queries';
import type { TaskDetail } from '@/api/queries/taskDetail';
import { AppTypeSelect } from '@/components/appTypes/AppTypeSelect';
import { MutationError } from '@/components/common/MutationError';
import { RelativeTime } from '@/components/common/RelativeTime';
import { StatusBadge } from '@/components/common/StatusBadge';
import { FieldValueEditor } from '@/components/fields/FieldValueEditor';
import { LabelChip } from '@/components/labels/LabelChip';
import { SprintSelect } from '@/components/sprints/SprintSelect';
import { BudgetBar } from '@/components/task/BudgetBar';
import { ModelsValue } from '@/components/task/ModelsValue';
import { RelationsValue } from '@/components/task/RelationsValue';
import { taskStatusOptions } from '@/components/task/statusOptions';
import { DueChip } from '@/components/tasks/DueChip';
import { DueDateInput } from '@/components/tasks/DueDateInput';
import { EstimateChip } from '@/components/tasks/EstimateChip';
import { EstimateSelect } from '@/components/tasks/EstimateSelect';
import { MilestoneChip } from '@/components/tasks/MilestoneChip';
import { PriorityBadge } from '@/components/tasks/PriorityBadge';
import { PrioritySelect } from '@/components/tasks/PrioritySelect';
import { Badge } from '@/components/ui/Badge';
import { Card } from '@/components/ui/Card';
import { MultiSelect } from '@/components/ui/MultiSelect';
import { Select } from '@/components/ui/Select';
import { Switch } from '@/components/ui/Switch';
import { Tip } from '@/components/ui/Tooltip';
import { useTick } from '@/hooks/useTick';
import { fieldValueOf, liveFields } from '@/lib/fields/fields';
import { dueLabel, dueState, localToday, shortDate } from '@/lib/tasks/dueDate';
import { formatUsd } from '@/lib/tasks/effort';
import { labelOptions } from '@/lib/tasks/labels';
import { modelMix } from '@/lib/tasks/modelMix';
import { PRIORITY_STYLE } from '@/lib/tasks/priority';
import { STATUS_STYLE } from '@/lib/tasks/status';
import { AssigneeValue } from './AssigneeValue';
import { BlockedByValue } from './BlockedByValue';
import { BudgetInput } from './BudgetValue';
import { EditableValue } from './EditableValue';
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
  /** The task's new budget override in USD (null clears it; CONTRACT "Budgets"); the Budget row is editable with it. */
  onBudgetChange?: (budgetUsd: number | null) => void;
  /** The task's new due date (`YYYY-MM-DD`; null clears it). */
  onDueDateChange?: (dueDate: string | null) => void;
  /** The project's review gate (CONTRACT "Review gate"): offer `In review` in the status select. */
  reviewRequired?: boolean;
  /** Marks / unmarks the task as something only the human can do (owner inbox); the row shows with it. */
  onOwnerActionChange?: (ownerAction: boolean) => void;
  onUnassign: () => void;
  onAddDependency: (id: string) => void;
  onRemoveDependency: (id: string) => void;
  /** Tasks that can be related to this one (not this task, not already related). */
  relationCandidates?: readonly TaskRef[];
  onAddRelation?: (kind: TaskRelationKind, id: string) => void;
  onRemoveRelation?: (id: string) => void;
  onMilestoneChange: (id: string | null) => void;
  /** The task's own app type id (null clears it, falling back to the inherited one); the App type row shows with it. */
  onAppTypeChange?: (id: string | null) => void;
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
  if (current && !milestones.some((m) => m.id === current))
    options.push({ value: current, label: 'Unknown milestone' });
  return options;
}

/** Name of the task's sprint (null = backlog); a sprint the project no longer lists is "Unknown sprint". */
function sprintName(sprints: readonly SprintWithStats[], id: string | null): string | null {
  if (!id) return null;
  return sprints.find((s) => s.id === id)?.name ?? 'Unknown sprint';
}

/** Muted resting text of an empty property. */
function None({ children = 'none' }: { children?: ReactNode }) {
  return <span className="text-muted">{children}</span>;
}

/**
 * The due date in muted text after the due chip, unless the chip already says it: `3d overdue Oct 1`, `Due today Oct 14`,
 * but `Due Oct 20` alone. A done task has no chip, so the date stands alone. Judged on the same clock as `DueChip`
 * (the viewer's local day, re-checked every minute), so the two always agree.
 */
function DueDateText({ dueDate, status }: { dueDate: string; status: TaskDetail['status'] }) {
  const today = localToday(useTick(60_000));
  const date = shortDate(dueDate, today);
  if (dueState({ dueDate, status }, today) && dueLabel(dueDate, today).endsWith(date)) return null;
  return <span className="ml-1 text-[12px] text-muted">{date}</span>;
}

/** Label options: the project's labels (by name) and the task's own labels when they are not among them. */
function taskLabelOptions(labels: readonly Label[], current: readonly TaskLabelRef[]) {
  const extra = current.filter((l) => !labels.some((p) => p.id === l.id));
  return labelOptions([...labels, ...extra]);
}

/**
 * Task properties in the aside of the task page (spec 3.6, design V04): Status, Priority, Estimate (+ Actual time), Due,
 * Assignee (+ Unassign), Blocked by (+ Add dependency), Parent, Blocks, Related, Milestone, Sprint, Labels, custom
 * fields, Models, GitHub issue and Updated, as rows divided by hairlines. Status .. Labels rest as their chips (status
 * badge, `P1` + High, `est L · 3h40`, due chip (+ date when the chip does not say it), milestone / sprint / label chips) and open their editor on
 * click (`EditableValue`). Pure: every change goes through a callback, so it renders statically in tests.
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
  onBudgetChange,
  onOwnerActionChange,
  reviewRequired = false,
  onUnassign,
  onAddDependency,
  onRemoveDependency,
  relationCandidates = [],
  onAddRelation,
  onRemoveRelation,
  onMilestoneChange,
  onAppTypeChange,
  onLabelsChange,
  fields = [],
  onFieldChange,
  github,
  error,
}: PropertyCardProps) {
  const showModels = modelMix(task.subtasks).length > 0;
  const milestone = task.milestoneId
    ? (milestones.find((m) => m.id === task.milestoneId)?.name ?? 'Unknown milestone')
    : null;
  const sprint = sprintName(sprints, task.sprintId);
  const appTypes = useAppTypes(task.projectId).data ?? [];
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
        <EditableValue
          id="task-status"
          name="status"
          disabled={pending}
          editor={(_done, popup) => (
            <Select
              {...popup}
              id="task-status"
              className={`font-semibold ${STATUS_STYLE[task.status].text}`}
              value={task.status}
              options={taskStatusOptions(reviewRequired || task.status === 'in_review')}
              disabled={pending}
              onValueChange={onStatusChange}
            />
          )}
        >
          <StatusBadge status={task.status} />
        </EditableValue>
      </PropertyRow>

      <PropertyRow label={label('Priority', 'task-priority')}>
        <EditableValue
          id="task-priority"
          name="priority"
          disabled={pending}
          editor={(_done, popup) => (
            <PrioritySelect
              {...popup}
              id="task-priority"
              value={task.priority}
              disabled={pending}
              onValueChange={onPriorityChange}
            />
          )}
        >
          <PriorityBadge priority={task.priority} showNormal />
          <span className="ml-1 text-[12px] text-fg-body">{PRIORITY_STYLE[task.priority].label}</span>
        </EditableValue>
      </PropertyRow>

      <PropertyRow label={label('Estimate', 'task-estimate')}>
        <EditableValue
          id="task-estimate"
          name="estimate"
          disabled={pending || !onEstimateChange}
          editor={(_done, popup) => (
            <EstimateSelect
              {...popup}
              id="task-estimate"
              value={task.estimate ?? null}
              disabled={pending}
              onValueChange={(e) => onEstimateChange?.(e)}
            />
          )}
        >
          {task.estimate != null ? (
            <EstimateChip estimate={task.estimate} actualMinutes={task.actualMinutes ?? null} />
          ) : (
            <None />
          )}
        </EditableValue>
      </PropertyRow>

      {/* `!= null`: a server from before 0033_estimates (blue/green overlap) omits the field. */}
      {task.actualMinutes != null && (
        <PropertyRow label={label('Actual time')}>
          <span className="flex items-center gap-1.5" data-testid="task-actual">
            <span className="font-mono text-[12px]">{formatMinutes(task.actualMinutes)}</span>
            <span className="text-[12px] text-muted">
              {task.actualSource === 'effort' ? 'measured effort' : 'in progress'}
            </span>
          </span>
        </PropertyRow>
      )}

      {task.effort?.costUsd != null && (
        <PropertyRow label={label('Cost')}>
          <Tip content="Estimate from the captured tokens and the price table (cache writes are priced as input)">
            <span className="font-mono text-[12px]" data-testid="task-cost">
              {formatUsd(task.effort.costUsd)}
            </span>
          </Tip>
        </PropertyRow>
      )}

      {(onBudgetChange || task.budget) && (
        <PropertyRow label={label('Budget', 'task-budget')} align="start">
          <div className="flex min-w-0 flex-col items-end gap-1">
            <EditableValue
              id="task-budget"
              name="budget"
              disabled={pending || !onBudgetChange}
              editor={(done) => (
                <BudgetInput
                  id="task-budget"
                  value={task.budgetUsd ?? null}
                  disabled={pending}
                  onCommit={(v) => {
                    onBudgetChange?.(v);
                    done();
                  }}
                />
              )}
            >
              {task.budgetUsd != null ? (
                <span className="font-mono text-[12px]">{formatUsd(task.budgetUsd)}</span>
              ) : task.budget ? (
                <None>project default</None>
              ) : (
                <None />
              )}
            </EditableValue>
            {task.budget && <BudgetBar budget={task.budget} className="w-40" />}
          </div>
        </PropertyRow>
      )}

      <PropertyRow label={label('Due', 'task-due')}>
        <EditableValue
          id="task-due"
          name="due date"
          disabled={pending || !onDueDateChange}
          editor={(done) => (
            <DueDateInput
              id="task-due"
              size="xs"
              value={task.dueDate ?? null}
              disabled={pending}
              onValueChange={(d) => {
                onDueDateChange?.(d);
                // Clear removes the focused button: nothing would blur, so end editing here.
                if (d === null) done();
              }}
            />
          )}
        >
          {task.dueDate ? (
            <>
              <DueChip task={task} />
              <DueDateText dueDate={task.dueDate} status={task.status} />
            </>
          ) : (
            <None />
          )}
        </EditableValue>
      </PropertyRow>

      <PropertyRow label={label('Assignee')}>
        <AssigneeValue agent={task.assignedAgent} now={now} pending={pending} onUnassign={onUnassign} />
      </PropertyRow>

      {onOwnerActionChange && (
        <PropertyRow label={label('Owner action', 'task-owner-action')}>
          <Switch
            id="task-owner-action"
            checked={task.ownerAction ?? false}
            disabled={pending}
            onCheckedChange={onOwnerActionChange}
          />
        </PropertyRow>
      )}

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
          <EditableValue
            id="task-milestone"
            name="milestone"
            disabled={pending}
            editor={(_done, popup) => (
              <Select
                {...popup}
                id="task-milestone"
                className="max-w-[14rem]"
                value={task.milestoneId ?? ''}
                options={milestoneOptions(milestones, task.milestoneId)}
                disabled={pending}
                onValueChange={(v) => onMilestoneChange(v || null)}
              />
            )}
          >
            {milestone ? <MilestoneChip name={milestone} /> : <None />}
          </EditableValue>
        </PropertyRow>
      )}

      {onAppTypeChange && (appTypes.length > 0 || task.appType) && (
        <PropertyRow label={label('App type', 'task-app-type')}>
          <EditableValue
            id="task-app-type"
            name="app type"
            disabled={pending}
            editor={(_done, popup) => (
              <AppTypeSelect
                {...popup}
                id="task-app-type"
                projectId={task.projectId}
                className="max-w-[14rem]"
                value={task.appTypeId ?? ''}
                noneLabel={task.appType?.inheritedFrom ? `Inherit (from ${task.appType.inheritedFrom})` : 'None'}
                disabled={pending}
                onValueChange={(v) => onAppTypeChange(v || null)}
              />
            )}
          >
            {task.appType ? (
              <>
                <LabelChip label={task.appType} />
                {task.appType.inheritedFrom && (
                  <span className="ml-1.5 text-muted">from {task.appType.inheritedFrom}</span>
                )}
              </>
            ) : (
              <None />
            )}
          </EditableValue>
        </PropertyRow>
      )}

      {showSprint && (
        <PropertyRow label={label('Sprint', 'task-sprint')}>
          <EditableValue
            id="task-sprint"
            name="sprint"
            disabled={pending}
            editor={(_done, popup) => (
              <SprintSelect
                {...popup}
                id="task-sprint"
                mode="assign"
                className="max-w-[14rem]"
                sprints={sprints}
                value={task.sprintId ?? ''}
                disabled={pending}
                onValueChange={(v) => onSprintChange?.(v || null)}
              />
            )}
          >
            {sprint ? (
              <Badge tone="neutral" className="max-w-[10rem] truncate">
                {sprint}
              </Badge>
            ) : (
              <None>Backlog</None>
            )}
          </EditableValue>
        </PropertyRow>
      )}

      {showLabels && (
        <PropertyRow label={label('Labels', 'task-labels')} align="start">
          <EditableValue
            id="task-labels"
            name="labels"
            disabled={pending}
            editor={(_done, popup) => (
              <MultiSelect
                {...popup}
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
            )}
          >
            {task.labels.length > 0 ? task.labels.map((l) => <LabelChip key={l.id} label={l} />) : <None />}
          </EditableValue>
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
            value={fieldValueOf(task.fields, f)}
            disabled={pending || !onFieldChange}
            onChange={(v) => onFieldChange?.(f.id, v)}
          />
        </PropertyRow>
      ))}

      {showModels && (
        <PropertyRow label={label('Models')} align="start">
          <ModelsValue subtasks={task.subtasks} />
        </PropertyRow>
      )}

      {github !== undefined && <PropertyRow label={label('GitHub issue')}>{github}</PropertyRow>}

      <PropertyRow label={label('Updated')}>
        <RelativeTime iso={task.updatedAt} now={now} className="text-[12px] text-muted" />
      </PropertyRow>

      <MutationError error={error} className="py-2" />
    </Card>
  );
}
