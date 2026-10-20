import type { ReactNode } from 'react';
import { useId } from 'react';
import { cardVariants } from '@/components/ui/Card';
import { cn } from '@/lib/utils';

export type SectionCardPadding = 'none' | 'sm' | 'md' | 'lg';

const PADDING: Record<SectionCardPadding, string> = {
  none: 'overflow-hidden',
  sm: 'px-[18px] py-[14px]',
  md: 'p-[18px]',
  lg: 'p-5',
};

/**
 * White section card (`padding 20px; radius 12px; gap 12px`; `padding="md"` = 18px, metrics cards; `"sm"` = 14px / 18px; `"none"` = the
 * heading keeps the 20px padding with title + intro stacked on the left and the action centred on the right, the body is full-bleed, e.g. list rows with their own hairlines): heading row
 * with an optional action on the right, an optional intro line, then the body. `id` is the anchor a hash link
 * scrolls to (`scroll-mt` keeps the heading clear of the top edge); the `h2` id is `h-<id>`, or `headingId`, or a
 * generated one.
 */
export function SectionCard({
  id,
  title,
  headingId,
  action,
  meta,
  intro,
  padding = 'lg',
  className,
  children,
}: {
  id?: string;
  title: ReactNode;
  headingId?: string;
  action?: ReactNode;
  /** Small inline content right after the title (e.g. a mono count), baseline-aligned. */
  meta?: ReactNode;
  intro?: ReactNode;
  padding?: SectionCardPadding;
  className?: string;
  children?: ReactNode;
}) {
  const generated = useId();
  const hId = headingId ?? (id ? `h-${id}` : generated);
  const titleEl = (
    <h2 id={hId} className="text-base font-semibold">
      {title}
    </h2>
  );
  const titleGroup = meta ? (
    <div className="flex min-w-0 items-baseline gap-2.5">
      {titleEl}
      {meta}
    </div>
  ) : (
    titleEl
  );
  const headRow = (
    <div className="flex flex-wrap items-baseline justify-between gap-3">
      {titleGroup}
      {action}
    </div>
  );
  const introEl = intro && <p className="text-[13px] text-muted">{intro}</p>;
  return (
    <section
      id={id}
      aria-labelledby={hId}
      className={cn(cardVariants(), 'flex scroll-mt-5 flex-col gap-3', PADDING[padding], className)}
    >
      {padding === 'none' ? (
        <div className="flex flex-wrap items-center justify-between gap-3 px-5 pt-5">
          <div className="flex min-w-0 flex-col gap-0.5">
            {titleGroup}
            {introEl}
          </div>
          {action}
        </div>
      ) : (
        <>
          {headRow}
          {introEl}
        </>
      )}
      {children}
    </section>
  );
}
