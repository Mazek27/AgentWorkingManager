import {
  type Agent,
  type BulkTaskPatch,
  type CustomField,
  type FieldValue,
  type Label,
  type Milestone,
  type Priority,
  type SprintWithStats,
  STATUSES,
  type Status,
} from '@awm/shared';
import { useState } from 'react';
import { useBulkDeleteTasks, useBulkUpdateTasks } from '@/api/queries';
import { ConfirmDialog } from '@/components/common/ConfirmDialog';
import { MutationError } from '@/components/common/MutationError';
import { FieldValueEditor } from '@/components/fields/FieldValueEditor';
import { Button } from '@/components/ui/Button';
import { Input } from '@/components/ui/Input';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/Popover';
import { Select } from '@/components/ui/Select';
import { Tip } from '@/components/ui/Tooltip';
import { useConfirm } from '@/hooks/useConfirm';
import { useDisclosure } from '@/hooks/useDisclosure';
import { isEmptyValue } from '@/lib/fields/fields';
import { sprintOptions } from '@/lib/sprints/sprints';
import { priorityOptions } from '@/lib/tasks/priority';
import type { EpicOption } from '@/lib/tasks/projectTasks';
import { statusLabel } from '@/lib/tasks/status';
import { cn } from '@/lib/utils';

export interface BulkActionBarProps {
  projectId: string;
  /** The selected visible tasks, in list order. */
  tasks: ReadonlyArray<{ id: string; status: Status; archivedAt: string | null }>;
  agents: ReadonlyArray<Pick<Agent, 'id' | 'name'>>;
  milestones: ReadonlyArray<Pick<Milestone, 'id' | 'name'>>;
  labels: ReadonlyArray<Pick<Label, 'id' | 'name'>>;
  /** The project's sprints: the "Sprint" action (Backlog + active / planned) shows when there are any. */
  sprints?: ReadonlyArray<SprintWithStats>;
  /** The project's epics: the "Set epic" choices (the selected tasks themselves are left out). */
  epics?: ReadonlyArray<EpicOption>;
  /** The project's active custom fields: the "Field" action (set or clear one field on every selected task). */
  fields?: ReadonlyArray<CustomField>;
  /** Offer `in_review` (the project's review gate). */
  showReview?: boolean;
  onClear: () => void;
  className?: string;
}

const NONE = 'none';
const PRIORITY_OPTIONS = priorityOptions();

/** `N tasks` / `1 task`. */
export const taskCount = (n: number) => `${n} task${n === 1 ? '' : 's'}`;

/**
 * Sticky bar under the List rows while tasks are selected (CONTRACT "Bulk update"): set status / priority / assignee
 * / milestone / sprint (or back to the backlog) / epic (parent task, CONTRACT "Parent tasks (epics)"), set or clear the due date (CONTRACT "Due dates"),
 * set or clear one custom field (CONTRACT "Custom fields": bulk `fieldValues`, by field id, merged), add or remove a label, archive (done tasks only) or move to the trash (confirmed), each for every
 * selected task in one all-or-nothing request. The selects are actions, not state: they always show their
 * placeholder. Wraps onto several lines on narrow screens.
 */
