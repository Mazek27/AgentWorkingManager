import { SUBTASK_MODELS, type SubtaskModel } from '@awm/shared';
import { Select } from '@/components/ui/Select';

const NONE = 'none';
const OPTIONS = [
  { value: NONE, label: 'None' },
  ...SUBTASK_MODELS.map((m) => ({ value: m as string, label: m as string })),
];

/** The model select of a subtask: None, `opus`, `sonnet`, `haiku` (None clears the model). */
export function SubtaskModelSelect({
  value,
  onValueChange,
  disabled,
  className,
  'aria-label': ariaLabel,
}: {
  value: SubtaskModel | null;
  onValueChange: (model: SubtaskModel | null) => void;
  disabled?: boolean;
  className?: string;
  'aria-label'?: string;
}) {
  return (
    <Select
      aria-label={ariaLabel}
      className={className}
      value={value ?? NONE}
      options={OPTIONS}
      disabled={disabled}
      onValueChange={(v) => onValueChange(v === NONE ? null : (v as SubtaskModel))}
    />
  );
}
