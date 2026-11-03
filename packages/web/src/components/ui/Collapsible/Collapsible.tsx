import { Collapsible as CollapsiblePrimitive } from 'radix-ui';
import { type ComponentProps, createContext, type ReactNode, useContext, useState } from 'react';
import { Icon } from '@/components/ui/Icon';
import { useReducedMotion } from '@/hooks/useReducedMotion';
import { COLLAPSE_MS, MOTION_EASING } from '@/lib/motion';
import { cn } from '@/lib/utils';

const OpenContext = createContext(false);

/** Disclosure root (replaces native `<details>`): `open` / `defaultOpen` / `onOpenChange` pass through. */
export function Collapsible({
  className,
  open: openProp,
  defaultOpen,
  onOpenChange,
  ...props
}: ComponentProps<typeof CollapsiblePrimitive.Root>) {
  const [inner, setInner] = useState(defaultOpen ?? false);
  const open = openProp ?? inner;
  return (
    <OpenContext.Provider value={open}>
      <CollapsiblePrimitive.Root
        data-slot="collapsible"
        className={className}
        open={open}
        onOpenChange={(next) => {
          setInner(next);
          onOpenChange?.(next);
        }}
        {...props}
      />
    </OpenContext.Provider>
  );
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

/**
 * Collapsible panel. Pass `forceMount` to keep it in the markup while closed (add `data-[state=closed]:hidden`).
 * `animated` instead keeps the body mounted and animates it: a `grid-template-rows: 0fr -> 1fr` wrapper (380 ms,
 * affectUI easing) around an `overflow-hidden` child, `inert` while closed; no transition under reduced motion.
 * `className` then styles the inner body (padding and margins are safe: the clip layer sits outside it).
 */
export function CollapsibleContent({
  className,
  animated,
  children,
  ...props
}: ComponentProps<typeof CollapsiblePrimitive.Content> & { animated?: boolean }) {
  const reduced = useReducedMotion();
  const open = useContext(OpenContext);
  if (!animated) {
    return (
      <CollapsiblePrimitive.Content data-slot="collapsible-content" className={className} {...props}>
        {children}
      </CollapsiblePrimitive.Content>
    );
  }
  return (
    <CollapsiblePrimitive.Content
      {...props}
      forceMount
      data-slot="collapsible-content"
      className={cn(
        'grid grid-rows-[1fr] data-[state=closed]:grid-rows-[0fr]',
        !reduced && 'transition-[grid-template-rows]',
      )}
      style={
        reduced
          ? { gridTemplateRows: open ? '1fr' : '0fr' }
          : {
              gridTemplateRows: open ? '1fr' : '0fr',
              transitionDuration: `${COLLAPSE_MS}ms`,
              transitionTimingFunction: MOTION_EASING,
            }
      }
    >
      <AnimatedBody inert={!open}>
        <div className={className}>{children}</div>
      </AnimatedBody>
    </CollapsiblePrimitive.Content>
  );
}

/** Clip layer; `inert` (closed) removes the hidden body from focus order and the accessibility tree. */
function AnimatedBody({ children, inert }: { children: ReactNode; inert: boolean }) {
  return (
    <div className="min-h-0 overflow-hidden" inert={inert}>
      {children}
    </div>
  );
}
