import { Select as SelectPrimitive } from 'radix-ui';
import type { ComponentProps, ReactNode } from 'react';
import { buttonVariants } from '@/components/ui/Button';
import { Icon } from '@/components/ui/Icon';
import { type InputSize, inputVariants } from '@/components/ui/Input';
import { popoverPanelClass } from '@/components/ui/Popover';
import { cn } from '@/lib/utils';

/**
 * Radix forbids `value=""` on items, but "All / None / Everyone" options use `''` everywhere: the `Select` wrapper
 * maps `''` to this sentinel on the way in and back to `''` on the way out.
 */
export const EMPTY_SELECT_VALUE = '__awm_empty__';
export const toSelectValue = (v: string): string => (v === '' ? EMPTY_SELECT_VALUE : v);
export const fromSelectValue = (v: string): string => (v === EMPTY_SELECT_VALUE ? '' : v);

export type SelectVariant = 'input' | 'button' | 'link';

/**
 * Line height of a native `<select>` (Chrome ignores `line-height` there and uses `normal`, which is 19px at 13px
 * in Hanken Grotesk; at 14px it is text-sm's 20px), so 13px triggers are as tall as the selects they replace.
 */
const NATIVE_13PX_LEADING = 'leading-[19px]';

/** Trigger look: `input` = a text field with a chevron; `button` = secondary button (BoardFilters); `link` = `btnLink`. */
export function selectTriggerVariants(
  opts: { variant?: SelectVariant; size?: InputSize; className?: string } = {},
): string {
  const { variant = 'input', size = 'default', className } = opts;
  if (variant === 'link')
    return buttonVariants({ variant: 'link', className: cn('cursor-pointer focus-visible:outline-none', className) });
  if (variant === 'button') {
    return cn(
      'inline-flex cursor-pointer items-center gap-1.5 rounded-ctl border border-line-input bg-surface px-3 py-[7px] text-[13px] font-medium text-fg hover:bg-bg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent disabled:cursor-not-allowed disabled:opacity-50',
      NATIVE_13PX_LEADING,
      className,
    );
  }
  return inputVariants({
    size,
    className: cn(
      'flex items-center justify-between gap-2 text-left data-[placeholder]:text-muted disabled:cursor-not-allowed disabled:opacity-50',
      size === 'sm' && cn(NATIVE_13PX_LEADING, 'py-[5.5px]'), // 5.5+19+5.5 + 2 border = 32px (mockups)
      className,
    ),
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

export function SelectContent({
  className,
  children,
  position = 'popper',
  sideOffset = 4,
  ...props
}: ComponentProps<typeof SelectPrimitive.Content>) {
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

/** An invisible label in the `widest` sizing grid (not read out, not visible). */
function SizingLabel({ children }: { children: ReactNode }) {
  return (
    <span aria-hidden="true" className="invisible col-start-1 row-start-1">
      {children}
    </span>
  );
}

export interface SelectOption<V extends string = string> {
  value: V;
  label: ReactNode;
  /** Typeahead text when `label` is not a string. */
  textValue?: string;
  disabled?: boolean;
}

/**
 * Trigger width: `widest` = as wide as the widest option, like a native `<select>` (every label sits invisibly in
 * one grid cell under the selected one, so a shrink-to-fit trigger does not jump with the selection; a narrower
 * container clips it, as it clipped the native select); `content` = as wide as the selected label.
 */
export type SelectFit = 'widest' | 'content';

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
  /** Default `widest` (native select width); `link` triggers always fit their content. */
  fit?: SelectFit;
  disabled?: boolean;
  name?: string;
  required?: boolean;
  className?: string;
  contentClassName?: string;
  /** Shown before the selected value in the trigger only ("Milestone: "); the dropdown items keep the plain labels. */
  triggerPrefix?: ReactNode;
  /** Controlled open state of the dropdown (optional; uncontrolled when omitted). */
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
}

/**
 * Single-value select (replaces native `<select>`): a combobox trigger showing the selected option's label (also
 * in static markup) and a portalled listbox. `''` is a valid option value (sentinel mapping above). The trigger is
 * as wide as the widest option (`fit`) and, at 13px, as tall as the native select.
 */
export function Select<V extends string>({
  value,
  onValueChange,
  options,
  placeholder,
  variant = 'input',
  size,
  fit = 'widest',
  disabled,
  name,
  required,
  className,
  contentClassName,
  triggerPrefix,
  open,
  onOpenChange,
  ...trigger
}: SelectProps<V>) {
  const selected = options.find((o) => o.value === value);
  const shown = (
    <>
      {triggerPrefix}
      <SelectValue placeholder={placeholder}>{selected ? selected.label : placeholder}</SelectValue>
    </>
  );
  const rootValue = value === '' ? (options.some((o) => o.value === '') ? EMPTY_SELECT_VALUE : '') : value;
  return (
    <SelectRoot
      value={rootValue}
      onValueChange={(v) => onValueChange(fromSelectValue(v) as V)}
      disabled={disabled}
      name={name}
      required={required}
      open={open}
      onOpenChange={onOpenChange}
    >
      <SelectTrigger variant={variant} size={size} className={className} {...trigger}>
        {fit === 'widest' && variant !== 'link' ? (
          <span className="grid text-left">
            {placeholder !== undefined && (
              <SizingLabel>
                {triggerPrefix}
                {placeholder}
              </SizingLabel>
            )}
            {options.map((o) => (
              <SizingLabel key={o.value}>
                {triggerPrefix}
                {o.label}
              </SizingLabel>
            ))}
            <span className="col-start-1 row-start-1 min-w-0 truncate">{shown}</span>
          </span>
        ) : (
          shown
        )}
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
