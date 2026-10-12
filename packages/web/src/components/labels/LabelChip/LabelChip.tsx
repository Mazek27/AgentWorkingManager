import type { TaskLabelRef } from '@awm/shared';
import { Badge } from '@/components/ui/Badge';
import { LABEL_COLOR_CLASSES } from '@/lib/tasks/labels';
import { cn } from '@/lib/utils';

/** Names longer than this are cut by the chip's max width, so they get the full name as a tooltip. */
export const LABEL_CHIP_MAX_CHARS = 16;

export interface LabelChipProps {
  label: Pick<TaskLabelRef, 'name' | 'color'>;
  className?: string;
}

/** A label as a chip in its palette colour (both themes); a long name is truncated with the full name as tooltip. */
export function LabelChip({ label, className }: LabelChipProps) {
  const long = label.name.length > LABEL_CHIP_MAX_CHARS;
  return (
    <Badge
      tip={long ? label.name : undefined}
      aria-label={`Label: ${label.name}`}
      className={cn(LABEL_COLOR_CLASSES[label.color].chip, 'inline-block max-w-[9rem] truncate', className)}
    >
      {label.name}
    </Badge>
  );
}
