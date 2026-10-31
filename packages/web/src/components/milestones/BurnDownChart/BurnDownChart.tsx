import type { MilestoneForecast } from '@awm/shared';
import { burnDownGeometry, CHART_SIZE, forecastSummary } from '@/lib/projects/forecast';

/**
 * Burn-down of a milestone as a plain inline SVG: open tasks per day (accent line), the ideal burn to the due date
 * (dashed grey), a due-date marker (red) and the ETA marker (green). Colours are the AWM tokens through
 * `currentColor`, so it follows the theme; the numbers are also in the `aria-label` and the legend below.
 */
/** Legend line sample: the same stroke (colour and dash) as the series it names, so the key is not colour-only. */
function Swatch({ className, dash }: { className?: string; dash?: string }) {
  return (
    <svg width={20} height={6} viewBox="0 0 20 6" aria-hidden="true" className={className}>
      <line x1={0} x2={20} y1={3} y2={3} stroke="currentColor" strokeWidth={2} strokeDasharray={dash} />
    </svg>
  );
}

export function BurnDownChart({ forecast }: { forecast: MilestoneForecast }) {
  const { width, height, pad } = CHART_SIZE;
  const g = burnDownGeometry(forecast);
  const bottom = height - pad.b;
  const label = `Burn-down of ${forecast.name}: ${forecast.open} open ${forecast.open === 1 ? 'task' : 'tasks'}, ${forecast.points.length} ${forecast.points.length === 1 ? 'day' : 'days'} of data. ${forecastSummary(forecast)}`;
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
        {g.ideal && (
          <polyline
            data-series="ideal"
            points={g.ideal}
            fill="none"
            stroke="currentColor"
            strokeWidth={1.5}
            strokeDasharray="5 4"
          />
        )}
        {g.dueX !== null && (
          <line
            data-marker="due"
            x1={g.dueX}
            x2={g.dueX}
            y1={pad.t}
            y2={bottom}
            className="text-red"
            stroke="currentColor"
            strokeWidth={1.5}
          />
        )}
        {g.etaX !== null && (
          <line
            data-marker="eta"
            x1={g.etaX}
            x2={g.etaX}
            y1={pad.t}
            y2={bottom}
            className="text-green"
            stroke="currentColor"
            strokeWidth={1.5}
            strokeDasharray="2 3"
          />
        )}
        <polyline
          data-series="open"
          points={g.open}
          fill="none"
          className="text-accent"
          stroke="currentColor"
          strokeWidth={2}
          strokeLinejoin="round"
        />
        <circle cx={g.last.x} cy={g.last.y} r={3.5} className="text-accent" fill="currentColor" />
        {g.xTicks.map((t) => (
          <g key={t.x}>
            <line
              x1={t.x}
              x2={t.x}
              y1={bottom}
              y2={bottom + (t.label ? 5 : 3)}
              stroke="currentColor"
              strokeOpacity={0.5}
              data-tick="x"
            />
            {t.label && (
              <text x={t.x} y={bottom + 15} fontSize={9} textAnchor="middle" fill="currentColor">
                {t.label}
              </text>
            )}
          </g>
        ))}
        {g.xTicks.length === 0 && (
          <>
            <text x={pad.l} y={height - 8} fontSize={10} fill="currentColor">
              {g.from}
            </text>
            <text x={width - pad.r} y={height - 8} fontSize={10} textAnchor="end" fill="currentColor">
              {g.to}
            </text>
          </>
        )}
        {g.xTicks.length > 0 && (
          <text x={width - pad.r} y={height - 2} fontSize={8} textAnchor="end" fill="currentColor">
            UTC, 30 min
          </text>
        )}
      </svg>
      <figcaption className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted">
        <span className="inline-flex items-center gap-1.5 text-accent-text">
          <Swatch className="text-accent" />
          Open tasks
        </span>
        {g.ideal && (
          <span className="inline-flex items-center gap-1.5">
            <Swatch dash="5 4" />
            Ideal
          </span>
        )}
        {g.dueX !== null && (
          <span className="inline-flex items-center gap-1.5 text-red-text">
            <Swatch className="text-red" />
            Due {forecast.dueDate}
          </span>
        )}
        {g.etaX !== null ? (
          <span className="inline-flex items-center gap-1.5 text-green-text">
            <Swatch className="text-green" dash="2 3" />
            ETA {forecast.etaDate}
          </span>
        ) : (
          <span>
            {forecast.etaDate
              ? `ETA ${forecast.etaDate}`
              : forecast.open === 0
                ? 'Nothing open'
                : 'No ETA: nothing closed lately'}
          </span>
        )}
        {forecast.uncertain && <span>Uncertain: less than 3 days of data</span>}
      </figcaption>
    </figure>
  );
}
