import type { OverviewGroup, OverviewTask } from '@awm/shared';
import { cardVariants } from '@/components/ui/Card';
import { OverviewTaskRow, type RowQuestion } from '@/components/overview/OverviewTaskRow';
import { overviewGroupLabel } from '@/lib/projects/overview';

/** Section anchors: the stat tiles link to `#blocked` / `#progress`. */
export const GROUP_ANCHORS: Record<OverviewGroup, string> = {
  needs_input: 'needs-input',
  in_review: 'in-review',
  blocked: 'blocked',
  in_progress: 'progress',
};

/** 16px / 600 group headings: purple for "Needs input", the default foreground for the rest (V01). */
const HEADING_CLASSES: Record<OverviewGroup, string> = {
  needs_input: 'text-purple-text',
  in_review: '',
  blocked: '',
  in_progress: '',
};

/**
 * One Overview section: "Needs input · N" heading over a white list container of `OverviewTaskRow`s divided by hairlines.
 * Renders nothing for an empty group.
 */
export function OverviewTaskList({
  group,
  tasks,
  questions,
  now,
}: {
  group: OverviewGroup;
  tasks: readonly OverviewTask[];
  /** Newest open question per task id (the needs-input chip links to it). */
  questions?: ReadonlyMap<string, RowQuestion>;
  now: number;
}) {
  if (tasks.length === 0) return null;
  const id = GROUP_ANCHORS[group];
  return (
    <section id={id} aria-labelledby={`overview-${id}`} className="flex scroll-mt-4 flex-col gap-2">
      <h2 id={`overview-${id}`} className={`text-base font-semibold ${HEADING_CLASSES[group]}`}>
        {overviewGroupLabel(group)} · {tasks.length}
      </h2>
      <ul className={cardVariants({ className: 'divide-y divide-divider overflow-hidden' })}>
        {tasks.map((t) => {
          const q = group === 'needs_input' ? (questions?.get(t.id) ?? null) : null;
          return <OverviewTaskRow key={t.id} task={t} group={group} question={q} now={now} />;
        })}
      </ul>
    </section>
  );
}
