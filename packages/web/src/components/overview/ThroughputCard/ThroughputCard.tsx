import type { ThroughputDay } from '@awm/shared';
import { cardVariants } from '@/components/ui/Card';
import { dailyDoneTotal, dayLabel } from '@/lib/projects/throughput';

const BAR_AREA_PX = 56;

/**
 * Overview "Throughput" card: title and caption over seven daily bars (tasks done per UTC day, oldest first, today
 * last), their 7-day total (rolling, not the calendar week) as the big number at the right. `days` is undefined on
 * an older server.
 */
export function ThroughputCard({ days }: { days: ThroughputDay[] | undefined }) {
  const total = days ? dailyDoneTotal(days) : 0;
  const max = Math.max(1, ...(days ?? []).map((d) => d.completed));
  return (
    <section
      aria-labelledby="overview-throughput"
      className={cardVariants({ className: 'flex min-w-0 flex-wrap items-end justify-between gap-6 px-5 py-3.5' })}
    >
      {/* basis-72: on a phone the bars take the whole row and the total wraps below them instead of overlapping. */}
      <div className="flex min-w-0 flex-1 basis-72 flex-col gap-2.5">
        <div className="flex flex-wrap items-baseline gap-x-2.5 gap-y-0.5">
          <h2 id="overview-throughput" className="text-base font-semibold">
            Throughput
          </h2>
          <span className="text-xs text-muted">Tasks done per day, last 7 days</span>
        </div>
        {!days || total === 0 ? (
          <p className="text-[13px] text-muted">No tasks done in the last 7 days</p>
        ) : (
          <ul className="m-0 flex list-none items-end gap-2 p-0">
            {days.map((d) => {
              const label = dayLabel(d.date);
              const text = `${label} ${d.date}: ${d.completed} done`;
              return (
                <li
                  key={d.date}
                  className="flex max-w-11 min-w-0 flex-1 basis-0 flex-col items-center gap-1"
                  aria-label={text}
                >
                  <span className="font-mono text-[11px] tabular-nums text-muted">{d.completed}</span>
                  <div className="flex w-full items-end" style={{ height: BAR_AREA_PX }}>
                    <div
                      className="w-full rounded-sm bg-green"
                      style={{
                        height: d.completed === 0 ? 2 : Math.max(4, Math.round((d.completed / max) * BAR_AREA_PX)),
                        opacity: d.partial ? 0.7 : 1,
                      }}
                    />
                  </div>
                  <span className="font-mono text-[11px] text-muted">{label}</span>
                </li>
              );
            })}
          </ul>
        )}
      </div>
      {days && total > 0 && (
        <div className="flex items-baseline gap-2 pb-5">
          <b className="text-[28px] tabular-nums">{total}</b>
          <span className="text-xs text-muted">done in the last 7 days</span>
        </div>
      )}
    </section>
  );
}
