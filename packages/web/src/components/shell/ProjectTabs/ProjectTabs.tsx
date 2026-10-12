import { Link } from 'react-router';
import { tabsListVariants, tabsTriggerVariants } from '@/components/ui/Tabs';
import { PROJECT_TABS, projectTabHref, type ProjectTab } from '@/lib/nav/nav';

/**
 * Board · List · Milestones · Timeline · Metrics · Notes · Settings (spec 2.3) with the right-hand slot that pages fill via
 * `TabBarSlot`. `active` is null on pages without a tab (the slot is then still rendered but empty).
 */
export function ProjectTabs({
  projectId,
  active,
  slotRef,
}: {
  projectId: string;
  active: ProjectTab | null;
  slotRef?: (el: HTMLDivElement | null) => void;
}) {
  return (
    <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 border-b border-line">
      {/* The list overlaps the bar's border by 1px so the active underline sits on it; overflow-y is clipped so a
          classic scrollbar never appears next to the tabs (overflow-x alone would make the y axis auto too). */}
      <div role="tablist" aria-label="Project sections" className={tabsListVariants({ variant: 'underline' })}>
        {PROJECT_TABS.map((t) => (
          <Link
            key={t.id}
            to={projectTabHref(projectId, t.id)}
            role="tab"
            aria-selected={active === t.id}
            aria-current={active === t.id ? 'page' : undefined}
            className={tabsTriggerVariants({ variant: 'underline', active: active === t.id })}
          >
            {t.label}
          </Link>
        ))}
      </div>
      <div ref={slotRef} className="flex max-w-full flex-wrap items-center gap-2 pb-2 empty:hidden" />
    </div>
  );
}
