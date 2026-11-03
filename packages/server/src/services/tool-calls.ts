import {
  TOOL_CALLS_PER_AGENT,
  type ToolCall,
  type ToolCallInput,
  type ToolCallsPostResult,
  type ToolCallsResult,
} from '@awm/shared';
import type { AgentsService } from './agents.js';
import type { ServiceContext } from './context.js';
import type { ProjectsService } from './projects.js';

/** Buffers not written for this long are dropped on the next write (bounded memory without a sweeper). */
const IDLE_DROP_MS = 60 * 60 * 1000;

interface Buffer {
  calls: ToolCall[];
  touchedAt: number;
}

/**
 * Live tool-call trace (CONTRACT "Tool-call trace"): an in-memory ring of the last TOOL_CALLS_PER_AGENT finished
 * tool calls per agent, fed by the plugin's PostToolUse hook in batches. No table, no activity rows: the trace is a
 * live view, lost on restart and per process. Only the schema fields are kept (name, summary, ms, status, at), never
 * arguments or results. Batches of a project with `toolTrace` off are ignored. A removed agent's buffer is dropped.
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

  return {
    /** Appends a batch (oldest first) for the agent; 404 unknown agent. Off / removed agent: nothing kept. */
    add(agentId: string, calls: ToolCallInput[]): ToolCallsPostResult {
      const agent = deps.agents.mustGet(agentId);
      const enabled = enabledFor(agent.projectId);
      if (!enabled || agent.removedAt !== null) {
        buffers.delete(agentId);
        return { agentId, enabled, calls: [], accepted: 0 };
      }
      const now = clock();
      pruneIdle(now);
      const buf = buffers.get(agentId) ?? { calls: [], touchedAt: now };
      for (const c of calls) {
        seq += 1;
        buf.calls.push({ id: String(seq), tool: c.tool, summary: c.summary, ms: c.ms, status: c.status, at: c.at });
      }
      if (buf.calls.length > TOOL_CALLS_PER_AGENT) buf.calls.splice(0, buf.calls.length - TOOL_CALLS_PER_AGENT);
      buf.touchedAt = now;
      buffers.set(agentId, buf);
      ctx.emit({ type: 'agent.tool_calls', projectId: agent.projectId, agentId });
      return { agentId, enabled, calls: newestFirst(agentId), accepted: calls.length };
    },

    /** The agent's buffered calls, newest first; 404 unknown agent. Off / removed agent: [] (buffer dropped). */
    list(agentId: string): ToolCallsResult {
      const agent = deps.agents.mustGet(agentId);
      const enabled = enabledFor(agent.projectId);
      if (!enabled || agent.removedAt !== null) {
        buffers.delete(agentId);
        return { agentId, enabled, calls: [] };
      }
      return { agentId, enabled, calls: newestFirst(agentId) };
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
