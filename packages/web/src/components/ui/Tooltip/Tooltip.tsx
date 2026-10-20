import { Tooltip as TooltipPrimitive } from 'radix-ui';
import type { ComponentProps, FocusEvent, ReactElement, ReactNode } from 'react';
import { createContext, isValidElement, useContext, useRef } from 'react';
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
export function TooltipContent({
  className,
  sideOffset = 4,
  children,
  ...props
}: ComponentProps<typeof TooltipPrimitive.Content>) {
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

/** Keys that move the focus themselves: Tab, the arrows of roving-focus groups (Tabs, ToggleGroup), Home / End. */
const FOCUS_NAV_KEYS = new Set(['Tab', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Home', 'End']);
let focusNavKeyAt = Number.NEGATIVE_INFINITY;
if (typeof document !== 'undefined') {
  const onKeyDown = (e: KeyboardEvent) => {
    if (FOCUS_NAV_KEYS.has(e.key)) focusNavKeyAt = Date.now();
  };
  document.addEventListener('keydown', onKeyDown, true);
}

/**
 * Whether a focus right now comes from keyboard navigation (a focus-moving key was pressed within the last 500 ms)
 * rather than from code: Radix FocusScope focusing the first control of a dialog / sheet, `autoFocus`, or a
 * focus restored on close.
 */
export function isKeyboardNavFocus(now: number = Date.now(), lastNavKeyAt: number = focusNavKeyAt): boolean {
  return now - lastNavKeyAt < 500;
}

/**
 * A tooltip opens on keyboard navigation and hover only. Radix opens it on every non-pointer focus, so a dialog
 * whose first control has a `Tip` opened that tooltip on open and the first Esc closed only the tooltip.
 */
function skipProgrammaticFocus(e: FocusEvent) {
  if (!isKeyboardNavFocus()) e.preventDefault();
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
  /**
   * Keep the bubble open when the trigger is clicked (Radix closes it on pointerdown and click), so a label that
   * changes on click (e.g. "Copy link" -> "Copied") is seen. Prevents the default of the trigger's pointerdown/click.
   */
  keepOpenOnClick?: boolean;
}

const preventDefault = (e: { preventDefault(): void }) => e.preventDefault();

/**
 * The replacement for `title=` (D-12): `<Tip content="...">{trigger}</Tip>`. String content is also written to
 * `data-tip` on the trigger so static-markup tests can assert it (the bubble itself is portalled and never in
 * static markup). Give icon-only / non-interactive triggers their own `aria-label`: a tooltip is not a name.
 */
export function Tip({ content, children, side = 'top', wrap = false, keepOpenOnClick = false }: TipProps) {
  const triggerRef = useRef<HTMLButtonElement>(null);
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
      <TooltipTrigger
        asChild
        onFocus={skipProgrammaticFocus}
        {...(wrap ? {} : { 'data-tip': dataTip })}
        {...(keepOpenOnClick ? { ref: triggerRef, onPointerDown: preventDefault, onClick: preventDefault } : {})}
      >
        {trigger}
      </TooltipTrigger>
      <TooltipContent
        side={side}
        // The trigger is outside the bubble: a click on it would otherwise dismiss it as an outside pointerdown.
        onPointerDownOutside={
          keepOpenOnClick
            ? (e) => {
                if (triggerRef.current?.contains(e.target as Node)) e.preventDefault();
              }
            : undefined
        }
      >
        {content}
      </TooltipContent>
    </Tooltip>
  );
}
