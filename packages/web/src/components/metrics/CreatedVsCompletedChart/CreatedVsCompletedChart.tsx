import type { ThroughputWeek } from '@awm/shared';
import { lineGeometry, seriesText } from '@/lib/projects/throughput';

/** Legend sample of a stroke (colour and dash), so the key is not colour-only. */
function Swatch({ className, dash }: { className?: string; dash?: string }) {
  return (
    <svg width={20} height={6} viewBox="0 0 20 6" aria-hidden="true" className={className}>
      <line x1={0} x2={20} y1={3} y2={3} stroke="currentColor" strokeWidth={2} strokeDasharray={dash} />
    </svg>
  );
}

/**
 * Created vs completed per week: created = solid accent line, completed = dashed green line, one y scale. Inline
 * SVG on `currentColor`; the numbers are also in the `aria-label`. `compact` is the smaller variant (shorter, fewer
 * week labels) for the Overview.
 */
export function CreatedVsCompletedChart({
  buckets,
  compact = false,
}: {
  buckets: ThroughputWeek[];
  compact?: boolean;
}) {
  const g = lineGeometry(buckets, { compact });
  const { width, height, pad } = g.size;
  const label = `Created vs completed tasks per week. Created: ${seriesText(buckets, (b) => b.created) || 'no data'}. Completed: ${seriesText(buckets, (b) => b.completed) || 'no data'}`;
  return (
    <figure className="m-0 flex min-w-0 flex-col gap-1.5">
      <svg viewBox={`0 0 ${width} ${height}`} role="img" aria-label={label} className="h-auto w-full text-muted">
        {g.yTicks.map((t) => (
          <g key={t.value}>
            <line x1={pad.l} x2={width - pad.r} y1={t.y} y2={t.y} stroke="currentColor" strokeOpacity={0.2} />
            <text x={pad.l - 6} y={t.y + 3.5} textAnchor="end" fontSize={10} fill="currentColor">
              {t.value}
            </text>
          </g>
        ))}
        <polyline
          data-series="completed"
          points={g.completed}
          fill="none"
          className="text-green"
          stroke="currentColor"
          strokeWidth={2}
          strokeDasharray="5 4"
          strokeLinejoin="round"
        />
        <polyline
          data-series="created"
          points={g.created}
          fill="none"
          className="text-accent"
          stroke="currentColor"
          strokeWidth={2}
          strokeLinejoin="round"
        />
        {g.lastCompleted && (
          <circle cx={g.lastCompleted.x} cy={g.lastCompleted.y} r={3.5} className="text-green" fill="currentColor" />
        )}
        {g.lastCreated && (
          <circle cx={g.lastCreated.x} cy={g.lastCreated.y} r={3.5} className="text-accent" fill="currentColor" />
        )}
        {g.xLabels.map((l) => (
          <text key={l.x} x={l.x} y={height - 8} fontSize={10} textAnchor="middle" fill="currentColor">
            {l.text}
          </text>
        ))}
      </svg>
      <figcaption className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted">
        <span className="inline-flex items-center gap-1.5 text-accent-text">
          <Swatch className="text-accent" />
          Created
        </span>
        <span className="inline-flex items-center gap-1.5 text-green-text">
          <Swatch className="text-green" dash="5 4" />
          Completed
        </span>
      </figcaption>
    </figure>
  );
}
