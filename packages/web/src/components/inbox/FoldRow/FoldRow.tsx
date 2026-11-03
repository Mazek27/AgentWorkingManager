import type { ReactNode } from 'react';
import { COLLAPSE_MS, MOTION_EASING } from '@/lib/motion';
import { cn } from '@/lib/utils';

/**
 * Wrapper of an Inbox row that can fold away (grid 0fr, opacity 0). `gone` sets `data-gone` and `inert` (no focus,
 * no clicks); `reduced` skips the transition.
 */
export function FoldRow({
  gone,
  reduced,
  className,
  children,
}: {
  gone: boolean;
  reduced: boolean;
  className?: string;
  children: ReactNode;
}) {
  return (
    <div
      data-gone={gone ? 'true' : undefined}
      inert={gone}
      style={reduced ? undefined : { transitionDuration: `${COLLAPSE_MS}ms`, transitionTimingFunction: MOTION_EASING }}
      className={cn(
        'grid transition-[grid-template-rows,opacity]',
        gone ? 'grid-rows-[0fr] opacity-0' : 'grid-rows-[1fr] opacity-100',
        className,
      )}
    >
      <div className="min-h-0 overflow-hidden">{children}</div>
    </div>
  );
}