export function BulkActionBar({
  projectId,
  tasks,
  agents,
  milestones,
  labels,
  sprints = [],
  epics = [],
  fields = [],
  showReview = false,
  onClear,
  className,
}: BulkActionBarProps) {
  const bulk = useBulkUpdateTasks(projectId);
  const del = useBulkDeleteTasks(projectId);
  const confirm = useConfirm();
  const due = useDisclosure();
  const field = useDisclosure();
  const ids = tasks.map((t) => t.id);
  const n = ids.length;
  const busy = bulk.isPending || del.isPending;
  const apply = (patch: BulkTaskPatch) => bulk.mutate({ ids, patch });
  const allDone = tasks.every((t) => t.status === 'done');
  const allArchived = tasks.every((t) => t.archivedAt !== null);

  const statusOptions = STATUSES.filter((s) => showReview || s !== 'in_review').map((s) => ({
    value: s,
    label: statusLabel(s),
  }));
  const agentOptions = [{ value: NONE, label: 'Unassigned' }, ...agents.map((a) => ({ value: a.id, label: a.name }))];
  const milestoneOptions = [
    { value: NONE, label: 'No milestone' },
    ...milestones.map((m) => ({ value: m.id, label: m.name })),
  ];
  const sprintChoices = [{ value: NONE, label: 'Backlog (no sprint)' }, ...sprintOptions(sprints)];
  const selected = new Set(ids);
  const epicOptions = [
    { value: NONE, label: 'No epic' },
    ...epics.filter((e) => !selected.has(e.id)).map((e) => ({ value: e.id, label: e.title })),
  ];
  const labelOptions = labels.map((l) => ({ value: l.id, label: l.name }));
  const common = { value: '', variant: 'button' as const, fit: 'content' as const, disabled: busy };

  return (
    <div
      role="region"
      aria-label="Bulk actions"
      className={cn(
        'sticky bottom-3 z-20 flex flex-col gap-2 rounded-card border border-line bg-surface px-3 py-2.5 shadow-lg',
        className,
      )}
    >
      <div className="flex flex-wrap items-center gap-2">
        <span className="mr-1 text-[13px] font-semibold" aria-live="polite">
          {taskCount(n)} selected
        </span>
        <Select<string>
          aria-label="Set status"
          placeholder="Status"
          options={statusOptions}
          onValueChange={(v) => apply({ status: v as Status })}
          {...common}
        />
        <Select<string>
          aria-label="Set priority"
          placeholder="Priority"
          options={PRIORITY_OPTIONS}
          onValueChange={(v) => apply({ priority: v as Priority })}
          {...common}
        />
        <Select
          aria-label="Set assignee"
          placeholder="Assignee"
          options={agentOptions}
          onValueChange={(v) => apply({ assignedAgentId: v === NONE ? null : v })}
          {...common}
        />
        <Select
          aria-label="Set milestone"
          placeholder="Milestone"
          options={milestoneOptions}
          onValueChange={(v) => apply({ milestoneId: v === NONE ? null : v })}
          {...common}
        />
        {sprints.length > 0 && (
          <Select
            aria-label="Set sprint"
            placeholder="Sprint"
            options={sprintChoices}
            onValueChange={(v) => apply({ sprintId: v === NONE ? null : v })}
            {...common}
          />
        )}
        {epics.length > 0 && (
          <Select
            aria-label="Set epic"
            placeholder="Epic"
            options={epicOptions}
            onValueChange={(v) => apply({ parentId: v === NONE ? null : v })}
            {...common}
          />
        )}
        <Popover {...due.dialogProps}>
          <PopoverTrigger asChild>
            <Button size="sm" aria-label="Set due date" disabled={busy}>
              Due date
            </Button>
          </PopoverTrigger>
          <PopoverContent className="w-60">
            <BulkDueDateForm
              onSet={(dueDate) => {
                apply({ dueDate });
                due.onClose();
              }}
              onClear={() => {
                apply({ dueDate: null });
                due.onClose();
              }}
            />
          </PopoverContent>
        </Popover>
        {fields.length > 0 && (
          <Popover {...field.dialogProps}>
            <PopoverTrigger asChild>
              <Button size="sm" aria-label="Set field" disabled={busy}>
                Field
              </Button>
            </PopoverTrigger>
            <PopoverContent className="w-64">
              <BulkFieldForm
                fields={fields}
                onSet={(id, value) => {
                  apply({ fieldValues: { [id]: value } });
                  field.onClose();
                }}
                onClear={(id) => {
                  apply({ fieldValues: { [id]: null } });
                  field.onClose();
                }}
              />
            </PopoverContent>
          </Popover>
        )}
        {labelOptions.length > 0 && (
          <>
            <Select
              aria-label="Add label"
              placeholder="+ Label"
              options={labelOptions}
              onValueChange={(id) => apply({ addLabelIds: [id] })}
              {...common}
            />
            <Select
              aria-label="Remove label"
              placeholder="- Label"
              options={labelOptions}
              onValueChange={(id) => apply({ removeLabelIds: [id] })}
              {...common}
            />
          </>
        )}
        <Tip
          content={
            allDone ? 'Hide the tasks from the list and from agents (reversible)' : 'Only done tasks can be archived'
          }
          wrap={!allDone}
        >
          <Button size="sm" disabled={busy || !allDone} onClick={() => apply({ archived: !allArchived })}>
            {allDone && allArchived ? 'Unarchive' : 'Archive'}
          </Button>
        </Tip>
        <Button size="sm" variant="danger" disabled={busy} onClick={() => confirm.ask()}>
          Move to trash
        </Button>
        <Button size="sm" variant="link" className="ml-auto" onClick={onClear}>
          Clear selection
        </Button>
      </div>
      <MutationError error={bulk.error} prefix="Could not update the tasks: " />
      <ConfirmDialog
        {...confirm.dialogProps}
        title={`Move ${taskCount(n)} to the trash`}
        confirmLabel="Move to trash"
        pendingLabel="Moving..."
        mutation={del}
        onConfirm={() =>
          del.mutate(ids, {
            onSuccess: () => {
              confirm.close();
              onClear();
            },
          })
        }
      >
        {`${taskCount(n)}, their subtasks and their child tasks will be hidden from the board and from agents. You can restore them from the project's Trash.`}
      </ConfirmDialog>
    </div>
  );
}

