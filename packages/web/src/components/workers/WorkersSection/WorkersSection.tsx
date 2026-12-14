import { Fragment, useState } from 'react';
import { useWorkers } from '@/api/queries';
import { MutationError } from '@/components/common/MutationError';
import { cardVariants } from '@/components/ui/Card';
import { Toggle } from '@/components/ui/Toggle';
import { WorkerRunRow } from '@/components/workers/WorkerRunRow';

/**
 * Workers of `awm worker` (CONTRACT "Workers") as one card (design V06-Agents): header "Workers" + "N running
 * · M runs" with the "Show stopped" toggle, then one `WorkerRunRow` per slot, each followed by its recent finished
 * runs (`worker.recentRuns`) as muted sub-rows; M counts the open and finished run rows shown. "Show stopped" lists
 * workers whose process exited. Nothing is rendered while no worker ever registered. `collapsible` (the Tree view)
 * shows one bar `Workers · N active · M idle` (a button with `aria-expanded`) that opens the card; `defaultOpen` starts open.
 */
export function WorkersSection({
  now,
  collapsible = false,
  defaultOpen = false,
}: {
  now: number;
  collapsible?: boolean;
  defaultOpen?: boolean;
}) {
  const [showStopped, setShowStopped] = useState(false);
  const [open, setOpen] = useState(defaultOpen);
  const workers = useWorkers({ includeStopped: true });
  const all = workers.data ?? [];
  if (workers.error) return <MutationError error={workers.error} prefix="Could not load the workers: " />;
  if (all.length === 0) return null;
  const stopped = all.filter((w) => w.stoppedAt !== null).length;
  const shown = showStopped ? all : all.filter((w) => w.stoppedAt === null);
  const busy = all.filter((w) => w.stoppedAt === null && w.currentRun).length;
  const idle = all.filter((w) => w.stoppedAt === null && !w.currentRun).length;
  const runs = shown.reduce((n, w) => n + (w.currentRun ? 1 : 0) + (w.recentRuns?.length ?? 0), 0);

  const bar = collapsible && (
    <button
      type="button"
      aria-expanded={open}
      aria-controls="workers-body"
      onClick={() => setOpen((o) => !o)}
      className="flex w-full items-center gap-2 px-4 py-2.5 text-left text-[13px] font-bold"
    >
      <span aria-hidden>{open ? '▾' : '▸'}</span>
      Workers
      <span className="font-mono text-[11px] font-normal text-muted">
        · {busy} active · {idle} idle
      </span>
    </button>
  );
  if (collapsible && !open) {
    return <section className={cardVariants({ className: 'overflow-hidden' })}>{bar}</section>;
  }

  return (
    <section aria-labelledby="workers-heading" className={cardVariants({ className: 'overflow-hidden' })}>
      {bar}
      <div id="workers-body" className="flex flex-wrap items-center gap-2 border-b border-divider px-4 py-3">
        <h2 id="workers-heading" className="flex items-center gap-2 text-[13px] font-bold">
          Workers
          <span className="font-mono text-[11px] font-normal text-muted">
            {busy} running · {runs} runs
          </span>
        </h2>
        {stopped > 0 && (
          <span className="ml-auto">
            <Toggle pressed={showStopped} onPressedChange={setShowStopped}>
              Show stopped ({stopped})
            </Toggle>
          </span>
        )}
      </div>
      {shown.length === 0 ? (
        <p className="px-4 py-6 text-sm text-muted">No running workers.</p>
      ) : (
        shown.map((w) => (
          <Fragment key={w.agent.id}>
            <WorkerRunRow worker={w} now={now} />
            {(w.recentRuns ?? []).map((r) => (
              <WorkerRunRow key={r.id} worker={w} now={now} run={r} />
            ))}
          </Fragment>
        ))
      )}
    </section>
  );
}
