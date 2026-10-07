export const CLAUDE_MD_START = '<!-- awm:start -->';
export const CLAUDE_MD_END = '<!-- awm:end -->';

/** Agent protocol block inserted into a project's CLAUDE.md by `awm init` (markers included). */
export const CLAUDE_MD_BLOCK = `${CLAUDE_MD_START}
## AWM task board

This project is tracked on the local AWM task board (MCP server \`awm\`). Follow this protocol:

1. At session start call \`register_agent\` with \`project\` = this folder's name and \`rootPath\` = the current working directory. Keep the returned \`agentId\` and pass it to every later AWM call.
2. Before working, either pick an open task from the \`register_agent\` result or call \`create_task\` with a short \`subtasks\` plan (one subtask per concrete step).
3. Set a subtask to \`in_progress\` before you start it and to \`done\` right after you finish it (\`update_subtask\`).
4. If you get stuck, set the subtask or task to \`blocked\` and explain why with \`add_note\`.
5. When the work is complete, call \`update_task\` with \`status: "done"\` and a final summary in the notes.
6. Always pass \`agentId\`. Keep notes short and factual (what changed, what is left).
7. Use an agent \`name\` unique to each concurrent session (e.g. suffix a short session id: \`claude-code-3f2a9c\`); agents with the same name in a project share one \`agentId\`.
${CLAUDE_MD_END}`;
