import { type BoardGrouping, isFieldRef, type Priority } from '@awm/shared';
import type { ReactNode } from 'react';
import { LabelChip } from '@/components/labels/LabelChip';
import { PriorityBadge } from '@/components/tasks/PriorityBadge';
import { Button } from '@/components/ui/Button';
import { Icon } from '@/components/ui/Icon';
import { PRIORITY_STYLE } from '@/lib/tasks/priority';
import type { Lane } from '@/lib/tasks/swimlanes';
import { cn } from '@/lib/utils';

/** The grid of the board's status columns (shared by the header strip and every row, so columns line up). */
export const SWIMLANE_GRID =
  'grid items-start gap-3.5 [grid-template-columns:repeat(auto-fit,minmax(min(240px,100%),1fr))]';

/** DOM id of a row's cells (`aria-controls` of its chevron); lane keys only hold `[A-Za-z0-9.:_-]`. */
export const laneBodyId = (key: string) => `swimlane-${key.replace(/[^A-Za-z0-9_-]/g, '-')}`;

/**
 * The row's title: agent / milestone name, a priority chip, a label chip, a choice option chip (option colour),
 * `Yes` / `No` (plain text for the null lanes).
 */
function LaneTitle({ group, lane }: { group: BoardGrouping; lane: Lane }) {
  if (group === 'priority' && lane.value) {
    const style = PRIORITY_STYLE[lane.value as Priority];
    return (
      <span className="flex items-center gap-2">
        <PriorityBadge priority={lane.value as Priority} showNormal />
        {style.label}
      </span>
    );
  }
  if ((group === 'label' || isFieldRef(group)) && lane.value && lane.tone)
    return <LabelChip label={{ name: lane.title, color: lane.tone }} />;
  return <span className="truncate">{lane.title}</span>;
}

/**
 * One swimlane row: a header (chevron button that collapses the row, the lane title, the task count, `n+` while a column has
 * more pages and the count is not exact, i.e. not taken from the task index) and the row's cells in the board grid. Collapsed = header only.
 */
export function SwimlaneRow({
  group,
  lane,
  partial,
  collapsed,
  onToggle,
  children,
}: {
  group: BoardGrouping;
  lane: Lane;
  /** Some visible column has more pages: a count that is not `lane.exact` is a lower bound. */
  partial: boolean;
  collapsed: boolean;
  onToggle: () => void;
  /** The cells (one per visible status). */
  children: ReactNode;
}) {
  const count = `${lane.count}${partial && !lane.exact ? '+' : ''}`;
  const bodyId = laneBodyId(lane.key);
  return (
    <section
      aria-label={`${lane.title} (${count})`}
      data-lane-row={lane.key}
      className="flex flex-col gap-2 border-t border-line pt-2"
    >
      <header className="flex items-center gap-2">
        <Button
          variant="icon"
          className="size-10 md:size-7"
          aria-expanded={!collapsed}
          aria-controls={bodyId}
          aria-label={`${collapsed ? 'Expand' : 'Collapse'} ${lane.title}`}
          onClick={onToggle}
        >
          <Icon name="chevron-down" className={cn('transition-transform', collapsed && '-rotate-90')} />
        </Button>
        <span className="flex min-w-0 items-center gap-2 text-sm font-semibold">
          <LaneTitle group={group} lane={lane} />
        </span>
        <span className="font-mono text-[11px] text-muted tabular-nums">{count}</span>
      </header>
      <div id={bodyId} hidden={collapsed} className={collapsed ? undefined : SWIMLANE_GRID}>
        {!collapsed && children}
      </div>
    </section>
  );
}
