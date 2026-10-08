import type { ComponentProps, ReactNode } from 'react';
import { Select as SelectPrimitive } from 'radix-ui';
import { cn } from '@/lib/utils';
import { Icon } from '@/components/ui/Icon';
import { inputVariants, type InputSize } from '@/components/ui/Input';
import { buttonVariants } from '@/components/ui/Button';
import { popoverPanelClass } from '@/components/ui/Popover';

/**
 * Radix forbids `value=""` on items, but "All / None / Everyone" options use `''` everywhere: the `Select` wrapper
 * maps `''` to this sentinel on the way in and back to `''` on the way out.
 */
export const EMPTY_SELECT_VALUE = '__awm_empty__';
export const toSelectValue = (v: string): string => (v === '' ? EMPTY_SELECT_VALUE : v);
export const fromSelectValue = (v: string): string => (v === EMPTY_SELECT_VALUE ? '' : v);

export type SelectVariant = 'input' | 'button' | 'link';

/** Trigger look: `input` = a text field with a chevron; `button` = secondary button (BoardFilters); `link` = `btnLink`. */
export function selectTriggerVariants(opts: { variant?: SelectVariant; size?: InputSize; className?: string } = {}): string {
  const { variant = 'input', size = 'default', className } = opts;
  if (variant === 'link') return buttonVariants({ variant: 'link', className: cn('cursor-pointer focus-visible:outline-none', className) });
  if (variant === 'button') {
    return cn(
      'inline-flex cursor-pointer items-center gap-1.5 rounded-ctl border border-line-input bg-surface px-3 py-[7px] text-[13px] font-medium text-fg hover:bg-bg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent disabled:cursor-not-allowed disabled:opacity-50',
      className,
    );
  }
  return inputVariants({
    size,
    className: cn('flex items-center justify-between gap-2 text-left data-[placeholder]:text-muted disabled:cursor-not-allowed disabled:opacity-50', className),
  });
}

export const SelectRoot = SelectPrimitive.Root;
export const SelectGroup = SelectPrimitive.Group;
export const SelectValue = SelectPrimitive.Value;

export function SelectTrigger({
  variant = 'input',
  size,
  className,
  children,
  ...props
}: ComponentProps<typeof SelectPrimitive.Trigger> & { variant?: SelectVariant; size?: InputSize }) {
  return (
    <SelectPrimitive.Trigger className={selectTriggerVariants({ variant, size, className })} {...props}>
      <span className="min-w-0 truncate">{children}</span>
      {variant !== 'link' && (
        <SelectPrimitive.Icon asChild>
          <Icon name="chevron-down" className="size-4 shrink-0 text-muted" />
        </SelectPrimitive.Icon>
      )}
    </SelectPrimitive.Trigger>
  );
}

export function SelectContent({ className, children, position = 'popper', sideOffset = 4, ...props }: ComponentProps<typeof SelectPrimitive.Content>) {
  return (
    <SelectPrimitive.Portal>
      <SelectPrimitive.Content
        position={position}
        sideOffset={sideOffset}
        className={cn(
          popoverPanelClass,
          'max-h-[min(var(--radix-select-content-available-height),20rem)] min-w-[var(--radix-select-trigger-width)] overflow-y-auto',
          className,
        )}
        {...props}
      >
        <SelectPrimitive.Viewport>{children}</SelectPrimitive.Viewport>
      </SelectPrimitive.Content>
    </SelectPrimitive.Portal>
  );
}

export function SelectItem({ className, children, ...props }: ComponentProps<typeof SelectPrimitive.Item>) {
  return (
    <SelectPrimitive.Item
      className={cn(
        'relative flex cursor-default select-none items-center rounded-seg py-1.5 pl-2 pr-8 outline-none data-[disabled]:pointer-events-none data-[highlighted]:bg-bg data-[disabled]:opacity-50',
        className,
      )}
      {...props}
    >
      <SelectPrimitive.ItemText>{children}</SelectPrimitive.ItemText>
      <span className="absolute right-2 flex size-4 items-center justify-center">
        <SelectPrimitive.ItemIndicator>
          <Icon name="check" className="size-4" />
        </SelectPrimitive.ItemIndicator>
      </span>
    </SelectPrimitive.Item>
  );
}

export function SelectLabel({ className, ...props }: ComponentProps<typeof SelectPrimitive.Label>) {
  return <SelectPrimitive.Label className={cn('px-2 py-1 text-xs font-semibold text-muted', className)} {...props} />;
}

export function SelectSeparator({ className, ...props }: ComponentProps<typeof SelectPrimitive.Separator>) {
  return <SelectPrimitive.Separator className={cn('-mx-1 my-1 h-px bg-divider', className)} {...props} />;
}

export interface SelectOption<V extends string = string> {
  value: V;
  label: ReactNode;
  /** Typeahead text when `label` is not a string. */
  textValue?: string;
  disabled?: boolean;
}

export interface SelectProps<V extends string> {
  id?: string;
  'aria-label'?: string;
  'aria-labelledby'?: string;
  value: V;
  onValueChange: (value: V) => void;
  options: ReadonlyArray<SelectOption<V>>;
  /** Shown (muted) while `value` matches no option. */
  placeholder?: ReactNode;
  variant?: SelectVariant;
  /** `input` variant only. */
  size?: InputSize;
  disabled?: boolean;
  name?: string;
  required?: boolean;
  className?: string;
  contentClassName?: string;
}

/**
 * Single-value select (replaces native `<select>`): a combobox trigger showing the selected option's label (also
 * in static markup) and a portalled listbox. `''` is a valid option value (sentinel mapping above).
 */
export function Select<V extends string>({
  value,
  onValueChange,
  options,
  placeholder,
  variant = 'input',
  size,
  disabled,
  name,
  required,
  className,
  contentClassName,
  ...trigger
}: SelectProps<V>) {
  const selected = options.find((o) => o.value === value);
  const rootValue = value === '' ? (options.some((o) => o.value === '') ? EMPTY_SELECT_VALUE : '') : value;
  return (
    <SelectRoot
      value={rootValue}
      onValueChange={(v) => onValueChange(fromSelectValue(v) as V)}
      disabled={disabled}
      name={name}
      required={required}
    >
      <SelectTrigger variant={variant} size={size} className={className} {...trigger}>
        <SelectValue placeholder={placeholder}>{selected ? selected.label : placeholder}</SelectValue>
      </SelectTrigger>
      <SelectContent className={contentClassName}>
        {options.map((o) => (
          <SelectItem key={o.value} value={toSelectValue(o.value)} textValue={o.textValue} disabled={o.disabled}>
            {o.label}
          </SelectItem>
        ))}
      </SelectContent>
    </SelectRoot>
  );
}
