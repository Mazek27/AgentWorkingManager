import { useId } from 'react';
import type { ReactNode } from 'react';
import { cn } from '@/lib/utils';
import { cardVariants } from '@/components/ui/Card';

export type SectionCardPadding = 'md' | 'lg';

const PADDING: Record<SectionCardPadding, string> = { md: 'p-[18px]', lg: 'p-5' };

/**
 * White section card (`padding 20px; radius 12px; gap 12px`; `padding="md"` = 18px, metrics cards): heading row
 * with an optional action on the right, an optional intro line, then the body. `id` is the anchor a hash link
 * scrolls to (`scroll-mt` keeps the heading clear of the top edge); the `h2` id is `h-<id>`, or `headingId`, or a
 * generated one.
 */
export function SectionCard({
  id,
  title,
  headingId,
  action,
  intro,
  padding = 'lg',
  className,
  children,
}: {
  id?: string;
  title: ReactNode;
  headingId?: string;
  action?: ReactNode;
  intro?: ReactNode;
  padding?: SectionCardPadding;
  className?: string;
  children?: ReactNode;
}) {
  const generated = useId();
  const hId = headingId ?? (id ? `h-${id}` : generated);
  return (
    <section id={id} aria-labelledby={hId} className={cn(cardVariants(), 'flex scroll-mt-5 flex-col gap-3', PADDING[padding], className)}>
      <div className="flex flex-wrap items-baseline justify-between gap-3">
        <h2 id={hId} className="text-base font-semibold">
          {title}
        </h2>
        {action}
      </div>
      {intro && <p className="text-[13px] text-muted">{intro}</p>}
      {children}
    </section>
  );
}

/** @deprecated Transitional alias (the Settings sections still use this name; WCR-8 removes it). */
export const SettingsSection = SectionCard;
