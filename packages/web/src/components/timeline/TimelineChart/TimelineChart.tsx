import type { Timeline } from '@awm/shared';
import { NowLine } from '@/components/timeline/NowLine';
import { useEscapeKey } from '@/hooks/useEscapeKey';
import { axisTicks, laneKey, type ActiveSession, type Win } from '@/lib/activity/timeline';
import { TimelineLane } from './TimelineLane';

/** Axis labels are centred on their tick so the spacing reads even; only a label at the far right end is right-aligned to stay inside the card. */
const labelShift = (left: number) => (left > 97 ? '-100%' : '-50%');

/**
 * Gantt-style lanes (one per agent, the UI lane last) over a time axis: a `200px minmax(0, 1fr)` grid with a 10px
 * gap, 44px lanes with 28px session bars (`SessionBar`) at percentage positions, idle gaps hatched, the red
 * `NowLine` across the lanes. Hover / focus selects a session, click pins it, Esc clears; the selection is
 * controlled by the page, which renders the `SessionCard` below the chart. `win` is the displayed window (see
 * `chartWindow`), `titles` resolves task ids, `keys` maps task ids to keys (`AWM-277`). Markers (diamonds) are
 * drawn only with `showMarkers`.
 */
export function TimelineChart({
  timeline,
  win,
  projectId,
  titles,
  keys,
  active,
  onActiveChange,
  showMarkers = false,
}: {
  timeline: Timeline;
  win: Win;
  projectId: string;
  titles: Map<string, string>;
  keys: Map<string, string>;
  active: ActiveSession | null;
  onActiveChange: (a: ActiveSession | null) => void;
  showMarkers?: boolean;
}) {
  useEscapeKey(() => (active ? onActiveChange(null) : false));
  const ticks = axisTicks(win.fromMs, win.toMs);

  return (
    <div className="overflow-x-auto px-4 pb-1.5 pt-3">
      <div className="min-w-[760px]">
        <div className="mb-1.5 grid grid-cols-[200px_minmax(0,1fr)] gap-x-2.5">
          <span />
          <div className="relative h-4" aria-hidden>
            {ticks.map((t) => (
              <span
                key={t.at}
                className="absolute top-0 whitespace-nowrap font-mono text-[11px] tabular-nums leading-4 text-muted"
                style={{ left: `${t.left}%`, transform: `translateX(${labelShift(t.left)})` }}
              >
                {t.label}
              </span>
            ))}
          </div>
        </div>
        <div className="relative">
          <NowLine win={win} />
          {timeline.lanes.map((lane, i) => (
            <TimelineLane
              key={laneKey(lane)}
              lane={lane}
              win={win}
              active={active}
              setActive={onActiveChange}
              projectId={projectId}
              titles={titles}
              keys={keys}
              showMarkers={showMarkers}
              last={i === timeline.lanes.length - 1}
            />
          ))}
        </div>
      </div>
    </div>
  );
}
