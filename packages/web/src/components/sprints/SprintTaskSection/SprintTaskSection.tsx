import type { TaskCard } from '@awm/shared';
import { type ReactNode, useId } from 'react';
import { Loading } from '@/components/common/Loading';
import { SprintTaskRow } from '@/components/sprints/SprintTaskRow';
import { cardVariants } from '@/components/ui/Card';
import { cn } from '@/lib/utils';

export interface SprintTaskSectionProps {
  title: string;
  tasks: readonly TaskCard[];
  emptyText: string;
  footer?: ReactNode;
  loading?: boolean;
  headingId?: string;
}

/** A card of the active sprint's tasks ("Planned 4" / "Completed 9"): count next to the title, rows, optional footer. */
export function SprintTaskSection({
  title,
  tasks,
  emptyText,
  footer,
  loading = false,
  headingId,
}: SprintTaskSectionProps) {
  const generated = useId();
  const hId = headingId ?? generated;
  return (
    <section aria-labelledby={hId} className={cn(cardVariants(), 'flex flex-col gap-1 px-5 py-4')}>
      <h2 id={hId} className="text-base font-semibold">
        {title} <span className="font-mono text-[11px] font-normal text-muted">{tasks.length}</span>
      </h2>
      {loading ? (
        <Loading />
      ) : tasks.length === 0 ? (
        <p className="py-2 text-[13px] text-muted">{emptyText}</p>
      ) : (
        <ul className="divide-y divide-divider">
          {tasks.map((t) => (
            <SprintTaskRow key={t.id} task={t} />
          ))}
        </ul>
      )}
      {footer && <div className="flex flex-wrap items-center gap-2 pt-2 text-xs text-muted">{footer}</div>}
    </section>
  );
}
