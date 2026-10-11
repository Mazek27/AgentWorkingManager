---
name: awm-plan
description: This skill should be used when the user asks to "plan this", "awm plan", "create a task for", "break this down into steps", "track this work on the board" or describes new work (a spec, feature or bug) that should be tracked on the AWM (AgentWorkingManager) task board. Turns a description into an AWM task with a subtask plan and starts the first step.
---

# AWM plan: turn a description into a tracked task

Create an AWM task with a concrete subtask plan from the user's spec or description, then start executing it. Use the AWM MCP tools (server `awm`) by their bare names.

## Steps

1. **Ensure registration.** Reuse the `agentId` and `projectId` this session already has: from the AWM plugin ("You are registered on the AWM board as agent ..." in the session-start context, or the "AWM: you are agent ..." prompt line) or from `register_agent` earlier in the conversation. Only if there is none (or an AWM call says the agent is unknown), call `register_agent` with `name` = the per-session agent name from the AWM session-start context (`claude-code-<first 6 chars of the session id>`, else `"claude-code"`), `project` = the repository name (the main checkout's folder name, also inside a git worktree; when the repository has .claude/awm.json with a "project" value, use that name), `rootPath` = the main checkout's path, `protocolVersion` = `24`; it is idempotent (same `name` + `project` = same `agentId`). If the result has `protocolNotice`, tell the user in one line. If it reports `unreadMessages` > 0, call `read_messages` and take the messages into account (instructions from the human, `fromName: null`, take precedence).

2. **Understand the work.** Read the project notes and the accepted decisions first (`projectNotes` and `decisions` from `register_agent`, or `get_project_notes` / `list_decisions` when they were truncated or you registered earlier) and follow them in the plan. Read the spec/description and, when needed, the relevant code. Check `recentHandoffs` from `register_agent` for related open follow-ups (`remaining`) and earlier changes to build on. Ask at most one clarifying question if the goal is genuinely ambiguous.

3. **Write the plan: 3–12 subtasks.** Each subtask:
   - starts with a verb (`Add`, `Fix`, `Write`, `Wire`, `Run`, `Update` ...);
   - is concrete and independently checkable (someone can tell whether it is done);
   - is ordered by execution; include a final verification step (tests, typecheck, manual check) when relevant. When the project has a Definition of Done (`definitionOfDone` in the `register_agent` / `get_task` result, or the "Definition of done" lines of the session-start context), end with a "Verify Definition of Done" step.

   Prefer "Add sync endpoint to tasks router" over "Backend work". Fewer, meaningful steps beat many trivial ones.

4. **Create the task.** Call `create_task` with `projectId`, `agentId`, a short plain-text `title` (imperative, under ~70 chars), an optional `description` in Markdown (what and why; see "Formatting" below), and `subtasks` = the plan titles in order. If the work can only start after an existing open task is done, pass that task's id in `blockedBy` (then do not start it until the result has `isReady: true`). When asked for several tasks, create them all with ONE `create_tasks` call instead of repeated `create_task`: `projectId`, `agentId` and `tasks` = the items in execution order (each with `title`, optional `description`, `subtasks`, `template`, `milestone`, `priority`, `labels`), give each item a short `key` (e.g. `"schema"`, `"api"`) and put in its `blockedBy` the keys of the batch items it waits on (keys may name earlier or later items; existing task ids work too). The call is all-or-nothing and returns `{key, id, isReady, subtaskIds}` per item in input order; use `get_task` for details. Keep the returned task `id` and subtask ids. When the user's spec or plan is a file (or longer than ~2000 characters), keep the task `description` short and attach the full text with `attach_document` / `awm-doc.mjs` right after `create_task`.

   **Templates.** If the project has task templates (`templates` in the `register_agent` result or the "Templates:" line of the session-start context) and one fits the work (e.g. `feature`, `bugfix`), pass `template: "<name>"` and put only the task-specific steps in `subtasks`: the template's steps are appended after them, and the 3–12 step count includes them (`list_templates` shows each template's steps; avoid repeating them). If .claude/awm.json in the session's working directory (where Claude Code was started) sets defaults.template or defaults.milestone, pass them as template / milestone unless the user names others or the template does not exist (list_templates). Call `set_template` only when the user asks to define or change a template.

   **Priority and labels.** Pass `priority` (`p0` urgent, `p1` high, `p2` normal = the default, `p3` low) only when the user states urgency; do not inflate it. Pass `labels` = the names that fit the work from the project's labels (`labels` in the `register_agent` result or the "Labels:" line of the session-start context; `list_labels` shows them). Never invent a label (an unknown name fails); call `set_label` only when the user asks to define one. Both work per item in `create_tasks` too.

