import type { TaskHandoff, TaskHandoffEvent } from '@awm/shared';
import { useTaskHandoffs } from '@/api/queries';
import { RelativeTime } from '@/components/common/RelativeTime';
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/components/ui/Collapsible';
import { Tip } from '@/components/ui/Tooltip';
import { useTick } from '@/hooks/useTick';
import { type RelayStep, relayGaps, relaySteps } from '@/lib/handoffs/relay';

/** Who wrote the handoff: the agent, the named user of a human handoff, else the UI. */
export function handoffAuthor(h: Pick<TaskHandoff, 'agentName' | 'userName'>): string {
  return h.agentName ?? h.userName ?? 'you (UI)';
}

function ItemList({ title, items, tone }: { title: string; items: string[]; tone: 'ok' | 'lost' }) {
  return (
    <div>
      <h4 className="mb-0.5 text-xs font-medium text-muted">{title}</h4>
      <ul className={`space-y-0.5 text-xs ${tone === 'lost' ? 'text-amber-text' : 'text-fg-body'}`} aria-label={title}>
        {items.map((item, i) => (
          // The same line can appear twice in a list; the index keeps the keys unique.
          <li key={`${i}-${item}`} className="break-words">
            {item}
          </li>
        ))}
      </ul>
    </div>
  );
}

/** The hand-over between two segments: arrow, counts and the expandable item lists. */
function Handover({ step, defaultOpen }: { step: RelayStep; defaultOpen: boolean }) {
  const none = step.carriedOver.length === 0 && step.lost.length === 0;
  return (
    <div className="flex min-w-24 flex-col items-center gap-1 text-xs" data-slot="handoff-relay-step">
      <span aria-hidden="true" className="text-lg leading-none text-muted">
        →
      </span>
      {none ? (
        <span className="text-muted">nothing left open</span>
      ) : (
        <Collapsible defaultOpen={defaultOpen} className="flex flex-col items-center gap-1">
          <CollapsibleTrigger className="text-xs font-medium">
            <span className="text-fg-body">carried over {step.carriedOver.length}</span>
            <span aria-hidden="true">·</span>
            <Tip content="Approximate: matched by list line between the two handoffs">
              <span
                className={step.lost.length > 0 ? 'text-amber-text' : 'text-muted'}
                aria-label={`lost ${step.lost.length}, approximate`}
              >
                lost {step.lost.length}
              </span>
            </Tip>
          </CollapsibleTrigger>
          <CollapsibleContent className="w-full space-y-2 rounded-ctl bg-chip px-2 py-1.5 text-left">
            {step.carriedOver.length > 0 && <ItemList title="Carried over" items={step.carriedOver} tone="ok" />}
            {step.lost.length > 0 && <ItemList title="Lost (approximate)" items={step.lost} tone="lost" />}
          </CollapsibleContent>
        </Collapsible>
      )}
    </div>
  );
}

/** The small markers of one gap: who claimed or released the task, and when. */
function Markers({ events, now }: { events: readonly TaskHandoffEvent[]; now: number }) {
  if (events.length === 0) return null;
  return (
    <ul className="flex flex-col gap-0.5 self-center text-xs text-muted" data-slot="handoff-relay-events">
      {events.map((e) => (
        <li key={e.id}>
          {e.type} by {e.agentName ?? 'you (UI)'} · <RelativeTime iso={e.createdAt} now={now} />
        </li>
      ))}
    </ul>
  );
}

/**
 * The relay strip for handoffs and claim / release events given oldest first: one segment per handoff (agent, time), an
 * arrow with the carried-over / lost items between consecutive ones, the events as markers in between. Nothing for
 * fewer than two handoffs unless the task was released (a plain first claim is not worth a strip).
 */
export function HandoffRelayView({
  handoffs,
  events = [],
  now,
  defaultOpen = false,
}: {
  handoffs: readonly TaskHandoff[];
  events?: readonly TaskHandoffEvent[];
  now: number;
  defaultOpen?: boolean;
}) {
  if (handoffs.length < 2 && !events.some((e) => e.type === 'released')) return null;
  const steps = relaySteps(handoffs);
  const gaps = relayGaps(handoffs, events);
  return (
    <section aria-label="Handoff relay" className="flex flex-wrap items-start gap-2" data-slot="handoff-relay">
      {handoffs.map((h, i) => (
        <div key={h.id} className="flex items-start gap-2">
          <Markers events={gaps[i]!} now={now} />
          <div className="flex flex-col rounded-ctl border border-divider px-2.5 py-1.5 text-xs">
            <span className="font-semibold">{handoffAuthor(h)}</span>
            <span className="text-muted">
              <RelativeTime iso={h.createdAt} now={now} />
            </span>
          </div>
          {steps[i] && <Handover step={steps[i]} defaultOpen={defaultOpen} />}
        </div>
      ))}
      <Markers events={gaps[handoffs.length]!} now={now} />
    </section>
  );
}

/** Loads the task's handoff history and draws the relay; renders nothing until there is something to relay. */
export function HandoffRelay({ taskId }: { taskId: string }) {
  const now = useTick(30_000);
  const history = useTaskHandoffs(taskId);
  return <HandoffRelayView handoffs={history.data?.handoffs ?? []} events={history.data?.events} now={now} />;
}
