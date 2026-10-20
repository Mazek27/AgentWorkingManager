import { Button } from '@/components/ui/Button';
import { Input, type InputSize } from '@/components/ui/Input';
import { cn } from '@/lib/utils';

export interface DueDateInputProps {
  id?: string;
  /** `YYYY-MM-DD` or null (no due date). */
  value: string | null;
  /** A complete date, or null from "Clear". */
  onValueChange: (value: string | null) => void;
  disabled?: boolean;
  size?: InputSize;
  className?: string;
}

/**
 * Due-date field (CONTRACT "Due dates"): the native date input (as the milestone form uses) plus a "Clear" button
 * while a date is set. Only complete dates are reported: a half-typed date (the input's value is empty meanwhile)
 * never clears the stored one; "Clear" does.
 */
export function DueDateInput({
  id,
  value,
  onValueChange,
  disabled = false,
  size = 'default',
  className,
}: DueDateInputProps) {
  return (
    <span className={cn('flex items-center gap-1.5', className)}>
      <Input
        id={id}
        type="date"
        size={size}
        className="min-w-0"
        value={value ?? ''}
        disabled={disabled}
        onChange={(e) => {
          if (e.target.value) onValueChange(e.target.value);
        }}
      />
      {value && (
        <Button variant="subtle" disabled={disabled} onClick={() => onValueChange(null)} aria-label="Clear due date">
          Clear
        </Button>
      )}
    </span>
  );
}
