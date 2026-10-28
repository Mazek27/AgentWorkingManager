import { Link } from 'react-router';
import { Counter } from '@/components/ui/Counter';
import { tabsListVariants, tabsTriggerVariants } from '@/components/ui/Tabs';
import { countLabel } from '@/lib/format/text';
import { PROJECT_TABS, type ProjectTab, projectTabHref } from '@/lib/nav/nav';

/**
 * Board · List · Milestones · Timeline · Metrics · Notes · Features tips · Settings (spec 2.3) with two slots that pages fill via
 * `TabBarSlot`: the inline slot sits right of the tabs on the bordered tab row (Timeline range control; Metrics and
 * Sprints from xl), the below slot (default) wraps onto its own right-aligned line under it (Board toolbar). `active`
 * is null on pages without a tab (the slots are then still rendered but empty).
 */
export function ProjectTabs({
  projectId,
  active,
  slotRef,
  inlineSlotRef,
  orphanedCount = 0,
  atRiskMilestones = 0,
}: {
  projectId: string;
  active: ProjectTab | null;
  /** Orphaned tasks of the project (task index): the red Board counter, hidden at 0. */
  orphanedCount?: number;
  /** At-risk milestones of the project: the amber Milestones counter, hidden at 0. */
  atRiskMilestones?: number;
  slotRef?: (el: HTMLDivElement | null) => void;
  /** Slot on the tab row itself, right of the tabs. */
  inlineSlotRef?: (el: HTMLDivElement | null) => void;
}) {
  return (
    <div className="flex flex-col">
      {/* The tab row carries the border; the tablist keeps its -mb-px so the active underline sits on it and scrolls
          horizontally (overflow-y is clipped so a classic scrollbar never appears next to the tabs), while the inline
          slot stays shrink-0 on the right, lifted by pb-1 so it is centred on the row. Below md it moves onto its own
          right-aligned line above the tabs, so the tabs keep the full width and their underline stays on the border. */}
      <div className="flex items-end gap-x-4 border-b border-line max-md:flex-wrap">
        <div
          role="tablist"
          aria-label="Project sections"
          className={tabsListVariants({ variant: 'underline', className: 'min-w-0 flex-1' })}
        >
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
              {t.id === 'board' && orphanedCount > 0 && (
                <Counter
                  tone="red"
                  count={orphanedCount}
                  className="ml-1.5"
                  tip={countLabel(orphanedCount, 'orphaned task')}
                />
              )}
              {t.id === 'milestones' && atRiskMilestones > 0 && (
                <Counter
                  tone="amber"
                  count={atRiskMilestones}
                  className="ml-1.5"
                  tip={`${countLabel(atRiskMilestones, 'milestone')} at risk`}
                />
              )}
            </Link>
          ))}
        </div>
        <div
          ref={inlineSlotRef}
          className="ml-auto flex shrink-0 items-center gap-2 pb-1 empty:hidden max-md:order-first max-md:basis-full max-md:justify-end max-md:pb-2.5"
        />
      </div>
      <div ref={slotRef} className="flex max-w-full flex-wrap items-center justify-end gap-2 pt-2.5 empty:hidden" />
    </div>
  );
}
