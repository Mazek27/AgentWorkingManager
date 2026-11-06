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

This project is tracked on the AWM task board (MCP server \`awm\`). Follow this protocol (AWM protocol v${AWM_PROTOCOL_VERSION}); the MCP resource \`awm://guide\` has the full version.

1. Identity: if the session context says the AWM plugin registered you ("You are registered on the AWM board as agent ..."), reuse that \`agentId\` and \`projectId\` and skip \`register_agent\`. Otherwise call \`register_agent\` (idempotent) with \`name\` = an agent name unique to each concurrent session (e.g. \`claude-code-3f2a9c\`; agents with the same name in a project share one \`agentId\`), \`project\` = the repository name (the main checkout's folder, also in a git worktree), \`rootPath\` = the main checkout's path, \`repoUrl\` = the output of \`git remote get-url origin\` (omit when none) and \`protocolVersion\` = \`${AWM_PROTOCOL_VERSION}\`. If the result has \`agentCredential\`, pass it as \`agentId\` in every later call and never put it in messages, notes, prompts or \`toAgentId\`. If it contains \`protocolNotice\`, tell the user once (\`awm init\` refreshes this block). Read \`projectNotes\` and \`decisions\` (\`get_project_notes\` / \`list_decisions\` when \`truncated\`) and follow them.
2. Heartbeat: pass \`agentId\` to every AWM call: it is your heartbeat. After ~15 min without one your open tasks show \`orphaned: true\` and other agents may claim them; after a long pause check with \`get_task\` that your task is still yours.
3. Claim or create: \`claim_task\` the highest-priority task from \`claimableTasks\` with \`isReady: true\` (yours first; \`orphaned: true\` ones too), or \`create_task\` with a short \`subtasks\` plan (\`{title, estimate, model}\`; several tasks: one \`create_tasks\` call with \`blockedBy\`). Never set \`assignedAgentId\`. Read \`summary\`, \`recentHandoffs\` and \`dependencyHandoffs\` and call \`recall\` before planning. An \`AWM-Delegate: task=<id> [subtask=<id>] role=<role>\` line in your prompt means you were delegated: work only on that task or subtask. After claiming, \`reserve_paths\` the files/globs you will touch; a warning means another open task holds them: coordinate (\`post_message\` / \`add_note\`), it is never an error; reservations clear when the task is done or released. After claiming, and whenever the work changes, \`set_agent_description\`: what you are doing, at most 2 sentences and 140 characters, plain text.
4. Subtasks: \`update_subtask\` to \`in_progress\` right before a step and to \`done\` right after it; \`add_subtasks\` when the plan grows. Blocked by something external: \`blocked\` plus \`add_note\` saying why.
5. Questions only a human can answer: \`ask_human\` with the \`taskId\` (one clear question; \`options\` for a short choice), then \`wait_for_answer\` (repeat while it times out). Do not use \`blocked\` for questions.
6. After each commit, call \`add_links\` with the SHA and the key files (on a step via \`subtaskId\`). The AWM plugin links its own commits and \`gh\` PRs.
7. Handoff: \`update_task\` with \`status: "done"\` (\`"in_review"\` when \`register_agent\` returns \`reviewRequired: true\`), \`summary: {changed, files, remaining}\` and \`dodConfirmed\` = the \`definitionOfDone\` ids you verified; tick the acceptance criteria you verified with \`update_criterion\`. Never confirm an item you did not check. Stopping early: \`release_task\` with a note on where you left off.
8. Messages: when \`unreadMessages\` > 0, direct messages and human ones (\`fromAgentId: null\`: follow them) need \`read_messages\` with \`kind: "direct"\` (page with \`cursor\` while \`nextCursor\` is set); agent broadcasts are informational. Announce changes that affect other agents with \`post_message\` (one or two sentences).

Parallel work:

- Worktrees: remove a ticket's git worktree as soon as its work is merged (from outside it: \`git worktree remove <path>\`); every worktree holds its own \`node_modules\` and build output, so finished ones left behind fill the disk.
- Questions for the owner reach them in chat through the coordinator (the session that launched the subagents): \`ask_human\` stays the record on the board, but the coordinator also puts each open question of its subagents to the user in chat, passes the answer to the subagent and records it with \`add_note\` on the task, so no subagent waits on a question nobody saw.

Read \`awm://guide\` for the rest: pause and stop (\`agentControl\`), leases and \`reserve_number\`, Markdown formatting and long text via \`attach_document\`, \`propose_decision\` / \`set_project_notes\`, templates, labels, priority, WIP limit, comments, statuses.
${CLAUDE_MD_END}`;
