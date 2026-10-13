import type { Milestone } from '@awm/shared';
import { Dot } from '@/components/ui/Dot';
import { Select } from '@/components/ui/Select';
import { Toggle } from '@/components/ui/Toggle';
import { STATUS_ORDER, STATUS_STYLE } from '@/lib/tasks/status';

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
  /** The project has relations: shows the "Relations" toggle and the legend line. */
  hasRelations?: boolean;
  counts: { tasks: number; dependencies: number; unlinked: number };
}

/** A legend sample of a node outline / an edge: the same stroke as in the graph, so the key is not colour-only. */
function Swatch({ kind }: { kind: 'orphaned' | 'needs-input' | 'critical' | 'related' | 'duplicate' }) {
  return (
    <svg width={20} height={12} viewBox="0 0 20 12" aria-hidden="true">
      {kind === 'critical' ? (
        <line x1={0} x2={20} y1={6} y2={6} strokeWidth={2.5} className="stroke-fg" />
      ) : kind === 'related' || kind === 'duplicate' ? (
        <line
          x1={1}
          x2={19}
          y1={6}
          y2={6}
          strokeWidth={1.25}
          strokeDasharray={kind === 'related' ? '4 3' : '1 3'}
          strokeLinecap={kind === 'duplicate' ? 'round' : undefined}
          className="stroke-col-todo"
        />
      ) : (
        <rect
          x={1}
          y={1}
          width={18}
          height={10}
          rx={3}
          fill="none"
          strokeWidth={2}
          strokeDasharray={kind === 'orphaned' ? '4 2' : undefined}
          className={kind === 'orphaned' ? 'stroke-red' : 'stroke-purple'}
        />
      )}
    </svg>
  );
}

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/**
 * The Graph tab's controls: milestone filter (All / No milestone / each), "Show done" (off by default), the counts
 * and the legend (status colours, the orphaned / needs input outlines, the critical path).
 */
export function GraphToolbar({ milestones, milestone, onMilestoneChange, showDone, onShowDoneChange, showRelations = true, onShowRelationsChange, hasRelations = false, counts }: GraphToolbarProps) {
  const options = [
    { value: '', label: 'All milestones' },
    { value: 'none', label: 'No milestone' },
    ...milestones.map((m) => ({ value: m.id, label: m.name })),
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
            Relations
          </Toggle>
        )}
        <span className="ml-auto text-[13px] text-muted">
          {plural(counts.tasks, 'task', 'tasks')} · {plural(counts.dependencies, 'dependency', 'dependencies')} · {counts.unlinked} unlinked
        </span>
      </div>
      <ul aria-label="Legend" className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-muted">
        {STATUS_ORDER.map((s) => (
          <li key={s} className="inline-flex items-center gap-1.5">
            <Dot tone={STATUS_STYLE[s].dot} />
            {STATUS_STYLE[s].label}
          </li>
        ))}
        <li className="inline-flex items-center gap-1.5">
          <Swatch kind="orphaned" />
          Orphaned
        </li>
        <li className="inline-flex items-center gap-1.5">
          <Swatch kind="needs-input" />
          Needs input
        </li>
        <li className="inline-flex items-center gap-1.5">
          <Swatch kind="critical" />
          Critical path
        </li>
        {hasRelations && showRelations && (
          <li className="inline-flex items-center gap-1.5">
            <Swatch kind="related" />
            dashed = related
            <Swatch kind="duplicate" />
            dotted = duplicate
          </li>
        )}
      </ul>
    </div>
  );
}
