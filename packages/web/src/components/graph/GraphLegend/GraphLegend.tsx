import { Dot } from '@/components/ui/Dot';
import { STATUS_ORDER, STATUS_STYLE } from '@/lib/tasks/status';

export interface GraphLegendProps {
  /** Relation edges are drawn: adds the dashed `related` and dotted `duplicate` samples. */
  showRelations?: boolean;
}

type Sample = 'blocks' | 'related' | 'duplicate' | 'chain';

/** A decorative 20px edge sample: the same stroke as in the graph; the text label beside it carries the meaning. */
function LineSample({ kind }: { kind: Sample }) {
  return (
    <svg width={20} height={8} viewBox="0 0 20 8" aria-hidden="true">
      <line
        x1={1}
        x2={19}
        y1={4}
        y2={4}
        strokeWidth={1.5}
        strokeDasharray={kind === 'related' ? '4 3' : kind === 'duplicate' ? '1 3' : undefined}
        strokeLinecap={kind === 'duplicate' ? 'round' : undefined}
        className={kind === 'chain' ? 'stroke-red' : 'stroke-dot-idle'}
      />
    </svg>
  );
}

/** The key of the dependency graph: status dots, then the edge kinds (blocks, related, duplicate, blocked chain). */
export function GraphLegend({ showRelations = false }: GraphLegendProps) {
  const samples: Array<{ kind: Sample; label: string }> = [
    { kind: 'blocks', label: 'blocks' },
    ...(showRelations
      ? [
          { kind: 'related' as const, label: 'related' },
          { kind: 'duplicate' as const, label: 'duplicate' },
        ]
      : []),
    { kind: 'chain', label: 'blocked chain' },
  ];
  return (
    <ul aria-label="Legend" className="flex flex-wrap items-center gap-x-3.5 gap-y-1 text-xs text-fg-body">
      {STATUS_ORDER.map((s) => (
        <li key={s} className="inline-flex items-center gap-1.5">
          <Dot tone={STATUS_STYLE[s].dot} />
          {STATUS_STYLE[s].label}
        </li>
      ))}
      <li aria-hidden="true" className="h-3.5 w-px bg-line" />
      {samples.map((s) => (
        <li key={s.kind} className="inline-flex items-center gap-1.5">
          <LineSample kind={s.kind} />
          {s.label}
        </li>
      ))}
    </ul>
  );
}
