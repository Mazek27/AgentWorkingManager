---
name: awm-plan
description: This skill should be used when the user asks to "plan this", "awm plan", "create a task for", "break this down into steps", "track this work on the board" or describes new work (a spec, feature or bug) that should be tracked on the AWM (AgentWorkingManager) task board. Turns a description into an AWM task with a subtask plan and starts the first step.
---

# AWM plan: turn a description into a tracked task

Create an AWM task with a concrete subtask plan from the user's spec, then start executing it. The protocol basics (identity, heartbeat, statuses, links, handoff) are in the MCP instructions; the full text is `awm://guide`.

## Steps

1. **Registration.** Reuse the agentId/projectId this session has. Only if there is none, call `register_agent` (`name` = per-session name from the session-start context, `project` = repository name or `.claude/awm.json` "project", `rootPath`, `repoUrl`, `protocolVersion` = `57`). Show `protocolNotice` in one line; read unread messages (a human's, `fromAgentId: null`, win).

2. **Understand the work.** Read `projectNotes` and `decisions` and follow them; check `recentHandoffs` for related follow-ups; call `recall` with the topic; read the spec and relevant code. Ask at most one clarifying question, only if the goal is genuinely ambiguous.

3. **Write the plan: 3-12 subtasks**, each starting with a verb, concrete, independently checkable, ordered by execution, ending with a verification step (and "Verify Definition of Done" when the project has one). "Add sync endpoint to tasks router" beats "Backend work".
   - **Estimate** each step honestly: `S` (~30 min), `M` (~2 h), `L` (~8 h), `XL` (~1 day) or minutes; also the task (`estimate`).
   - **Model (required)** per step, used to launch its subagent: `haiku` mechanical (renames, version bumps, running scripts), `sonnet` implementation by default, also across many files, `opus` only where a mistake is costly and tests would not catch it (data migrations, concurrency, security), `fable` (twice the price of opus) only when asked for by name, never a default. Pass items as `{title, estimate, model}`; a `modelWarning` in the result means fix the named steps with `update_subtask` `model`.

4. **Create the task** with `create_task`: `projectId`, `agentId`, short imperative plain-text `title` (under ~70 chars), optional Markdown `description` (what and why), `subtasks`.
   - Waits on an open task: `blockedBy` (do not start until `isReady: true`). Only overlaps one: `link_tasks` (`relates`; `duplicates` + `close: true` for the same work), no `blockedBy`.
   - Several tasks: ONE `create_tasks` with items in order, each with a `key`; `blockedBy` may use keys. It is all-or-nothing and returns `{key, id, isReady, subtaskIds}` per item.
   - A spec file or text over ~2000 chars: short `description`, then `attach_document` / `awm-doc.mjs` (command line in the session-start context).
   - **Templates:** when one fits (`feature`, `bugfix`; `list_templates`), pass `template` and give only task-specific steps (the template's are appended and count toward 3-12). `.claude/awm.json` `defaults.template` / `defaults.milestone` apply unless the user names others. If the template is a playbook (`list_templates` shows `params` and `verification`), pass `templateParams: {name: value}` for its required params instead of hand-writing its steps; its verification items become the last `Verify:` subtasks. `set_template` only when asked.
   - **Criteria:** conditions the request states ("it must ...") go in `criteria` (short, observable); never invent them.
   - **Priority/labels/fields:** `priority` (`p0` urgent .. `p3` low, default `p2`) only when the user states urgency; `labels` only names from the project's labels; `fields: {"<name>": value}` for custom fields that fit (required ones must be given; ask the user if unknown). Never invent a label or field; `set_label` / `define_field` only when asked.

5. **Confirm briefly:** the numbered plan with estimates and models and the `#id`, two to five lines. Proceed at once unless the user asked to wait.

6. **Begin.** `isReady: false`: do not start, name the blockers and offer one of them.
   - **Delegate** (default): create the task with `assign: false` (or `release_task` it right after) and hand it via `/awm:awm-delegate` ("Orchestrating a planned task") to one `awm:implementer` that works the subtasks (flat); `awm:orchestrator` only with 3+ subtasks estimated above 8 h in total. It owns status, commits and handoff; say in one line you are launching it, then read and relay its handoff.
   - **Inline** (one or two short steps, docs/config only, or on request): keep the task, set the first subtask `in_progress` and work.

## Executing inline

- Follow the protocol: statuses per step, `add_links` after commits (a PR opened another way: `prs: [url]` on the task only), `ask_human` + `wait_for_answer`, handoff with `summary`, `dodConfirmed`, criteria, or `release_task`.
- New steps: `add_subtasks`; rename with `update_subtask` `title`, no duplicates.
- A subagent for a step: `/awm:awm-delegate`.
- Project-wide decision: `propose_decision` (`supersedes` = number of the accepted one it replaces; do not wait for the verdict). Small conventions: `set_project_notes` `mode: "append"`, one or two sentences (`replace` only with `baseVersion`).
- Notes short and factual; Markdown (GFM) except titles.
- Follow-ups from `remaining`: one `create_tasks` with `agentId` and `assign: false` (unassigned, your project), referencing the finished `#id`; skip ones that already have a task (`list_tasks`: MCP returns at most 25 compact items per page, `limit` / `cursor` = `nextCursor`, `compact: false` for fuller items).
