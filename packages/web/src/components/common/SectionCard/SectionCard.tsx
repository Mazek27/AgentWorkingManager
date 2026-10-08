import type { ReactNode } from 'react';
import { card } from '@/lib/ui';

/**
 * One white section of the Settings tab (`padding 20px; radius 12px; gap 12px`): heading row with an optional
 * action on the right, an optional intro line, then the body. `id` is the anchor the SettingsNav links to;
 * `scroll-mt` keeps the heading clear of the top edge when a hash link scrolls to it.
 */
export function SectionCard({
  id,
  title,
  action,
  intro,
  className = '',
  children,
}: {
  id: string;
  title: string;
  action?: ReactNode;
  intro?: ReactNode;
  className?: string;
  children?: ReactNode;
}) {
  return (
    <section id={id} aria-labelledby={`h-${id}`} className={`${card} flex scroll-mt-5 flex-col gap-3 p-5 ${className}`}>
      <div className="flex flex-wrap items-baseline justify-between gap-3">
        <h2 id={`h-${id}`} className="text-base font-semibold">
          {title}
        </h2>
        {action}
      </div>
      {intro && <p className="text-[13px] text-muted">{intro}</p>}
      {children}
    </section>
  );
}

/** Transitional alias (the Settings sections still use this name; removed in WCR-8). */
export const SettingsSection = SectionCard;
