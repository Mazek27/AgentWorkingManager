import type { AppTypeWithCount, LabelColor } from '@awm/shared';
import { useState } from 'react';
import { useAppTypes, useCreateAppType, useDeleteAppType, useUpdateAppType } from '@/api/queries';
import { NamedEntityForm } from '@/components/common/NamedEntityForm';
import { NameField } from '@/components/common/NameField';
import { LabelChip } from '@/components/labels/LabelChip';
import { LabelColorPicker } from '@/components/labels/LabelColorPicker';
import { labelVariants } from '@/components/ui/Label';
import { countLabel } from '@/lib/format';
import { firstUnusedColor } from '@/lib/tasks/labels';

export interface AppTypeFormProps {
  projectId: string;
  /** null = create. */
  appType: AppTypeWithCount | null;
  onDone: () => void;
}

/** Text of the delete confirmation: how many tasks and milestones lose the type. */
export function appTypeDeleteText(t: Pick<AppTypeWithCount, 'name' | 'taskCount' | 'milestoneCount'>): string {
  const used = [
    t.taskCount > 0 ? countLabel(t.taskCount, 'task') : '',
    t.milestoneCount > 0 ? countLabel(t.milestoneCount, 'milestone') : '',
  ].filter(Boolean);
  return used.length > 0
    ? `Delete app type "${t.name}"? It is removed from ${used.join(' and ')}.`
    : `Delete app type "${t.name}"?`;
}

/** Create / edit / delete form of an app type: name (409 on a taken name shown inline) and colour, with a preview. */
export function AppTypeForm({ projectId, appType, onDone }: AppTypeFormProps) {
  const create = useCreateAppType(projectId);
  const update = useUpdateAppType();
  const remove = useDeleteAppType();
  const existing = useAppTypes(projectId).data ?? [];
  const [name, setName] = useState(appType?.name ?? '');
  const [picked, setPicked] = useState<LabelColor | null>(null);
  const color: LabelColor = picked ?? appType?.color ?? firstUnusedColor(existing);
  const error = create.error ?? update.error ?? remove.error;

  const submit = () => {
    const n = name.trim();
    if (appType) update.mutate({ id: appType.id, projectId, patch: { name: n, color } }, { onSuccess: onDone });
    else create.mutate({ name: n, color }, { onSuccess: onDone });
  };

  return (
    <NamedEntityForm
      onSubmit={submit}
      submitLabel={appType ? 'Save' : 'Create app type'}
      canSubmit={name.trim() !== ''}
      pending={create.isPending || update.isPending || remove.isPending}
      error={error}
      onBack={onDone}
      deletion={
        appType
          ? {
              title: 'Delete app type',
              description: appTypeDeleteText(appType),
              mutation: remove,
              onConfirm: (close) =>
                remove.mutate(
                  { id: appType.id, projectId },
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
      <NameField id="app-type-name" value={name} onChange={setName} maxLength={40} placeholder="UI" error={error} />
      <div role="group" aria-labelledby="app-type-color-heading">
        <p id="app-type-color-heading" className={labelVariants()}>
          Colour
        </p>
        <div className="flex flex-wrap items-center gap-3">
          <LabelColorPicker value={color} onValueChange={setPicked} aria-label="App type colour" />
          <LabelChip label={{ name: name.trim() || 'type', color }} />
        </div>
      </div>
    </NamedEntityForm>
  );
}
