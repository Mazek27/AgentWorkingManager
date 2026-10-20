import { Collapsible as CollapsiblePrimitive } from 'radix-ui';
import type { ComponentProps } from 'react';
import { Icon } from '@/components/ui/Icon';
import { cn } from '@/lib/utils';

/** Disclosure root (replaces native `<details>`): `open` / `defaultOpen` / `onOpenChange` pass through. */
export function Collapsible({ className, ...props }: ComponentProps<typeof CollapsiblePrimitive.Root>) {
  return <CollapsiblePrimitive.Root data-slot="collapsible" className={className} {...props} />;
}

/** The toggle button; a chevron rotates on `data-state=open`. */
export function CollapsibleTrigger({
  className,
  children,
  ...props
}: ComponentProps<typeof CollapsiblePrimitive.Trigger>) {
  return (
    <CollapsiblePrimitive.Trigger
      data-slot="collapsible-trigger"
      className={cn(
        'group inline-flex cursor-pointer items-center gap-1 rounded-seg text-left text-[13px] font-semibold focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent',
        className,
      )}
      {...props}
    >
      {children}
      <Icon
        name="chevron-down"
        className="size-3.5 shrink-0 text-muted transition-transform group-data-[state=open]:rotate-180"
      />
    </CollapsiblePrimitive.Trigger>
  );
}

/** Collapsible panel. Pass `forceMount` to keep it in the markup while closed (add `data-[state=closed]:hidden`). */
export function CollapsibleContent({ className, ...props }: ComponentProps<typeof CollapsiblePrimitive.Content>) {
  return <CollapsiblePrimitive.Content data-slot="collapsible-content" className={className} {...props} />;
}
