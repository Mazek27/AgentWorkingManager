import type { ReactNode } from 'react';
import { clsx } from 'clsx';
import type { BadgeTone } from '@/lib/tones';
import { badgeVariants } from '@/components/ui/Badge';
import { Tip } from '@/components/ui/Tooltip';

/**
 * @deprecated Transitional shim (D-5): the old `Chip` props on the Badge look. Use `Badge` (`tip` instead of
 * `title`); WCR-11 deletes this file.
 *
 * Classes are joined without tailwind-merge, exactly as before, so a `className` that conflicts with the base
 * keeps today's (CSS-order) result: e.g. QuestionsBanner's `px-2.5 py-0.5` renders as `px-2.5 py-px`. `Badge` merges
 * with `cn()`, so such overrides take effect there: check the look when migrating.
 */
export function Chip({
  tone = 'neutral',
  semantic = false,
  mono = false,
  title,
  className,
  children,
}: {
  tone?: BadgeTone;
  semantic?: boolean;
  mono?: boolean;
  title?: string;
  className?: string;
  children: ReactNode;
}) {
  return (
    <Tip content={title}>
      <span className={clsx(badgeVariants({ tone, semantic, mono }), className)}>{children}</span>
    </Tip>
  );
}
