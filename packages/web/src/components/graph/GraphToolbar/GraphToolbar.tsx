import type { Milestone } from '@awm/shared';
import { GraphLegend } from '@/components/graph/GraphLegend';
import { Select } from '@/components/ui/Select';
import { Toggle } from '@/components/ui/Toggle';

export interface GraphToolbarProps {
  milestones: ReadonlyArray<Pick<Milestone, 'id' | 'name'>>;
  /** `''` = all tasks, `none` = tasks without a milestone, else a milestone id. */
  milestone: string;
  onMilestoneChange: (milestone: string) => void;
  showDone: boolean;
  onShowDoneChange: (showDone: boolean) => void;
  /** Whether relation edges are drawn (the `rel` param; default on). */
  showRelations?: boolean;
  onShowRelationsChange?: (showRelations: boolean) => void;
  /** The project has relations: shows the "Show relations" toggle and the legend line. */
  hasRelations?: boolean;
  counts: { tasks: number; dependencies: number; unlinked: number };
}

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/**
 * The Graph tab's controls: milestone filter (All / No milestone / each), "Show done" (off by default), the counts
 * and the legend below them.
 */
export function GraphToolbar({ milestones, milestone, onMilestoneChange, showDone, onShowDoneChange, showRelations = true, onShowRelationsChange, hasRelations = false, counts }: GraphToolbarProps) {
  const options = [
    { value: '', label: 'Milestone: all' },
    { value: 'none', label: 'Milestone: none' },
    ...milestones.map((m) => ({ value: m.id, label: `Milestone: ${m.name}` })),
  ];
  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center gap-2">
        <Select aria-label="Milestone" variant="button" value={milestone} onValueChange={onMilestoneChange} options={options} />
        <Toggle pressed={showDone} onPressedChange={onShowDoneChange}>
          Show done
        </Toggle>
        {hasRelations && onShowRelationsChange && (
          <Toggle pressed={showRelations} onPressedChange={onShowRelationsChange}>
            Show relations
          </Toggle>
        )}
        <span className="ml-auto text-xs text-muted">
          {plural(counts.tasks, 'task', 'tasks')} · {plural(counts.dependencies, 'dependency', 'dependencies')} · {counts.unlinked} unlinked
        </span>
      </div>
      <GraphLegend showRelations={hasRelations && showRelations} />
    </div>
  );
}