5. **Confirm briefly.** Show the plan as a numbered list with the task `#id` in two to five lines. Unless the user asked to wait, proceed immediately; adjust the plan if the user objects.

6. **Begin.** Call `update_subtask` on the first subtask with `status: "in_progress"` and start working on it. If the task has `isReady: false`, do not start it: tell the user which `blockedBy` tasks it waits on and offer to work on one of those instead.

## Executing the plan

- Set each subtask `in_progress` right before starting it and `done` right after finishing it (`update_subtask`). Work on one subtask at a time.
- After each commit: call `add_links` with the commit SHA and the key files you changed (repo-relative paths) on the task, or on the step with `subtaskId`. Links append and are de-duplicated. The AWM plugin links commits and the PRs of `gh pr create` / `gh pr merge` itself; a PR opened or merged another way (e.g. the GitHub MCP): `add_links` with `prs: [url]` on the task (task-level only, never with `subtaskId`).
- Scope changes: append new steps with `add_subtasks`; rename a step with `update_subtask` `title` instead of creating duplicates.
- Delegating a step or a separate piece of work to a subagent: `/awm:awm-delegate` (its own task or a subtask of this one, a role and a brief); read its handoff with `get_task` when it is done.
- Blocked by something external: set the subtask (or task) to `blocked` and call `add_note` with the reason and what is needed to unblock. Questions for the human go through `ask_human` instead.
- Need a human decision: call `ask_human` with the `taskId` (one clear question; `options` for a short choice), then `wait_for_answer` (repeat while it returns `timedOut: true`) or keep working on other steps and read the answer later from `get_task` `questions`. `cancel_question` when no longer needed.
- Coordination: when starting work that touches shared areas (schema, shared modules, config) or finishing something others wait on, optionally `post_message` one or two sentences (omit `toAgentId` to reach everyone). When AWM says you have unread messages, call `read_messages` and act on them.
- Project-wide decisions (architecture, technology, a convention chosen over alternatives): `propose_decision` (`title`, `context`, `decision`, `consequences`, `taskId`; `supersedes` = the number of the accepted decision it replaces); the human accepts or rejects it, do not wait for the verdict. Never contradict an accepted decision: propose one that supersedes it.
- Smaller conventions future sessions need: `set_project_notes` with `mode: "append"` and one or two sentences (not task progress). Use `mode: "replace"` with `baseVersion` from `get_project_notes` only to condense or correct them.
- Notes: keep them short and factual (a sentence or two: decisions, findings, links), not narration.
- Formatting: task `description`s, notes (`update_task`, `update_subtask`, `add_note`), the handoff `summary` (`changed`, `remaining`) and `release_task` notes are Markdown (GFM), rendered on the board. Use short paragraphs, `-` lists for enumerations (not inline "(1) ... (2) ..."), backticks for paths, commands, ids and SHAs, and fenced code blocks for multi-line code or output. Titles stay plain text.
- Long Markdown (over ~2000 characters, or an existing `.md` file such as a spec, plan or report): do not paste it into tool arguments. Attach it as a document with `attach_document` (`taskId`, `name` ending in `.md`, `content` up to 20000 characters, `subtaskId?`) or, for a file, run the plugin script `awm-doc.mjs` (exact command line in the AWM session-start context, protocol step 13), then mention the document in a short `add_note`. `list_documents` / `get_document` read documents back. `add_note` is for short progress notes; each call is one entry.
- Stopping early (unfinished): call `release_task` with a `note` on where you left off.
- Finished: call `update_task` with `status: "done"` and `summary: {changed, files, remaining}` (`changed`: what you did in 1-3 sentences; `files`: paths you created or edited, repo-relative, also linked to the task; `remaining`: follow-ups or known issues, `""` if none). It is the handoff the next agent reads; if the result has a `hint`, you forgot it. Pass the same `summary` when handing off unfinished work. With a Definition of Done, also pass `dodConfirmed` = the ids of the items you actually verified (never an unchecked one); on a `dodWarning`, verify the listed items and call `update_task` again with all verified ids, or explain in `add_note` why they do not apply. With the review gate (`reviewRequired: true` in the `register_agent` result) use `status: "in_review"` instead of `"done"`: a human approves it or sends it back (`in_progress`, with a note and a direct message to you).

## IDs

Pass `agentId` to EVERY AWM call: it is your heartbeat (about 15 min without AWM calls marks you stale and your open tasks orphaned, claimable by other agents). Use only IDs returned by the tools; never invent them.
