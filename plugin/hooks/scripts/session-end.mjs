// SessionEnd: the session is over, so its running subtask timers are closed (the effort of a step that was never
// marked done still reaches the board; queued in the outbox when the server is down). The board needs no "stale"
// call: the agent goes silent and the server's stale sweep marks it and orphans its tasks after 15 minutes.
import { debug, flushSubtaskTimers, main } from './lib.mjs';

await main(async (input) => {
  if (!input.session_id || input.agent_id) return;
  const n = await flushSubtaskTimers(input.session_id, input.transcript_path);
  if (n > 0) debug(`session end: ${n} subtask timer(s) flushed`);
});
