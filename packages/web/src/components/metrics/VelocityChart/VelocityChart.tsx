import type { ThroughputWeek } from '@awm/shared';
import { barGeometry, seriesText } from '@/lib/projects/throughput';
import { cn } from '@/lib/utils';

/** Legend sample of a stroke (colour and dash), so the key is not colour-only. */
function Swatch({ className, dash }: { className?: string; dash?: string }) {
  return (
    <svg width={20} height={6} viewBox="0 0 20 6" aria-hidden="true" className={className}>
      <line x1={0} x2={20} y1={3} y2={3} stroke="currentColor" strokeWidth={2} strokeDasharray={dash} />
    </svg>
  );
}

/** ISO 8601 week number of a `YYYY-MM-DD` day (UTC). */
export function isoWeek(day: string): number {
  const d = new Date(`${day}T00:00:00Z`);
  const dow = d.getUTCDay() || 7;
  d.setUTCDate(d.getUTCDate() + 4 - dow);
  const yearStart = Date.UTC(d.getUTCFullYear(), 0, 1);
  return Math.ceil(((d.getTime() - yearStart) / 86400000 + 1) / 7);
}

const PLAIN_H = 70;

/** Plain variant: only the green completed-per-week bars (14px gaps, 3px rounded tops, 70px tall), `W<isoWeek>` labels below; no legend, axis or average. */
function PlainVelocity({ buckets }: { buckets: ThroughputWeek[] }) {
  const max = Math.max(1, ...buckets.map((b) => b.completed));
  const label = `Velocity, tasks completed per week: ${seriesText(buckets, (b) => b.completed) || 'no data'}`;
  return (
    <figure className="m-0 flex min-w-0 flex-col gap-2">
      <div role="img" aria-label={label} className="flex h-[70px] items-end gap-3.5">
        {buckets.map((b) => {
          const h = Math.max(b.completed > 0 ? 2 : 0, (b.completed / max) * PLAIN_H);
          return (
            <div
              key={b.weekStart}
              data-bar={b.weekStart}
              data-partial={b.partial ? 'true' : undefined}
              className={cn('min-w-0 flex-1 rounded-t-[3px] bg-green', b.partial && 'opacity-60')}
              style={{ height: h }}
            />
          );
        })}
      </div>
      <div aria-hidden="true" className="flex gap-3.5 font-mono text-[11px] text-muted">
        {buckets.map((b) => (
          <span key={b.weekStart} className="min-w-0 flex-1 text-center">
            W{isoWeek(b.weekStart)}
          </span>
        ))}
      </div>
    </figure>
  );
}

/**
 * Velocity: completed tasks per week as bars (green) with a dashed 4-week moving average (accent). The current,
 * unfinished week is lighter with a dashed outline. Inline SVG on `currentColor`; the numbers are also in the
 * `aria-label`. `compact` is the smaller variant (shorter, fewer week labels) for the Overview.
 */
export function VelocityChart({
  buckets,
  compact = false,
  plain = false,
}: {
  buckets: ThroughputWeek[];
  compact?: boolean;
  plain?: boolean;
}) {
  if (plain) return <PlainVelocity buckets={buckets} />;
  const g = barGeometry(buckets, { compact });
  const { width, height, pad } = g.size;
  const label = `Velocity, tasks completed per week with a 4-week moving average: ${seriesText(buckets, (b) => b.completed) || 'no data'}`;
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
        {g.bars.map((b) => (
          <rect
            key={b.weekStart}
            data-bar={b.weekStart}
            data-partial={b.partial ? 'true' : undefined}
            x={b.x}
            y={b.y}
            width={b.width}
            height={b.height}
            rx={2}
            className="text-green"
            fill="currentColor"
            fillOpacity={b.partial ? 0.35 : 1}
            stroke={b.partial ? 'currentColor' : 'none'}
            strokeDasharray={b.partial ? '3 2' : undefined}
          />
        ))}
        <polyline
          data-series="average"
          points={g.average}
          fill="none"
          className="text-accent"
          stroke="currentColor"
          strokeWidth={2}
          strokeDasharray="5 4"
          strokeLinejoin="round"
        />
        {g.xLabels.map((l) => (
          <text key={l.x} x={l.x} y={height - 8} fontSize={10} textAnchor="middle" fill="currentColor">
            {l.text}
          </text>
        ))}
      </svg>
      <figcaption className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted">
        <span className="inline-flex items-center gap-1.5 text-green-text">
          <svg width={12} height={10} viewBox="0 0 12 10" aria-hidden="true" className="text-green">
            <rect width={12} height={10} rx={2} fill="currentColor" />
          </svg>
          Completed per week
        </span>
        <span className="inline-flex items-center gap-1.5 text-accent-text">
          <Swatch className="text-accent" dash="5 4" />
          4-week average
        </span>
        {buckets.some((b) => b.partial) && (
          <span className="inline-flex items-center gap-1.5">
            <svg width={12} height={10} viewBox="0 0 12 10" aria-hidden="true" className="text-green">
              <rect
                x={0.5}
                y={0.5}
                width={11}
                height={9}
                rx={2}
                fill="currentColor"
                fillOpacity={0.35}
                stroke="currentColor"
                strokeDasharray="3 2"
              />
            </svg>
            Current week (so far)
          </span>
        )}
      </figcaption>
    </figure>
  );
}
