import type { CSSProperties, ReactNode } from 'react';
import { cn } from '@/lib/utils';

const px = (v: number | string | undefined): string | undefined => (typeof v === 'number' ? `${v}px` : v);

/**
 * Loading placeholder shaped like the content. Every skeleton and `ShimmerText` shares one light sweep (a single
 * animated custom property on :root, see motion.css), so siblings sweep together; it is static under reduced motion.
 * Decorative: `aria-hidden`.
 */
export function Skeleton({
  width,
  height = 14,
  radius = 6,
  circle = false,
  className,
  style,
}: {
  /** Number = px, string = any CSS length; default: the full width (a circle: its height). */
  width?: number | string;
  height?: number | string;
  radius?: number | string;
  circle?: boolean;
  className?: string;
  style?: CSSProperties;
}) {
  return (
    <span
      aria-hidden="true"
      data-skeleton=""
      className={cn('awm-shimmer block shrink-0 bg-chip', className)}
      style={{
        width: px(width ?? (circle ? height : '100%')),
        height: px(height),
        borderRadius: circle ? '9999px' : px(radius),
        ...style,
      }}
    />
  );
}

/** Text with the shared light sweep running through its letters (a "busy" label). */
export function ShimmerText({ children, className }: { children: ReactNode; className?: string }) {
  return (
    <span data-shimmer-text="" className={cn('awm-shimmer-text', className)}>
      {children}
    </span>
  );
}
