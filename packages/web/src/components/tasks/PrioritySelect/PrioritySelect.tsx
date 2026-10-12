import type { Priority } from '@awm/shared';
import { Select } from '@/components/ui/Select';
import { priorityOptions } from '@/lib/tasks/priority';

export interface PrioritySelectProps {
  id?: string;
  value: Priority;
  onValueChange: (priority: Priority) => void;
  disabled?: boolean;
  className?: string;
}

const OPTIONS = priorityOptions();

/** The task priority select (`P0 Urgent` .. `P3 Low`), shared by the New task form and the task page. */
export function PrioritySelect({ id, value, onValueChange, disabled, className }: PrioritySelectProps) {
  return (
    <Select
      id={id}
      value={value}
      onValueChange={onValueChange}
      options={OPTIONS}
      disabled={disabled}
      className={className}
    />
  );
}
