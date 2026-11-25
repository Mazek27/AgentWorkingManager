import type { ComponentProps } from 'react';
import { useAppTypes } from '@/api/queries';
import { Select } from '@/components/ui/Select';

export interface AppTypeSelectProps
  extends Omit<ComponentProps<typeof Select<string>>, 'options' | 'value' | 'onValueChange'> {
  projectId: string;
  /** The app type id ('' = none). */
  value: string;
  onValueChange: (id: string) => void;
  /** Text of the '' option (e.g. "Inherit from epic"); default "None". */
  noneLabel?: string;
}

/** Single-select of the project's app types; '' clears (the caller maps it to `null`). */
export function AppTypeSelect({ projectId, value, onValueChange, noneLabel = 'None', ...rest }: AppTypeSelectProps) {
  const types = useAppTypes(projectId).data ?? [];
  const options = [{ value: '', label: noneLabel }, ...types.map((t) => ({ value: t.id, label: t.name }))];
  if (value && !types.some((t) => t.id === value)) options.push({ value, label: 'Unknown app type' });
  return <Select {...rest} value={value} onValueChange={onValueChange} options={options} />;
}
