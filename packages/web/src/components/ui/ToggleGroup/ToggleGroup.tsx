import { ToggleGroup as ToggleGroupPrimitive } from 'radix-ui';
import type { ComponentProps, ReactNode } from 'react';
import { createContext, useContext } from 'react';
import { toggleVariants } from '@/components/ui/Toggle';
import { cn } from '@/lib/utils';

export type ToggleGroupVariant = 'segment' | 'chip';

const GROUP: Record<ToggleGroupVariant, string> = {
  /** MarkdownToggle: joined segments in a hairline box. */
  segment: 'inline-flex shrink-0 overflow-hidden rounded border border-line',
  /** Webhook status chips. */
  chip: 'flex flex-wrap gap-2',
};

export function toggleGroupItemVariants(opts: {
  variant?: ToggleGroupVariant;
  on: boolean;
  className?: string;
}): string {
  if ((opts.variant ?? 'segment') === 'chip')
    return toggleVariants({ variant: 'chip', pressed: opts.on, className: opts.className });
  return cn(
    'px-1.5 py-0.5 text-xs',
    opts.on ? 'bg-surface-muted font-medium text-fg' : 'text-muted hover:bg-chip',
    opts.className,
  );
}

const Ctx = createContext<{ variant: ToggleGroupVariant; isOn: (v: string) => boolean }>({
  variant: 'segment',
  isOn: () => false,
});

interface CommonProps {
  variant?: ToggleGroupVariant;
  className?: string;
  'aria-label'?: string;
  disabled?: boolean;
  children: ReactNode;
}

export type ToggleGroupProps =
  | (CommonProps & { type: 'single'; value: string; onValueChange: (value: string) => void })
  | (CommonProps & { type: 'multiple'; value: string[]; onValueChange: (value: string[]) => void });

/**
 * Controlled Radix ToggleGroup. `single`: items are `role="radio"` with `aria-checked`; clicking the active item
 * again keeps it (the empty value Radix emits is ignored). `multiple`: items are toggles (`aria-pressed`).
 */
export function ToggleGroup(props: ToggleGroupProps) {
  const { variant = 'segment', className, children, ...rest } = props;
  const cls = cn(GROUP[variant], className);
  if (rest.type === 'single') {
    const { value, onValueChange, type, ...aria } = rest;
    return (
      <Ctx.Provider value={{ variant, isOn: (v) => v === value }}>
        <ToggleGroupPrimitive.Root
          type={type}
          value={value}
          onValueChange={(v) => {
            if (v !== '') onValueChange(v);
          }}
          className={cls}
          {...aria}
        >
          {children}
        </ToggleGroupPrimitive.Root>
      </Ctx.Provider>
    );
  }
  const { value, onValueChange, type, ...aria } = rest;
  return (
    <Ctx.Provider value={{ variant, isOn: (v) => value.includes(v) }}>
      <ToggleGroupPrimitive.Root type={type} value={value} onValueChange={onValueChange} className={cls} {...aria}>
        {children}
      </ToggleGroupPrimitive.Root>
    </Ctx.Provider>
  );
}

export function ToggleGroupItem({ value, className, ...props }: ComponentProps<typeof ToggleGroupPrimitive.Item>) {
  const { variant, isOn } = useContext(Ctx);
  return (
    <ToggleGroupPrimitive.Item
      value={value}
      className={toggleGroupItemVariants({ variant, on: isOn(value), className })}
      {...props}
    />
  );
}
