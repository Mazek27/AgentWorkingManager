import { createContext, isValidElement, useContext } from 'react';
import type { ComponentProps, ReactElement, ReactNode } from 'react';
import { Tooltip as TooltipPrimitive } from 'radix-ui';
import { cn } from '@/lib/utils';

/** App-wide tooltip timing (spec 8.1): open after 500 ms, then 200 ms skip window between neighbours. */
export const TOOLTIP_DELAY = 500;
export const TOOLTIP_SKIP_DELAY = 200;

/** Set by `TooltipProvider`, so a `Tooltip` rendered without one (an isolated test) brings its own. */
const HasProvider = createContext(false);

/** Root provider (App.tsx, `renderStatic`): shared delays for every tooltip below it. */
export function TooltipProvider({
  delayDuration = TOOLTIP_DELAY,
  skipDelayDuration = TOOLTIP_SKIP_DELAY,
  ...props
}: ComponentProps<typeof TooltipPrimitive.Provider>) {
  return (
    <HasProvider.Provider value={true}>
      <TooltipPrimitive.Provider delayDuration={delayDuration} skipDelayDuration={skipDelayDuration} {...props} />
    </HasProvider.Provider>
  );
}

/** Radix Tooltip root; falls back to a local provider (same delays) when no `TooltipProvider` is above it. */
export function Tooltip(props: ComponentProps<typeof TooltipPrimitive.Root>) {
  const hasProvider = useContext(HasProvider);
  const root = <TooltipPrimitive.Root {...props} />;
  return hasProvider ? root : <TooltipProvider>{root}</TooltipProvider>;
}

export const TooltipTrigger = TooltipPrimitive.Trigger;

/** Ink bubble (`bg-primary-btn`), 12px, max 20rem, keeps line breaks of the text. */
export function TooltipContent({ className, sideOffset = 4, children, ...props }: ComponentProps<typeof TooltipPrimitive.Content>) {
  return (
    <TooltipPrimitive.Portal>
      <TooltipPrimitive.Content
        sideOffset={sideOffset}
        className={cn(
          'z-50 max-w-xs whitespace-pre-line rounded-ctl bg-primary-btn px-2 py-1 text-xs text-primary-btn-fg shadow-md',
          className,
        )}
        {...props}
      >
        {children}
      </TooltipPrimitive.Content>
    </TooltipPrimitive.Portal>
  );
}

export interface TipProps {
  /** Tooltip text (or node). Empty / undefined renders `children` unchanged. */
  content: ReactNode;
  /** One element that accepts props and a ref (it becomes the trigger via `asChild`). */
  children: ReactElement;
  side?: 'top' | 'right' | 'bottom' | 'left';
  /**
   * Wrap the child in a focusable `<span class="inline-flex">`: needed for triggers that can be **disabled**
   * (a disabled button receives no pointer events, so the tooltip would never open).
   */
  wrap?: boolean;
}

/**
 * The replacement for `title=` (D-12): `<Tip content="...">{trigger}</Tip>`. String content is also written to
 * `data-tip` on the trigger so static-markup tests can assert it (the bubble itself is portalled and never in
 * static markup). Give icon-only / non-interactive triggers their own `aria-label`: a tooltip is not a name.
 */
export function Tip({ content, children, side = 'top', wrap = false }: TipProps) {
  if (content === undefined || content === null || content === false || content === '') return children;
  const dataTip = typeof content === 'string' || typeof content === 'number' ? String(content) : undefined;
  const trigger = wrap ? (
    <span tabIndex={0} className="inline-flex" data-tip={dataTip}>
      {children}
    </span>
  ) : isValidElement(children) ? (
    children
  ) : (
    <span>{children}</span>
  );
  return (
    <Tooltip>
      <TooltipTrigger asChild {...(wrap ? {} : { 'data-tip': dataTip })}>
        {trigger}
      </TooltipTrigger>
      <TooltipContent side={side}>{content}</TooltipContent>
    </Tooltip>
  );
}
