import { useAgentToolCalls } from '@/api/queries';
import { activityStrip, activityStripLabel } from '@/lib/agents/activityStrip';

/** Height of the strip row on a flow node. */
export const ACTIVITY_STRIP_HEIGHT = 16;

/**
 * Whether a flow node carries the strip: the agent's project has `toolTrace` on, and the node is neither removed nor
 * folded (those would only cost a tool-call request each). The map uses it for the node height, the node for the strip.
 */
export function showsActivityStrip(toolTrace: boolean, agent: { removedAt: string | null }, folded: boolean): boolean {
  return toolTrace && agent.removedAt === null && !folded;
}

/**
 * The agent's recent tool calls as ticks over the last 5 minutes (one `useAgentToolCalls` query; mount it only where
 * `showsActivityStrip` holds). One tick per finished call, all one height; failed calls are red and also counted in
 * text, so colour is not the only signal. `agent.tool_calls` events refetch the query.
 */
export function AgentActivityStrip({ agentId, now }: { agentId: string; now: number }) {
  const trace = useAgentToolCalls(agentId, true);
  const strip = activityStrip(trace.data?.enabled ? trace.data.calls : [], now);
  const label = activityStripLabel(strip);
  return (
    <div data-activity-strip className="flex min-w-0 items-center gap-2 pr-5" style={{ height: ACTIVITY_STRIP_HEIGHT }}>
      <div role="img" aria-label={label} className="relative h-3 min-w-0 flex-1 rounded-sm bg-line/40">
        {strip.ticks.map((t, i) => (
          <span
            // biome-ignore lint/suspicious/noArrayIndexKey: ticks have no id; the list is rebuilt from the trace
            key={i}
            data-tick={t.failed ? 'error' : 'ok'}
            className={`absolute inset-y-0 w-px ${t.failed ? 'bg-red' : 'bg-accent'}`}
            style={{ left: `${(t.pos * 100).toFixed(2)}%` }}
          />
        ))}
      </div>
      {strip.failed > 0 && (
        <span className="shrink-0 text-[11px] font-semibold text-red-text">{strip.failed} failed</span>
      )}
    </div>
  );
}
