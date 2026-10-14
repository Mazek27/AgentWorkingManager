import type { Priority } from '@awm/shared';
import { Select } from '@/components/ui/Select';
import { priorityOptions } from '@/lib/tasks/priority';

interface PrioritySelectBase {
  id?: string;
  disabled?: boolean;
  className?: string;
  /** Controlled open state of the dropdown (see `Select`). */
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
}

export type PrioritySelectProps =
  | (PrioritySelectBase & { value: Priority; onValueChange: (priority: Priority) => void; noneLabel?: undefined })
  | (PrioritySelectBase & {
      /** Adds a leading "none" entry with this label; null = none chosen. */
      noneLabel: string;
      value: Priority | null;
      onValueChange: (priority: Priority | null) => void;
    });

const OPTIONS = priorityOptions();

/** The task priority select (`P0 Urgent` .. `P3 Low`), shared by the New task form and the task page. */
export function PrioritySelect(props: PrioritySelectProps) {
  const { id, disabled, className, open, onOpenChange } = props;
  if (props.noneLabel !== undefined) {
    const { value, onValueChange } = props;
    return (
      <Select
        id={id}
        value={value ?? ''}
        onValueChange={(v) => onValueChange(v === '' ? null : (v as Priority))}
        options={[{ value: '', label: props.noneLabel }, ...OPTIONS]}
        disabled={disabled}
        className={className}
        open={open}
        onOpenChange={onOpenChange}
      />
    );
  }
  return (
    <Select
      id={id}
      value={props.value}
      onValueChange={props.onValueChange}
      options={OPTIONS}
      disabled={disabled}
      className={className}
      open={open}
      onOpenChange={onOpenChange}
    />
  );
}
