import type { SprintWithStats } from '@awm/shared';
import { formatHours } from '@/lib/sprints/sprints';
import {
  averageVelocity,
  simpleVelocitySeries,
  sprintLabel,
  truncateName,
  velocityGeometry,
  velocitySeries,
} from '@/lib/sprints/velocity';

/** Legend sample: an outlined box (planned), a solid box (done) or a dashed line (average): shape, not colour only. */
function Swatch({ kind }: { kind: 'planned' | 'done' | 'average' }) {
  if (kind === 'average') {
    return (
      <svg width={20} height={6} viewBox="0 0 20 6" aria-hidden="true" className="text-green">
        <line x1={0} x2={20} y1={3} y2={3} stroke="currentColor" strokeWidth={2} strokeDasharray="5 4" />
      </svg>
    );
  }
  return (
    <svg
      width={12}
      height={10}
      viewBox="0 0 12 10"
      aria-hidden="true"
      className={kind === 'done' ? 'text-accent' : 'text-muted'}
    >
      {kind === 'done' ? (
        <rect width={12} height={10} rx={2} fill="currentColor" />
      ) : (
        <rect
          x={0.75}
          y={0.75}
          width={10.5}
          height={8.5}
          rx={2}
          fill="currentColor"
          fillOpacity={0.12}
          stroke="currentColor"
          strokeWidth={1.5}
        />
      )}
    </svg>
  );
}

/**
 * Sprint velocity: per completed sprint an outlined bar (planned estimate hours) and a solid bar (done hours), plus
 * a dashed average of the last 3. Inline SVG on `currentColor`; the numbers are also in the `aria-label`.
 */
export function SprintVelocityChart({
  sprints,
  variant = 'default',
}: {
  sprints: SprintWithStats[];
  variant?: 'default' | 'simple';
}) {
  if (variant === 'simple') return <SimpleVelocityChart sprints={sprints} />;
  const series = velocitySeries(sprints);
  if (series.length < 2) return <p className="m-0 text-sm text-muted">Velocity appears after 2 completed sprints</p>;
  const g = velocityGeometry(series);
  const { width, height, pad } = g.size;
  const avgText = formatHours(Math.round((averageVelocity(series) ?? 0) * 60));
  const label = `Sprint velocity, estimated hours done per sprint: ${series.map(sprintLabel).join('; ')}. Average of the last 3: ${avgText}.`;
  return (
    <figure className="m-0 flex flex-col gap-1.5">
      <svg
        viewBox={`0 0 ${width} ${height}`}
        role="img"
        aria-label={label}
        className="h-auto w-full max-w-[560px] text-muted"
      >
        {g.yTicks.map((t) => (
          <g key={t.value}>
            <line x1={pad.l} x2={width - pad.r} y1={t.y} y2={t.y} stroke="currentColor" strokeOpacity={0.2} />
            <text x={pad.l - 6} y={t.y + 3.5} textAnchor="end" fontSize={10} fill="currentColor">
              {t.value}
            </text>
          </g>
        ))}
        {g.groups.map((b, i) => (
          <g key={b.id} data-sprint={b.id}>
            <title>{b.label}</title>
            <rect
              data-series="planned"
              {...b.planned}
              rx={2}
              className="text-muted"
              fill="currentColor"
              fillOpacity={0.12}
              stroke="currentColor"
              strokeWidth={1.5}
            />
            <rect data-series="done" {...b.done} rx={2} className="text-accent" fill="currentColor" />
            <text x={b.done.x + b.done.width / 2} y={b.done.y - 3} fontSize={9} textAnchor="middle" fill="currentColor">
              {series[i]!.doneHours}
            </text>
            <text x={b.cx} y={height - 8} fontSize={10} textAnchor="middle" fill="currentColor">
              {truncateName(b.name)}
            </text>
          </g>
        ))}
        {g.averageY !== null && (
          <line
            data-series="average"
            x1={pad.l}
            x2={width - pad.r}
            y1={g.averageY}
            y2={g.averageY}
            className="text-green"
            stroke="currentColor"
            strokeWidth={1.5}
            strokeDasharray="5 4"
          />
        )}
      </svg>
      <figcaption className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted">
        <span className="inline-flex items-center gap-1.5">
          <Swatch kind="planned" />
          Planned (estimate)
        </span>
        <span className="inline-flex items-center gap-1.5 text-accent-text">
          <Swatch kind="done" />
          Done
        </span>
        <span className="inline-flex items-center gap-1.5 text-green-text">
          <Swatch kind="average" />
          Average velocity: {avgText} per sprint (last 3)
        </span>
      </figcaption>
    </figure>
  );
}

/** One solid done-hours bar per sprint (completed + active), label above, name below. HTML flex, heights relative to the max. */
function SimpleVelocityChart({ sprints }: { sprints: SprintWithStats[] }) {
  const series = simpleVelocitySeries(sprints);
  if (series.length === 0) return <p className="m-0 text-sm text-muted">Velocity appears after the first sprint</p>;
  const max = Math.max(...series.map((p) => p.doneHours), 0);
  const label = `Sprint velocity, estimated hours done per sprint: ${series.map(sprintLabel).join('; ')}.`;
  // V09: one equal column per sprint across the card (`flex: 1`), the bar at most 56px wide centred in it.
  const row = 'flex gap-7 px-2';
  const col = 'min-w-0 flex-1';
  return (
    <div role="img" aria-label={label} className="flex flex-col gap-2">
      <div className={`${row} h-[150px] items-end border-b border-line`}>
        {series.map((p) => (
          <div key={p.id} data-sprint={p.id} className={`${col} flex h-full flex-col items-center justify-end`}>
            <span className="pb-1 text-center font-mono text-[11px] text-muted">
              {formatHours(Math.round(p.doneHours * 60))}
            </span>
            <div
              data-series="done"
              className="w-full max-w-14 rounded-t bg-green"
              style={{ height: `${max > 0 ? Math.max(2, Math.round((p.doneHours / max) * 80)) : 2}%` }}
            />
          </div>
        ))}
      </div>
      <div className={row} aria-hidden="true">
        {series.map((p) => (
          <span key={p.id} className={`${col} truncate text-center font-mono text-[11px] text-muted`}>
            {p.name}
          </span>
        ))}
      </div>
    </div>
  );
}