/**
 * Content of the "Due date" popover: a date held locally (applied only on "Set", since typing a year fires
 * intermediate complete dates) and a "Clear due date" action. Unmounts with the popover, so it resets on close.
 */
export function BulkDueDateForm({ onSet, onClear }: { onSet: (dueDate: string) => void; onClear: () => void }) {
  const [date, setDate] = useState('');
  return (
    <div className="flex flex-col gap-2">
      <Input type="date" aria-label="Due date" size="sm" value={date} onChange={(e) => setDate(e.target.value)} />
      <div className="flex items-center gap-2">
        <Button size="sm" variant="primary" disabled={date === ''} onClick={() => onSet(date)}>
          Set
        </Button>
        <Button size="sm" onClick={onClear}>
          Clear due date
        </Button>
      </div>
    </div>
  );
}

/**
 * Content of the "Field" popover: pick a field, edit its value with the field's editor (held locally, applied only
 * on "Set"; an empty value is ignored) or clear it. "Clear value" is hidden for a required field (the server rejects it). Unmounts with the
 * popover, so it resets on close.
 */
export function BulkFieldForm({
  fields,
  onSet,
  onClear,
}: {
  fields: ReadonlyArray<CustomField>;
  onSet: (fieldId: string, value: FieldValue) => void;
  onClear: (fieldId: string) => void;
}) {
  const [fieldId, setFieldId] = useState('');
  const [draft, setDraft] = useState<FieldValue | null>(null);
  const field = fields.find((f) => f.id === fieldId);
  return (
    <div className="flex flex-col gap-2">
      <Select<string>
        aria-label="Field"
        placeholder="Choose a field"
        value={fieldId}
        options={fields.map((f) => ({ value: f.id, label: f.name }))}
        onValueChange={(id) => {
          setFieldId(id);
          // A boolean starts at an explicit "No" (settable as is); the others start unset.
          setDraft(fields.find((f) => f.id === id)?.type === 'boolean' ? false : null);
        }}
      />
      {field && (
        <FieldValueEditor key={field.id} id="bulk-field-value" field={field} value={draft} onChange={setDraft} />
      )}
      <div className="flex items-center gap-2">
        {/* Enabled with an empty draft on purpose: a typed input commits on blur, which runs before this click. */}
        <Button
          size="sm"
          variant="primary"
          disabled={!field}
          onClick={() => field && draft !== null && !isEmptyValue(draft) && onSet(field.id, draft)}
        >
          Set
        </Button>
        {field && !field.required && (
          <Button size="sm" onClick={() => onClear(field.id)}>
            Clear value
          </Button>
        )}
      </div>
    </div>
  );
}
