import type { TaskCard } from '@awm/shared';
import { useDroppable } from '@dnd-kit/core';
import type { ReactNode } from 'react';
import { Button } from '@/components/ui/Button';
import type { PlanningPanelId } from '@/lib/sprints/planning';
import { cn } from '@/lib/utils';
import { PlanningRow } from './PlanningRow';

export interface PlanningPanelProps {
  id: PlanningPanelId;
  title: ReactNode;
  /** Controls above the list (search box, sprint select). */
  controls?: ReactNode;
  /** The count / estimate line under the title. */
  summary: ReactNode;
  tasks: readonly TaskCard[];
  loading: boolean;
  emptyText: string;
  selected: ReadonlySet<string>;
  onToggle: (id: string) => void;
  onMove: (id: string) => void;
  /** "Add selected" / "Remove selected". */
  bulkLabel: string;
  /** How many selected tasks the bulk button acts on; 0 disables it. */
  bulkCount: number;
  onBulk: () => void;
  /** No target sprint: adding is not possible. */
  disabled?: boolean;
  footer?: ReactNode;
}

/** One planning panel: a drop zone (dnd-kit `useDroppable`) with header, rows and the bulk button. */
export function PlanningPanel({
  id,
  title,
  controls,
  summary,
  tasks,
  loading,
  emptyText,
  selected,
  onToggle,
  onMove,
  bulkLabel,
  bulkCount,
  onBulk,
  disabled,
  footer,
}: PlanningPanelProps) {
  const { setNodeRef, isOver } = useDroppable({ id });
  return (
    <section
      ref={setNodeRef}
      aria-labelledby={`h-plan-${id}`}
      className={cn(
        'flex min-w-0 flex-col gap-3 rounded-card border bg-surface p-4',
        isOver ? 'border-accent' : 'border-line',
      )}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 id={`h-plan-${id}`} className="text-[15px] font-semibold">
          {title}
        </h2>
        <Button size="xs" disabled={bulkCount === 0 || disabled} onClick={onBulk}>
          {bulkLabel} ({bulkCount})
        </Button>
      </div>
      {controls}
      <p className="text-xs text-muted">{summary}</p>
      {loading ? (
        <p className="text-sm text-muted">Loading tasks...</p>
      ) : tasks.length === 0 ? (
        <p className="rounded-ctl border border-dashed border-dot-idle px-3 py-6 text-center text-sm text-muted">
          {emptyText}
        </p>
      ) : (
        <ul className="divide-y divide-line overflow-hidden rounded-ctl border border-line">
          {tasks.map((t) => (
            <PlanningRow
              key={t.id}
              task={t}
              panel={id}
              selected={selected.has(t.id)}
              onToggle={() => onToggle(t.id)}
              onMove={() => onMove(t.id)}
              disabled={disabled}
            />
          ))}
        </ul>
      )}
      {footer}
    </section>
  );
}
