import { LABEL_COLORS, type LabelColor } from '@awm/shared';
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/ToggleGroup';
import { Tip } from '@/components/ui/Tooltip';
import { LABEL_COLOR_CLASSES } from '@/lib/tasks/labels';

export interface LabelColorPickerProps {
  value: LabelColor;
  onValueChange: (color: LabelColor) => void;
  disabled?: boolean;
  'aria-label'?: string;
}

/** The 12 label colours as round swatches (a single-choice ToggleGroup; each swatch is named by its colour). */
export function LabelColorPicker({
  value,
  onValueChange,
  disabled,
  'aria-label': ariaLabel = 'Label colour',
}: LabelColorPickerProps) {
  return (
    <ToggleGroup
      type="single"
      variant="chip"
      value={value}
      onValueChange={(v) => onValueChange(v as LabelColor)}
      aria-label={ariaLabel}
      disabled={disabled}
      className="gap-1.5"
    >
      {LABEL_COLORS.map((color) => (
        <Tip key={color} content={color}>
          <ToggleGroupItem
            value={color}
            aria-label={color}
            className={`size-6 border-transparent p-0 ${LABEL_COLOR_CLASSES[color].swatch} ring-offset-2 ring-offset-surface data-[state=on]:ring-2 data-[state=on]:ring-fg`}
          />
        </Tip>
      ))}
    </ToggleGroup>
  );
}
