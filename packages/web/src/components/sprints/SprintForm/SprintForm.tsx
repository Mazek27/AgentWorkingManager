import { useState } from 'react';
import { SPRINT_DEFAULT_DAYS, type SprintWithStats } from '@awm/shared';
import { useCreateSprint, useUpdateSprint } from '@/api/queries';
import { FormField } from '@/components/common/FormField';
import { NameField } from '@/components/common/NameField';
import { NamedEntityForm } from '@/components/common/NamedEntityForm';
import { Input } from '@/components/ui/Input';
import { Textarea } from '@/components/ui/Textarea';

export interface SprintFormProps {
  projectId: string;
  /** null = create. */
  sprint: SprintWithStats | null;
  onDone: () => void;
}

/** Create / edit form of a sprint (name, goal, start and end date; 409 on a taken name shown inline). */
export function SprintForm({ projectId, sprint, onDone }: SprintFormProps) {
  const create = useCreateSprint(projectId);
  const update = useUpdateSprint();
  const [name, setName] = useState(sprint?.name ?? '');
  const [goal, setGoal] = useState(sprint?.goal ?? '');
  const [startDate, setStartDate] = useState(sprint?.startDate ?? '');
  const [endDate, setEndDate] = useState(sprint?.endDate ?? '');
  const error = create.error ?? update.error;
  const datesOk = !startDate || !endDate || endDate >= startDate;

  const submit = () => {
    const n = name.trim();
    const g = goal.trim();
    if (sprint) {
      update.mutate(
        { id: sprint.id, projectId, patch: { name: n, goal: g || null, ...(startDate ? { startDate } : {}), ...(endDate ? { endDate } : {}) } },
        { onSuccess: onDone },
      );
    } else {
      create.mutate({ name: n, ...(g ? { goal: g } : {}), ...(startDate ? { startDate } : {}), ...(endDate ? { endDate } : {}) }, { onSuccess: onDone });
    }
  };

  return (
    <NamedEntityForm
      onSubmit={submit}
      submitLabel={sprint ? 'Save' : 'Create sprint'}
      canSubmit={name.trim() !== '' && datesOk}
      pending={create.isPending || update.isPending}
      error={error}
      onBack={onDone}
    >
      <NameField id="sp-name" value={name} onChange={setName} maxLength={80} placeholder="Sprint 1" error={error} />
      <FormField id="sp-goal" label="Goal (optional)">
        <Textarea id="sp-goal" value={goal} onChange={(e) => setGoal(e.target.value)} maxLength={2000} rows={2} />
      </FormField>
      <div className="grid gap-3 sm:grid-cols-2">
        <FormField id="sp-start" label="Start date" hint={sprint ? undefined : 'Default: today, or after the last open sprint.'}>
          <Input id="sp-start" type="date" value={startDate} onChange={(e) => setStartDate(e.target.value)} />
        </FormField>
        <FormField
          id="sp-end"
          label="End date"
          hint={sprint ? undefined : `Default: ${SPRINT_DEFAULT_DAYS} days after the start.`}
          error={datesOk ? undefined : 'The end date cannot be before the start date.'}
        >
          <Input id="sp-end" type="date" value={endDate} min={startDate || undefined} onChange={(e) => setEndDate(e.target.value)} />
        </FormField>
      </div>
    </NamedEntityForm>
  );
}
