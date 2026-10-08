import { Link } from 'react-router';
import { PROJECT_TABS, projectTabHref, type ProjectTab } from '../../lib/nav';

const tabClass = (active: boolean) =>
  `-mb-px whitespace-nowrap border-b-2 py-2.5 text-sm transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent ${
    active ? 'border-fg font-semibold text-fg' : 'border-transparent text-muted hover:text-fg'
  }`;

/**
 * Board · List · Timeline · Metrics · Notes · Settings (spec 2.3) with the right-hand slot that pages fill via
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
      <div role="tablist" aria-label="Project sections" className="flex max-w-full gap-5 overflow-x-auto">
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
      <div ref={slotRef} className="flex items-center gap-2 empty:hidden pb-2" />
    </div>
  );
}
