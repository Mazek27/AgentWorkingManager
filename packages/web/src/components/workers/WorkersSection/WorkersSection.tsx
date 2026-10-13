import { useState } from 'react';
import { useWorkers } from '@/api/queries';
import { MutationError } from '@/components/common/MutationError';
import { cardVariants } from '@/components/ui/Card';
import { Toggle } from '@/components/ui/Toggle';
import { WorkerRunRow } from '@/components/workers/WorkerRunRow';

/**
 * Workers of `awm worker` (CONTRACT "Workers") as one card (design V06-Agents): header "Workers" + "N running"
 * with the "Show stopped" toggle, then one `WorkerRunRow` per slot. "Show stopped" lists workers whose process
 * exited. Nothing is rendered while no worker ever registered.
 */
export function WorkersSection({ now }: { now: number }) {
  const [showStopped, setShowStopped] = useState(false);
  const workers = useWorkers({ includeStopped: true });
  const all = workers.data ?? [];
  if (workers.error) return <MutationError error={workers.error} prefix="Could not load the workers: " />;
  if (all.length === 0) return null;
  const stopped = all.filter((w) => w.stoppedAt !== null).length;
  const shown = showStopped ? all : all.filter((w) => w.stoppedAt === null);

  return (
    <section aria-labelledby="workers-heading" className={cardVariants({ className: 'overflow-hidden' })}>
      <div className="flex flex-wrap items-center gap-2 border-b border-divider px-4 py-3">
        <h2 id="workers-heading" className="flex items-center gap-2 text-[13px] font-bold">
          Workers
          <span className="font-mono text-[11px] font-normal text-muted">{all.length - stopped} running</span>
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
        shown.map((w) => <WorkerRunRow key={w.agent.id} worker={w} now={now} />)
      )}
    </section>
  );
}
