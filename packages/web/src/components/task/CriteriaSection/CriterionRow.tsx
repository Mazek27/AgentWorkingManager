import { CRITERION_TEXT_MAX, type Criterion } from '@awm/shared';
import { DragHandle } from '@/components/common/DragHandle';
import { InlineText } from '@/components/common/InlineText';
import { RemoveButton } from '@/components/task/RemoveButton';
import { Checkbox } from '@/components/ui/Checkbox';
import { cn } from '@/lib/utils';

export interface CriterionRowProps {
  criterion: Criterion;
  onToggle: (done: boolean) => void;
  /** Saves a new text (never blank). */
  onEdit: (text: string) => void;
  onRemove: () => void;
  /** The task is in the trash: no remove button / inline editing. */
  readOnly?: boolean;
}

/** One acceptance criterion: checkbox, inline-editable text (ticked = muted + line-through) and a remove button. */
export function CriterionRow({ criterion, onToggle, onEdit, onRemove, readOnly = false }: CriterionRowProps) {
  return (
    <div className="flex items-start gap-3 px-4 py-[11px]">
      <DragHandle className="-ml-2 mt-px" />
      <Checkbox
        className="mt-0.5"
        checked={criterion.done}
        disabled={readOnly}
        aria-label={`Tick ${criterion.text}`}
        onCheckedChange={(v) => onToggle(v === true)}
      />
      <div className="min-w-0 flex-1">
        <InlineText
          value={criterion.text}
          required
          maxLength={CRITERION_TEXT_MAX}
          label="Criterion text"
          activation="dblclick"
          editButton
          disabled={readOnly}
          onSave={(text) => {
            if (text && text !== criterion.text) onEdit(text);
          }}
          className={cn('break-words text-sm', criterion.done && 'text-muted line-through')}
          inputClassName="py-0.5"
        />
      </div>
      {!readOnly && <RemoveButton label="Remove criterion" tip="Remove criterion" onClick={onRemove} />}
    </div>
  );
}
