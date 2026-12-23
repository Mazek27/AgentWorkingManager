// PostToolUse / PostToolUseFailure on every tool: the live tool-call trace (CONTRACT "Tool-call trace"), opt-in per
// project. A no-op unless the session state says the project has `toolTrace` on (from the register_agent result,
// stored by session-start / capture-state / the hook registration). Otherwise appends {tool, summary, ms, status, at}
// for the acting agent (a subagent's own agent when it has one) to a buffer file and sends the buffer as one batch
// at once when the call has a tool_use_id (it ends a running call on the map), else when it holds 20 calls or its
// oldest call is 5 s old (lib/tool-trace.mjs); the Stop hook sends the rest. Never arguments or results.
import { appendRecord, flushBuffer, traceRecord } from './lib/tool-trace.mjs';
import { loadState, main, sessionActor } from './lib.mjs';

await main(async (input) => {
  const sessionId = input.session_id;
  if (!sessionId || !input.tool_name) return;
  const state = loadState(sessionId);
  if (state.toolTrace !== true) return;
  const { agentId } = sessionActor(input, state);
  if (!agentId) return;
  const record = traceRecord(input);
  if (!record || !appendRecord(sessionId, agentId, record)) return;
  await flushBuffer(sessionId, agentId, { force: record.toolUseId !== undefined });
});
