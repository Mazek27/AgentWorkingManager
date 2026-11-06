import {
  type RunningToolCall,
  TOOL_CALLS_PER_AGENT,
  type ToolCall,
  type ToolCallInput,
  type ToolCallStartInput,
  type ToolCallsPostResult,
  type ToolCallsResult,
} from '@awm/shared';
import type { AgentsService } from './agents.js';
import type { ServiceContext } from './context.js';
import type { ProjectsService } from './projects.js';

/** Buffers not written for this long are dropped on the next write (bounded memory without a sweeper). */
const IDLE_DROP_MS = 60 * 60 * 1000;
/** A call with no end after this long no longer counts as running (an interrupted tool sends no Post event). */
const RUNNING_MAX_MS = 60 * 60 * 1000;

interface Buffer {
  calls: ToolCall[];
  running: Map<string, RunningToolCall>;
  touchedAt: number;
}

/**
 * Live tool-call trace (CONTRACT "Tool-call trace"): an in-memory ring of the last TOOL_CALLS_PER_AGENT finished
 * tool calls per agent, fed by the plugin's PostToolUse hook in batches. No table, no activity rows: the trace is a
 * live view, lost on restart and per process. Only the schema fields are kept (name, summary, ms, status, at), never
 * arguments or results. Batches of a project with `toolTrace` off are ignored. A removed agent's buffer is dropped.
 * Calls that have started (PreToolUse) wait in `running` until their end arrives with the same `toolUseId`.
 */
export function createToolCallsService(
  ctx: ServiceContext,
  deps: { agents: AgentsService; projects: ProjectsService },
  clock: () => number = Date.now,
) {
  const buffers = new Map<string, Buffer>();
  let seq = 0;

  const enabledFor = (projectId: string): boolean => deps.projects.mustGet(projectId).toolTrace === true;

  const pruneIdle = (now: number) => {
    for (const [id, b] of buffers) if (now - b.touchedAt > IDLE_DROP_MS) buffers.delete(id);
  };

  const newestFirst = (agentId: string): ToolCall[] => [...(buffers.get(agentId)?.calls ?? [])].reverse();

  /** Running calls, oldest first; none for a stale agent, and none past RUNNING_MAX_MS. */
  const runningOf = (agentId: string, stale: boolean): RunningToolCall[] => {
    const now = clock();
    if (stale) return [];
    return [...(buffers.get(agentId)?.running.values() ?? [])]
      .filter((r) => now - Date.parse(r.at) <= RUNNING_MAX_MS)
      .sort((a, b) => a.at.localeCompare(b.at));
  };

  const bufferOf = (agentId: string, now: number): Buffer => {
    pruneIdle(now);
    const buf = buffers.get(agentId) ?? { calls: [], running: new Map(), touchedAt: now };
    buf.touchedAt = now;
    buffers.set(agentId, buf);
    return buf;
  };

  return {
    /** Appends a batch (oldest first) for the agent; 404 unknown agent. Off / removed agent: nothing kept. */
    add(agentId: string, calls: ToolCallInput[]): ToolCallsPostResult {
      const agent = deps.agents.mustGet(agentId);
      const enabled = enabledFor(agent.projectId);
      if (!enabled || agent.removedAt !== null) {
        buffers.delete(agentId);
        return { agentId, enabled, calls: [], running: [], accepted: 0 };
      }
      const buf = bufferOf(agentId, clock());
      for (const c of calls) {
        seq += 1;
        const toolUseId = c.toolUseId ?? null;
        const started = toolUseId === null ? undefined : buf.running.get(toolUseId);
        // Without a duration from the hook, the time since its start.
        const ms = c.ms ?? (started ? Math.max(0, Date.parse(c.at) - Date.parse(started.at)) : null);
        if (toolUseId !== null) buf.running.delete(toolUseId);
        buf.calls.push({
          id: String(seq),
          tool: c.tool,
          summary: c.summary,
          ms,
          status: c.status,
          at: c.at,
          toolUseId,
        });
      }
      if (buf.calls.length > TOOL_CALLS_PER_AGENT) buf.calls.splice(0, buf.calls.length - TOOL_CALLS_PER_AGENT);
      ctx.emit({ type: 'agent.tool_calls', projectId: agent.projectId, agentId });
      return {
        agentId,
        enabled,
        calls: newestFirst(agentId),
        running: runningOf(agentId, agent.staleAt !== null),
        accepted: calls.length,
      };
    },

    /**
     * A call has started (PreToolUse). Off / removed agent: nothing kept. A start that arrives after its end (the hooks
     * race) is ignored, so it never stays running. 404 unknown agent.
     */
    start(agentId: string, input: ToolCallStartInput): { agentId: string; enabled: boolean } {
      const agent = deps.agents.mustGet(agentId);
      const enabled = enabledFor(agent.projectId);
      if (!enabled || agent.removedAt !== null) {
        buffers.delete(agentId);
        return { agentId, enabled };
      }
      const buf = bufferOf(agentId, clock());
      if (buf.calls.some((c) => c.toolUseId === input.toolUseId)) return { agentId, enabled };
      buf.running.set(input.toolUseId, input);
      if (buf.running.size > TOOL_CALLS_PER_AGENT) {
        const oldest = [...buf.running.values()].sort((a, b) => a.at.localeCompare(b.at))[0];
        if (oldest) buf.running.delete(oldest.toolUseId);
      }
      ctx.emit({ type: 'agent.tool_calls', projectId: agent.projectId, agentId });
      return { agentId, enabled };
    },

    /** The session stopped: no call of this agent is running any more (Stop hook). 404 unknown agent. */
    clearRunning(agentId: string): void {
      const agent = deps.agents.mustGet(agentId);
      const buf = buffers.get(agentId);
      if (!buf || buf.running.size === 0) return;
      buf.running.clear();
      ctx.emit({ type: 'agent.tool_calls', projectId: agent.projectId, agentId });
    },

    /** The agent's buffered calls, newest first; 404 unknown agent. Off / removed agent: [] (buffer dropped). */
    list(agentId: string): ToolCallsResult {
      const agent = deps.agents.mustGet(agentId);
      const enabled = enabledFor(agent.projectId);
      if (!enabled || agent.removedAt !== null) {
        buffers.delete(agentId);
        return { agentId, enabled, calls: [], running: [] };
      }
      return { agentId, enabled, calls: newestFirst(agentId), running: runningOf(agentId, agent.staleAt !== null) };
    },

    /** Drops an agent's buffer (agent cleanup). */
    drop(agentId: string): void {
      buffers.delete(agentId);
    },

    /** Number of agents with a buffer (tests). */
    get size(): number {
      return buffers.size;
    },
  };
}

export type ToolCallsService = ReturnType<typeof createToolCallsService>;
