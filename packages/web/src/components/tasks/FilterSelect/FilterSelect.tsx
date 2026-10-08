import type { InputSize } from '@/components/ui/Input';
import { cn } from '@/lib/utils';
import {
  SelectContent,
  SelectItem,
  SelectRoot,
  SelectTrigger,
  SelectValue,
  fromSelectValue,
  toSelectValue,
  type SelectOption,
  type SelectVariant,
} from '@/components/ui/Select';

/**
 * A filter-bar `Select` (agent, milestone) whose trigger is as wide as its widest option, like the native
 * `<select>` it replaces: every label sits invisibly in one grid cell under the selected one, so the bar does not
 * shift when the selection changes, and as tall as the native select (19px content line: 35px at 13px).
 * `className` caps or overrides the width (`max-w-48`).
 */
export function FilterSelect<V extends string>({
  'aria-label': ariaLabel,
  value,
  onValueChange,
  options,
  variant = 'input',
  size,
  className,
}: {
  'aria-label': string;
  value: V;
  onValueChange: (value: V) => void;
  options: ReadonlyArray<SelectOption<V>>;
  variant?: Exclude<SelectVariant, 'link'>;
  size?: InputSize;
  className?: string;
}) {
  const selected = options.find((o) => o.value === value);
  return (
    <SelectRoot value={toSelectValue(value)} onValueChange={(v) => onValueChange(fromSelectValue(v) as V)}>
      <SelectTrigger aria-label={ariaLabel} variant={variant} size={size} className={cn('leading-[19px]', className)}>
        <span className="grid">
          {options.map((o) => (
            <span key={o.value} aria-hidden="true" className="invisible col-start-1 row-start-1">
              {o.label}
            </span>
          ))}
          <span className="col-start-1 row-start-1 min-w-0 truncate">
            <SelectValue>{selected?.label}</SelectValue>
          </span>
        </span>
      </SelectTrigger>
      <SelectContent>
        {options.map((o) => (
          <SelectItem key={o.value} value={toSelectValue(o.value)} textValue={o.textValue} disabled={o.disabled}>
            {o.label}
          </SelectItem>
        ))}
      </SelectContent>
    </SelectRoot>
  );
}
