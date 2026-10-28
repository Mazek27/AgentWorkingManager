// PostToolUse on Edit / Write / MultiEdit / NotebookEdit: advisory warning when the edited file lies under a path
// reserved (reserve_paths) by ANOTHER open task of the project. Never blocks: exit 0, the warning goes to stderr and
// as additionalContext (so the model sees it). Reservations are cached per session for ~60 s. Fail-open: no project
// id, an old server (404), unreachable board or a path outside the checkout -> nothing.

import { cachedReservations, findConflict, repoRelativePath } from './lib/path-reservations.mjs';
import { emit, loadState, main, sessionActor } from './lib.mjs';

await main(async (input) => {
  const sessionId = input.session_id;
  if (!sessionId) return;
  const ti = input.tool_input || {};
  const file = ti.file_path || ti.notebook_path;
  const state = loadState(sessionId);
  if (!file || !state.projectId) return;
  const rel = repoRelativePath(file, input.cwd);
  if (!rel) return;
  const actor = sessionActor(input, state);
  const hit = findConflict(rel, await cachedReservations(sessionId, state.projectId), actor.taskId);
  if (!hit) return;
  const text = `AWM: ${rel} is reserved by ${hit.taskKey || hit.taskId} (${hit.pattern}); coordinate before editing.`;
  process.stderr.write(`${text}\n`);
  emit({ hookSpecificOutput: { hookEventName: 'PostToolUse', additionalContext: text } });
});
