import type { MilestoneWithCounts } from '@awm/shared';
import { useState } from 'react';
import { useCreateMilestone, useDeleteMilestone, useUpdateMilestone } from '@/api/queries';
import { AppTypeSelect } from '@/components/appTypes/AppTypeSelect';
import { FormField } from '@/components/common/FormField';
import { NamedEntityForm } from '@/components/common/NamedEntityForm';
import { NameField } from '@/components/common/NameField';
import { Input } from '@/components/ui/Input';
import { countLabel } from '@/lib/format';

export interface MilestoneFormProps {
  projectId: string;
  /** null = create. */
  milestone: MilestoneWithCounts | null;
  onDone: () => void;
}

function deleteText(m: MilestoneWithCounts): string {
  const total = m.taskCounts.total;
  return total > 0
    ? `Delete milestone "${m.name}"? Its ${countLabel(total, 'task')} stay and are left without a milestone.`
    : `Delete milestone "${m.name}"?`;
}

/** Create / edit / delete form of a milestone (Milestones tab; 409 on a taken name shown inline). */
export function MilestoneForm({ projectId, milestone, onDone }: MilestoneFormProps) {
  const create = useCreateMilestone(projectId);
  const update = useUpdateMilestone();
  const remove = useDeleteMilestone();
  const [name, setName] = useState(milestone?.name ?? '');
  const [description, setDescription] = useState(milestone?.description ?? '');
  const [dueDate, setDueDate] = useState(milestone?.dueDate ?? '');
  const [appTypeId, setAppTypeId] = useState(milestone?.appTypeId ?? '');
  const error = create.error ?? update.error ?? remove.error;

  const submit = () => {
    const n = name.trim();
    const d = description.trim();
    if (milestone) {
      update.mutate(
        {
          id: milestone.id,
          projectId,
          patch: { name: n, description: d || null, dueDate: dueDate || null, appTypeId: appTypeId || null },
        },
        { onSuccess: onDone },
      );
    } else {
      create.mutate(
        {
          name: n,
          ...(d ? { description: d } : {}),
          ...(dueDate ? { dueDate } : {}),
          ...(appTypeId ? { appTypeId } : {}),
        },
        { onSuccess: onDone },
      );
    }
  };

  return (
    <NamedEntityForm
      onSubmit={submit}
      submitLabel={milestone ? 'Save' : 'Create milestone'}
      canSubmit={name.trim() !== ''}
      pending={create.isPending || update.isPending || remove.isPending}
      error={error}
      onBack={onDone}
      deletion={
        milestone
          ? {
              title: 'Delete milestone',
              description: deleteText(milestone),
              mutation: remove,
              onConfirm: (close) =>
                remove.mutate(
                  { id: milestone.id, projectId },
                  {
                    onSuccess: () => {
                      close();
                      onDone();
                    },
                  },
                ),
            }
          : undefined
      }
    >
      <NameField id="ms-name" value={name} onChange={setName} maxLength={80} placeholder="v1.0" error={error} />
      <FormField id="ms-desc" label="Description (optional)">
        <Input id="ms-desc" value={description} onChange={(e) => setDescription(e.target.value)} maxLength={2000} />
      </FormField>
      <FormField id="ms-due" label="Due date (optional)">
        {/* Full width as before: the old `w-auto` override never won against `w-full`. */}
        <Input id="ms-due" type="date" value={dueDate} onChange={(e) => setDueDate(e.target.value)} />
      </FormField>
      <FormField id="ms-app-type" label="App type (optional)">
        <AppTypeSelect id="ms-app-type" projectId={projectId} value={appTypeId} onValueChange={setAppTypeId} />
      </FormField>
    </NamedEntityForm>
  );
}
