import type { LabelColor, LabelWithCount } from '@awm/shared';
import { useState } from 'react';
import { useCreateLabel, useDeleteLabel, useLabels, useUpdateLabel } from '@/api/queries';
import { NamedEntityForm } from '@/components/common/NamedEntityForm';
import { NameField } from '@/components/common/NameField';
import { LabelChip } from '@/components/labels/LabelChip';
import { LabelColorPicker } from '@/components/labels/LabelColorPicker';
import { labelVariants } from '@/components/ui/Label';
import { countLabel } from '@/lib/format';
import { firstUnusedColor } from '@/lib/tasks/labels';

export interface LabelFormProps {
  projectId: string;
  /** null = create. */
  label: LabelWithCount | null;
  onDone: () => void;
}

/** Text of the delete confirmation: how many tasks lose the label. */
export function labelDeleteText(label: Pick<LabelWithCount, 'name' | 'taskCount'>): string {
  return label.taskCount > 0
    ? `Delete label "${label.name}"? It is removed from ${countLabel(label.taskCount, 'task')}.`
    : `Delete label "${label.name}"?`;
}

/**
 * Create / edit / delete form of a label (Settings, Labels section): name (409 on a taken name shown inline) and
 * colour (a new label starts with the first colour no label of the project uses), with a live chip preview.
 */
export function LabelForm({ projectId, label, onDone }: LabelFormProps) {
  const create = useCreateLabel(projectId);
  const update = useUpdateLabel();
  const remove = useDeleteLabel();
  const existing = useLabels(projectId).data ?? [];
  const [name, setName] = useState(label?.name ?? '');
  // A new label follows the first unused colour (labels may load after the form opens) until the user picks one.
  const [picked, setPicked] = useState<LabelColor | null>(null);
  const color: LabelColor = picked ?? label?.color ?? firstUnusedColor(existing);
  const setColor = setPicked;
  const error = create.error ?? update.error ?? remove.error;

  const submit = () => {
    const n = name.trim();
    if (label) update.mutate({ id: label.id, projectId, patch: { name: n, color } }, { onSuccess: onDone });
    else create.mutate({ name: n, color }, { onSuccess: onDone });
  };

  return (
    <NamedEntityForm
      onSubmit={submit}
      submitLabel={label ? 'Save' : 'Create label'}
      canSubmit={name.trim() !== ''}
      pending={create.isPending || update.isPending || remove.isPending}
      error={error}
      onBack={onDone}
      deletion={
        label
          ? {
              title: 'Delete label',
              description: labelDeleteText(label),
              mutation: remove,
              onConfirm: (close) =>
                remove.mutate(
                  { id: label.id, projectId },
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
      <NameField id="label-name" value={name} onChange={setName} maxLength={40} placeholder="bug" error={error} />
      <div role="group" aria-labelledby="label-color-heading">
        <p id="label-color-heading" className={labelVariants()}>
          Colour
        </p>
        <div className="flex flex-wrap items-center gap-3">
          <LabelColorPicker value={color} onValueChange={setColor} />
          <LabelChip label={{ name: name.trim() || 'label', color }} />
        </div>
      </div>
    </NamedEntityForm>
  );
}
