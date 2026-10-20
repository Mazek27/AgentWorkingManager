// PreToolUse on every tool: the pause gate (CONTRACT "Agent pause and stop"). While a human has paused this agent
// or asked it to stop on the board, every tool except the AWM MCP tools is denied with the reason, so the agent can
// still report and release its task (add_note, release_task) but does no other work. The state is read from the
// board at most every CONTROL_RECHECK_MS per agent (GET /api/agents/:id, cached in the session state; the heartbeat
// and capture-state refresh the cache too). A subagent is gated by its own agentId (a subagent the plugin gave an
// agent); an unknown one, a session without an agent, an unreachable board or any error: no output (fail-open).
// `"hooks": {"pauseGate": false}` in .claude/awm.json turns it off.
import {
  agentControlOf,
  controlDenyReason,
  emit,
  isAwmTool,
  loadState,
  loadSubagent,
  main,
  sessionActor,
} from './lib.mjs';
import { hookEnabled } from './settings.mjs';

await main(async (input) => {
  const sessionId = input.session_id;
  if (!sessionId || isAwmTool(input.tool_name)) return;
  if (!hookEnabled(input.cwd || process.cwd(), 'pauseGate')) return;
  const state = loadState(sessionId);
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
});
