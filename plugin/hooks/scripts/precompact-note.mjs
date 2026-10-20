// PreCompact (manual/auto): append a note with the latest TodoWrite snapshot to the current AWM task,
// so progress survives context compaction. An unreachable server -> the note is queued in the outbox (sendOrQueue)
// and posted later with its original time.
import { readFileSync } from 'node:fs';
import { debug, loadState, main, sendOrQueue } from './lib.mjs';

const MARK = { completed: '[x]', in_progress: '[~]', pending: '[ ]' };
const MAX_TODOS = 60;
const MAX_TEXT = 19000; // AddNoteInput.text max is 20000

/** Finds the input.todos of the LAST TodoWrite tool_use in a JSONL transcript (best effort). */
function lastTodos(transcriptPath) {
  if (!transcriptPath) return null;
  let raw;
  try {
    raw = readFileSync(transcriptPath, 'utf8');
  } catch (err) {
    debug(`transcript unreadable: ${err.message}`);
    return null;
  }
  const lines = raw.split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i];
    if (!line.includes('"TodoWrite"')) continue;
    let entry;
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }
    const content = entry && entry.message && entry.message.content;
    if (!Array.isArray(content)) continue;
    for (let j = content.length - 1; j >= 0; j--) {
      const block = content[j];
      if (
        block &&
        block.type === 'tool_use' &&
        block.name === 'TodoWrite' &&
        block.input &&
        Array.isArray(block.input.todos)
      ) {
        return block.input.todos;
      }
    }
  }
  return null;
}

await main(async (input) => {
  const state = loadState(input.session_id);
  if (!state.taskId) return;

  // TodoWrite list from the transcript; otherwise the TaskCreate/TaskUpdate titles + statuses tracked by todo-sync.
  let todos = lastTodos(input.transcript_path);
  if (!todos || todos.length === 0) {
    const titles = state.claudeTasks || {};
    const statuses = state.claudeTaskStatus || {};
    todos = Object.keys(titles)
      .sort((a, b) => Number(a) - Number(b))
      .map((n) => ({ content: titles[n], status: statuses[n] || 'pending' }));
  }
  const trigger = input.trigger || 'auto';
  let text = `Context compaction (${trigger}) at ${new Date().toISOString()}.`;
  if (todos && todos.length > 0) {
    const list = todos
      .slice(0, MAX_TODOS)
      .map((t) => `- ${MARK[t && t.status] || '[ ]'} ${String((t && t.content) || '').trim()}`)
      .join('\n');
    text += `\nTodo snapshot:\n${list}`;
    if (todos.length > MAX_TODOS) text += `\n- … ${todos.length - MAX_TODOS} more`;
  }

  await sendOrQueue(`/api/tasks/${encodeURIComponent(state.taskId)}/notes`, {
    method: 'POST',
    body: { text: text.slice(0, MAX_TEXT) },
    agentId: state.agentId,
    sessionId: input.session_id,
  });
});
