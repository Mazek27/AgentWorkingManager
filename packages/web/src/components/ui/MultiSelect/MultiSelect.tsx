import type { ReactNode } from 'react';
import { useId } from 'react';
import { Icon } from '@/components/ui/Icon';
import type { InputSize } from '@/components/ui/Input';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/Popover';
import { selectTriggerVariants } from '@/components/ui/Select';
import { countLabel } from '@/lib/format';
import { cn } from '@/lib/utils';

export interface MultiSelectOption {
  value: string;
  label: ReactNode;
  /** Plain text of `label` for the trigger summary when exactly one option is picked (defaults to `label` if a string). */
  textValue?: string;
  disabled?: boolean;
}

/** Height of one option row (`py-1.5` + 20px line), used to size the scroll area to `rows` rows. */
const ROW_REM = 2;

/**
 * Text of the trigger: the custom `summary`, else `countLabel(n, noun)` ("2 tasks"), else the single picked
 * option's text, else "N selected". Empty selection shows nothing (the placeholder takes over).
 */
export function multiSelectSummary(
  options: ReadonlyArray<MultiSelectOption>,
  value: readonly string[],
  noun?: string | readonly [singular: string, plural: string],
): string {
  const picked = options.filter((o) => value.includes(o.value));
  const n = picked.length;
  if (n === 0) return '';
  if (noun) return typeof noun === 'string' ? countLabel(n, noun) : countLabel(n, noun[0], noun[1]);
  if (n === 1) {
    const only = picked[0]!;
    return only.textValue ?? (typeof only.label === 'string' ? only.label : '1 selected');
  }
  return `${n} selected`;
}

export interface MultiSelectProps {
  id?: string;
  /** Accessible name of the trigger and of the checkbox group. */
  'aria-label'?: string;
  'aria-labelledby'?: string;
  options: ReadonlyArray<MultiSelectOption>;
  value: readonly string[];
  onValueChange: (value: string[]) => void;
  /** Trigger text while nothing is picked (muted). */
  placeholder?: ReactNode;
  /** Count noun for the summary: `'task'` -> "1 task", "2 tasks"; a tuple for irregular plurals. */
  noun?: string | readonly [singular: string, plural: string];
  /** Custom trigger text (overrides `noun`). */
  summary?: (picked: ReadonlyArray<MultiSelectOption>) => ReactNode;
  /** Shown in the panel when there are no options. */
  emptyText?: ReactNode;
  /** Visible rows before the list scrolls (default 6). */
  rows?: number;
  size?: InputSize;
  disabled?: boolean;
  className?: string;
  contentClassName?: string;
  /** Controlled open state of the popup (optional; uncontrolled when omitted). */
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
}

/**
 * Multi-value select (Q-1, the New task "Blocked by"): a trigger with the `input` Select look showing a summary
 * ("2 tasks") or the placeholder, opening a Popover with a scrollable list of native checkboxes (D-9). Picks apply
 * immediately (controlled); Esc / a click outside closes. Options keep their order; `value` keeps option order.
 */
export function MultiSelect({
  id,
  'aria-label': ariaLabel,
  'aria-labelledby': ariaLabelledBy,
  options,
  value,
  onValueChange,
  placeholder,
  noun,
  summary,
  emptyText = 'Nothing to pick',
  rows = 6,
  size,
  disabled,
  className,
  contentClassName,
  open,
  onOpenChange,
}: MultiSelectProps) {
  const listId = useId();
  const picked = options.filter((o) => value.includes(o.value));
  const text = summary ? (picked.length > 0 ? summary(picked) : '') : multiSelectSummary(options, value, noun);
  const empty = picked.length === 0;
  const toggle = (v: string, on: boolean) => {
    const next = new Set(value);
    if (on) next.add(v);
    else next.delete(v);
    onValueChange(options.filter((o) => next.has(o.value)).map((o) => o.value));
  };
  return (
    <Popover open={open} onOpenChange={onOpenChange}>
      <PopoverTrigger
        id={id}
        aria-label={ariaLabel}
        aria-labelledby={ariaLabelledBy}
        disabled={disabled}
        data-placeholder={empty ? '' : undefined}
        className={selectTriggerVariants({ variant: 'input', size, className })}
      >
        <span className="min-w-0 truncate">{empty ? placeholder : text}</span>
        <Icon name="chevron-down" className="size-4 shrink-0 text-muted" />
      </PopoverTrigger>
      <PopoverContent className={cn('w-[var(--radix-popover-trigger-width)] min-w-48', contentClassName)}>
        {options.length === 0 ? (
          <p className="px-2 py-1.5 text-muted">{emptyText}</p>
        ) : (
          <div
            id={listId}
            role="group"
            aria-label={ariaLabel}
            aria-labelledby={ariaLabel ? undefined : ariaLabelledBy}
            className="overflow-y-auto"
            style={{ maxHeight: `${rows * ROW_REM}rem` }}
          >
            {options.map((o) => (
              <label
                key={o.value}
                className={cn(
                  'flex cursor-pointer select-none items-center gap-2 rounded-seg px-2 py-1.5 hover:bg-bg',
                  o.disabled && 'cursor-not-allowed opacity-50',
                )}
              >
                <input
                  type="checkbox"
                  className="shrink-0"
                  checked={value.includes(o.value)}
                  disabled={o.disabled}
                  onChange={(e) => toggle(o.value, e.target.checked)}
                />
                <span className="min-w-0 truncate">{o.label}</span>
              </label>
            ))}
          </div>
        )}
      </PopoverContent>
    </Popover>
  );
}
