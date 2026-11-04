import type { Signal } from './signals';

/**
 * The signal layer of the flow map: per change a dot that travels along the links (CSS `offset-path`, one finite
 * animation per hop, hops in sequence through `animation-delay`) and a one-off ring on the receiver node. Placed in the
 * same coordinate space as the SVG links (inside the map's 16 px padding). Nothing loops; the owner drops a signal
 * once its `totalMs` has passed. Renders nothing for no signals.
 */
export function AgentFlowSignals({ signals }: { signals: readonly Signal[] }) {
  if (signals.length === 0) return null;
  return (
    <div aria-hidden="true" data-testid="flow-signals" className="pointer-events-none absolute left-4 top-4">
      {signals.map((s) => (
        <div key={s.key}>
          {s.hops.map((h) => (
            <span
              key={h.delayMs}
              className={`awm-signal-dot absolute left-0 top-0 -ml-1 -mt-1 size-2 rounded-full ${s.kind === 'ask' ? 'bg-amber' : 'bg-green'}`}
              style={{ offsetPath: `path('${h.path}')`, animationDelay: `${h.delayMs}ms` }}
            />
          ))}
          {s.ring && (
            <span
              className="awm-node-ring absolute rounded border-2 border-green"
              style={{
                left: s.ring.x,
                top: s.ring.y,
                width: s.ring.width,
                height: s.ring.height,
                animationDelay: `${s.ring.delayMs}ms`,
              }}
            />
          )}
        </div>
      ))}
    </div>
  );
}
