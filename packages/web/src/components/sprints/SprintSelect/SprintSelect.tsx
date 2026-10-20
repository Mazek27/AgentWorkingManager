import type { SprintWithStats } from '@awm/shared';
import type { InputSize } from '@/components/ui/Input';
import { Select } from '@/components/ui/Select';
import { type SprintOption, sprintOptions } from '@/lib/sprints/sprints';

export interface SprintSelectProps {
  id?: string;
  'aria-label'?: string;
  /**
   * `filter` (Board / List): '' all sprints, `active`, `none` (backlog) or a sprint id; completed sprints are all listed.
   * `assign` (task page): '' = backlog (no sprint) or a sprint id; a completed sprint is only the current value, disabled.
   */
  mode: 'filter' | 'assign';
  sprints: readonly SprintWithStats[];
  value: string;
  onValueChange: (value: string) => void;
  disabled?: boolean;
  size?: InputSize;
  className?: string;
  /** Controlled open state of the dropdown (see `Select`). */
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
}

/** Options of the Board / List filter: All, Active sprint, Backlog, active / planned names, then completed ones. */
export function sprintFilterOptions(sprints: readonly SprintWithStats[], value: string): SprintOption[] {
  const completed = sprints
    .filter((s) => s.state === 'completed')
    .map((s) => ({ value: s.id, label: `${s.name} (completed)` }));
  const known = value === '' || value === 'active' || value === 'none' || sprints.some((s) => s.id === value);
  return [
    { value: '', label: 'All sprints' },
    { value: 'active', label: 'Active sprint' },
    { value: 'none', label: 'Backlog (no sprint)' },
    ...sprintOptions(sprints),
    ...completed,
    ...(known ? [] : [{ value, label: 'Unknown sprint' }]),
  ];
}

/** Options of a task's sprint select: Backlog, active / planned sprints, the current completed one (disabled). */
export function sprintAssignOptions(sprints: readonly SprintWithStats[], current: string): SprintOption[] {
  const options: SprintOption[] = [{ value: '', label: 'Backlog (no sprint)' }, ...sprintOptions(sprints, current)];
  if (current && !sprints.some((s) => s.id === current))
    options.push({ value: current, label: 'Unknown sprint', disabled: true });
  return options;
}

/** The sprint select of the filter bar (`mode="filter"`) and the task page (`mode="assign"`). */
export function SprintSelect({ mode, sprints, value, onValueChange, ...rest }: SprintSelectProps) {
  return (
    <Select
      {...rest}
      value={value}
      options={mode === 'filter' ? sprintFilterOptions(sprints, value) : sprintAssignOptions(sprints, value)}
      onValueChange={onValueChange}
    />
  );
}
