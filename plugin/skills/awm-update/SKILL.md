---
name: awm-update
description: >-
  This skill should be used when the AWM Stop hook says "AWM: versions changed" after a task was finished, when register_agent returns a protocolNotice, when the AWM session-start context shows a protocol mismatch line, or when the user says "awm update", "update the awm plugin", "AWM versions changed", "check AWM versions" or "refresh the AWM instructions". Compares the running and installed AWM plugin versions with the AWM server, tells the user what changed and what to do, and refreshes how this session and the project use AWM.
---

# AWM update: plugin or server versions changed

Run this after a task loop has ended (the task is `done`); the Stop hook asks once per distinct change. Not in the middle of a task unless the user asks.

The live MCP server instructions (first line `AWM agent protocol vN.`) are the authority; the session-start text, skills and the CLAUDE.md block from `awm init` are cached copies tagged with their protocol version and go stale when versions drift.

## Steps

1. **Collect the versions.** Leave a value empty when it cannot be read.
   - **Running plugin:** the `AWM plugin v<x> (protocol <n>)` line of the AWM session-start context. This is the version this session loaded (hooks, skills, MCP config).
   - **Installed plugin:** the `awm@<marketplace>` entries in Claude Code's `installed_plugins.json`:
     Read `~/.claude/plugins/installed_plugins.json` (under `$CLAUDE_CONFIG_DIR` when set); the `plugins` entries have `scope`, `version` and `projectPath`.
     Count the `user` entry and a `project`/`local` entry whose `projectPath` is the current repository.
   - **Server:** `GET <AWM url>/api/meta` (the board URL: `AWM_MCP_URL` without the `/mcp` suffix, else `AWM_URL`, default `http://127.0.0.1:4000`) returns `{name, serverVersion, protocolVersion, latestPluginVersion?}` (`latestPluginVersion` = the plugin released with that server). A 404 means a server older than protocol versioning (protocol 0).
   - **Project CLAUDE.md:** `<!-- awm:start protocol=<n> -->` = block for protocol `<n>`; a bare `<!-- awm:start -->` is protocol 0.

2. **Tell the user what changed.** One line per change with the action that fixes it. Nothing differs: say so and stop.

   | Finding | Meaning | Action |
   |---|---|---|
   | installed plugin > running plugin | a newer plugin is on disk, but this session still runs the old hooks and skills | restart Claude Code, or `/reload-plugins` and then `/clear` |
   | `latestPluginVersion` > installed plugin | the installed plugin is behind the release, even with the same protocol | `claude plugin marketplace update awm` and then `claude plugin update awm@awm`, then `/reload-plugins` and `/clear` |
   | server protocol > plugin protocol | the plugin is outdated | `/plugin` → `awm` → Update (or `claude plugin marketplace update awm` and then `claude plugin update awm@awm`), then `/reload-plugins` and `/clear`. Until then, follow the live MCP instructions where they differ. |
   | server protocol < plugin protocol, or `/api/meta` 404 | the AWM server is outdated | redeploy the board on the host that serves it as the AWM repo's docs/DEPLOY.md says (`scripts/deploy.mjs`, zero downtime; never `docker compose up --build` or stopping a colour by hand; from another machine see the AWM repo CLAUDE.md). Ask before redeploying a server other sessions use. |
   | server version changed during the session, same protocol | the server was redeployed | usually nothing; if AWM tools fail, reconnect with `/mcp` |
   | CLAUDE.md block protocol < server protocol | the project's protocol block is stale | `awm init <repo>` (or `pnpm awm init <repo>` in the AWM checkout) rewrites the block |

   Hooks run in a native client that only a session start downloads. After a plugin update, start a new session or `/clear`: with only `/reload-plugins` the hooks stay off until then.

   Updating, reloading and restarting are the user's actions: do not run `claude plugin ...` or restart Claude Code or the server unless told.

3. **Refresh how you use AWM.** Do this only for what actually changed:
   - **Protocol changed:** call `register_agent` again (same `name`, `project`, `rootPath`, `repoUrl`; `protocolVersion` = the server's); no `protocolNotice` means the handshake is current. Where cached text or skills disagree with the MCP instructions, the MCP instructions win.
   - **Stale CLAUDE.md block:** offer to run `awm init` for the repository and ask first, since it edits a tracked file. Never hand-edit the text between the `awm:start` / `awm:end` markers.
   - **Your own notes:** update or remove lines in your memory files or the project's CLAUDE.md (outside the AWM block) that describe outdated AWM usage; ask before editing tracked files.
   - **Other agents:** protocol changed and `liveAgents` non-empty: one `post_message` (no `toAgentId`): what changed and to reload the plugin or re-register.

4. **Close.** One line: versions checked, what changed, what the user still has to do. Do not repeat in this session unless the Stop hook reports a different change.

## Notes

- This skill claims no tasks and changes no task status.
- Plugin version: `plugin/.claude-plugin/plugin.json`; protocol: `PROTOCOL_VERSION` in the AWM repo's `crates/awm-client/src/text.rs` (= the server's `AWM_PROTOCOL_VERSION`).
