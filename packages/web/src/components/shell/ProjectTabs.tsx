import { Link } from 'react-router';
import { PROJECT_TABS, projectTabHref, type ProjectTab } from '../../lib/nav';

const tabClass = (active: boolean) =>
  `whitespace-nowrap border-b-2 py-2.5 text-sm transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent ${
    active ? 'border-fg font-semibold text-fg' : 'border-transparent text-muted hover:text-fg'
  }`;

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
      <div role="tablist" aria-label="Project sections" className="-mb-px flex max-w-full gap-5 overflow-x-auto overflow-y-hidden">
        {PROJECT_TABS.map((t) => (
          <Link
            key={t.id}
            to={projectTabHref(projectId, t.id)}
            role="tab"
            aria-selected={active === t.id}
            aria-current={active === t.id ? 'page' : undefined}
            className={tabClass(active === t.id)}
          >
            {t.label}
          </Link>
        ))}
      </div>
      <div ref={slotRef} className="flex max-w-full flex-wrap items-center gap-2 pb-2 empty:hidden" />
    </div>
  );
}
