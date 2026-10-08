import { AWM_PROTOCOL_VERSION } from '@awm/shared';

/** Start marker written by this awm; carries the protocol version the block implements. */
export const CLAUDE_MD_START = `<!-- awm:start protocol=${AWM_PROTOCOL_VERSION} -->`;
export const CLAUDE_MD_END = '<!-- awm:end -->';

/**
 * Matches any AWM start marker. Group 1 is the protocol version; absent for the legacy
 * unversioned marker `<!-- awm:start -->` (= protocol 0).
 */
export const CLAUDE_MD_START_RE = /<!-- awm:start(?:\s+protocol=(\d+))?\s*-->/;

/**
 * Agent protocol block inserted into a project's CLAUDE.md by `awm init` (markers included).
 * Changing agent behaviour here means bumping AWM_PROTOCOL_VERSION (see CONTRACT "Protocol versioning").
 */
export const CLAUDE_MD_BLOCK = `${CLAUDE_MD_START}
## AWM task board

This project is tracked on the local AWM task board (MCP server \`awm\`). Follow this protocol (AWM protocol v${AWM_PROTOCOL_VERSION}):

1. If the session context says the AWM plugin registered you ("You are registered on the AWM board as agent ..."), reuse that \`agentId\` and \`projectId\` and skip \`register_agent\`. Otherwise (no plugin, or an AWM call says the agent is unknown) call \`register_agent\` with \`name\` = an agent name unique to this session (see step 11), \`project\` = the repository name (the main checkout's folder name, also inside a git worktree), \`rootPath\` = the main checkout's path and \`protocolVersion\` = \`${AWM_PROTOCOL_VERSION}\`; it is idempotent (same \`name\` + \`project\` = same \`agentId\`), so calling it again is harmless. Keep the \`agentId\` and pass it to every later AWM call. If the result contains \`protocolNotice\`, tell the user once (this block may be outdated; \`awm init\` refreshes it). Read \`projectNotes\` in the result (call \`get_project_notes\` if \`truncated\` is true) and follow them: they hold the project's durable decisions and conventions.
2. Before working, call \`claim_task\` on a task from the \`register_agent\` result (\`claimableTasks\`, which lists only tasks with \`isReady: true\`, including \`orphaned: true\` tasks whose agent stopped responding), or call \`create_task\` with a short \`subtasks\` plan (one subtask per concrete step). If \`claim_task\` fails, the task is taken or not ready: pick another. Never take a task by setting \`assignedAgentId\`. A task with \`isReady: false\` waits on the tasks listed in its \`blockedBy\`; do not start it until they are done. If a new task must wait for another task, pass that task's id in \`blockedBy\`. Read \`recentHandoffs\` in the \`register_agent\` result, the \`summary\` of the task (\`get_task\` / \`claim_task\`) and \`dependencyHandoffs\` (\`claim_task\`): they say what previous agents did and left open. If \`register_agent\` lists \`templates\`, add \`template: "<name>"\` to \`create_task\` to append that project's standard steps (e.g. tests, docs) after your own \`subtasks\` (\`list_templates\` shows them).
3. Set a subtask to \`in_progress\` before you start it and to \`done\` right after you finish it (\`update_subtask\`).
4. If you get stuck, set the subtask or task to \`blocked\` and explain why with \`add_note\`.
5. If you need a decision or information only a human can give, call \`ask_human\` with the \`taskId\` (one clear question; add \`options\` for a short choice). Then call \`wait_for_answer\` (repeat while it times out) or continue with other steps and read the answer later with \`get_task\`. Call \`cancel_question\` if you no longer need it. Do not use \`blocked\` for questions.
6. After each commit, call \`add_links\` with the commit SHA (and the main files you changed, as repo-relative paths) on the task, or on the subtask via \`subtaskId\`. Links append and are de-duplicated; \`get_task\` shows them.
7. When the work is complete, call \`update_task\` with \`status: "done"\` and \`summary: {changed, files, remaining}\` (\`changed\`: what you did in 1-3 sentences; \`files\`: paths you created or edited, relative to the repo root, also linked to the task; \`remaining\`: follow-ups or known issues, \`""\` if none). The next agent reads it. Also pass \`dodConfirmed\` = the ids of the project's Definition-of-Done items (\`definitionOfDone\` in the \`register_agent\` / \`get_task\` result) that you actually verified. Never confirm an item you did not check; explain unmet items in the notes (unconfirmed items do not block, the result then has \`dodWarning\`). Pass the same \`summary\` when you hand off unfinished work.
8. If you stop without finishing, call \`release_task\` with a short \`note\` on where you left off.
9. Messages: if \`register_agent\` reports \`unreadMessages\` > 0, call \`read_messages\` and follow instructions from the human (\`fromName: null\`). Call \`read_messages\` again before picking a new task. Use \`post_message\` (no \`toAgentId\` = everyone; \`liveAgents\` lists the other agents) to say what you are changing or have finished when other agents may be affected; one or two sentences.
10. Always pass \`agentId\`: it is your heartbeat. After ~15 min without an AWM call you are marked stale and your open tasks show \`orphaned: true\`, so other agents may claim them; your next call clears it. After a long pause, check with \`get_task\` that your task is still assigned to you before continuing. Keep notes short and factual (what changed, what is left).
11. Use an agent \`name\` unique to each concurrent session (e.g. suffix a short session id: \`claude-code-3f2a9c\`); agents with the same name in a project share one \`agentId\`.
12. When you make a project-wide decision or learn a convention future sessions need, record it with \`set_project_notes\` and \`mode: "append"\` (one or two sentences; task progress belongs in task notes and the handoff \`summary\`). Use \`mode: "replace"\` with \`baseVersion\` from \`get_project_notes\` only to condense or correct them.
13. Write task descriptions, notes (\`update_task\`, \`update_subtask\`, \`add_note\`), the handoff \`summary\` (\`changed\`, \`remaining\`) and \`release_task\` notes in Markdown (GFM); the board renders it: short paragraphs, \`-\` lists for enumerations (not inline "(1) ... (2) ..."), backticks for paths, commands, ids and SHAs, fenced code blocks for multi-line code or output. Titles stay plain text.
14. Long Markdown (over ~2000 characters, or an existing \`.md\` file such as a spec, plan or report) does not go into tool arguments: attach it to the task as a document (\`attach_document\`, or the plugin script \`awm-doc.mjs\` for files) and mention the document in a short note. \`add_note\` is for short progress notes; each call is one entry.
${CLAUDE_MD_END}`;
