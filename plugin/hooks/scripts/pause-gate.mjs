// PreToolUse on every tool: the pause gate (CONTRACT "Agent pause and stop"). While a human has paused this agent
// or asked it to stop on the board, every tool except the AWM MCP tools is denied with the reason, so the agent can
// still report and release its task (add_note, release_task) but does no other work. The state is read from the
// board at most every CONTROL_RECHECK_MS per agent (GET /api/agents/:id, cached in the session state; the heartbeat
// and capture-state refresh the cache too). A subagent is gated by its own agentId (a subagent the plugin gave an
// agent); an unknown one, a session without an agent, an unreachable board or any error: no output (fail-open).
// `"hooks": {"pauseGate": false}` in .claude/awm.json turns it off.
// Inside a subagent it is also the mechanical heartbeat of the agents waiting on it (heartbeatAncestors: the parent
// orchestrator's agent and the session's, at most every 3 min; AWM-534), so a long implementer run does not leave
// its orchestrator idle-removed or stale. `"hooks": {"subagents": false}` turns that part off.
import {
  agentControlOf,
  controlDenyReason,
  emit,
  heartbeatAncestors,
  isAwmTool,
  loadState,
  loadSubagent,
  main,
  sessionActor,
} from './lib.mjs';
import { hookEnabled } from './settings.mjs';

await main(async (input) => {
  const sessionId = input.session_id;
  if (!sessionId) return;
  const cwd = input.cwd || process.cwd();
  const state = loadState(sessionId);
  const beats = input.agent_id && hookEnabled(cwd, 'subagents') ? heartbeatAncestors(input, state) : null;
  try {
    await gate(input, sessionId, cwd, state);
  } finally {
    await beats;
  }
});

async function gate(input, sessionId, cwd, state) {
  if (isAwmTool(input.tool_name)) return;
  if (!hookEnabled(cwd, 'pauseGate')) return;
  // Pause is per agent: a subagent without its own agent is not gated by its parent's pause.
  if (input.agent_id && !loadSubagent(sessionId, input.agent_id)) return;
  const { agentId } = sessionActor(input, state);
  if (!agentId || (input.agent_id && agentId === state.agentId)) return;
  const control = await agentControlOf(sessionId, state, agentId);
  if (!control) return;
  emit({
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: 'deny',
      permissionDecisionReason: controlDenyReason(control),
    },
  });
}
