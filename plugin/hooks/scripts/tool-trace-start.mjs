// PreToolUse on every tool: tells the board a call has started (CONTRACT "Tool-call trace"), opt-in per project. A no-op
// unless the project has `toolTrace` on (session state; while off, re-read from the board every 50 s). Sends only {toolUseId, tool, summary, at}, never
// arguments, and never blocks the tool: a failed send is dropped.
import { sendStart, startRecord, traceEnabled } from './lib/tool-trace.mjs';
import { loadState, main, sessionActor } from './lib.mjs';

await main(async (input) => {
  const sessionId = input.session_id;
  if (!sessionId || !input.tool_name) return;
  const state = loadState(sessionId);
  if (!(await traceEnabled(sessionId, state))) return;
  const { agentId } = sessionActor(input, state);
  if (!agentId) return;
  const record = startRecord(input);
  if (record) await sendStart(sessionId, agentId, record);
});
