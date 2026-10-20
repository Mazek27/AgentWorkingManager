import type { Estimate } from '@awm/shared';
import type { InputSize } from '@/components/ui/Input';
import { Select } from '@/components/ui/Select';
import { estimateOptions, estimateValue, parseEstimateValue } from '@/lib/tasks/estimate';

export interface EstimateSelectProps {
  id?: string;
  'aria-label'?: string;
  value: Estimate | null;
  onValueChange: (estimate: Estimate | null) => void;
  disabled?: boolean;
  size?: InputSize;
  className?: string;
  /** Controlled open state of the dropdown (see `Select`). */
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
}

/** The estimate select of a task or subtask: None, `S` .. `XL`, or the stored minutes (CONTRACT "Estimates and actual time"). */
export function EstimateSelect({ value, onValueChange, ...rest }: EstimateSelectProps) {
  return (
    <Select
      {...rest}
      value={estimateValue(value)}
      options={estimateOptions(value)}
      onValueChange={(v) => onValueChange(parseEstimateValue(v))}
    />
  );
}
