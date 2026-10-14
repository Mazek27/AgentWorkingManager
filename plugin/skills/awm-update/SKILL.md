---
name: awm-update
description: This skill should be used when the AWM Stop hook says "AWM: versions changed" after a task was finished, when register_agent returns a protocolNotice, when the AWM session-start context shows a protocol mismatch line, or when the user says "awm update", "update the awm plugin", "AWM versions changed", "check AWM versions" or "refresh the AWM instructions". Compares the running and installed AWM plugin versions with the AWM server, tells the user what changed and what to do, and refreshes how this session and the project use AWM.
---

# AWM update: plugin or server versions changed

Run this after a whole task loop has ended (the task is `done`). The AWM Stop hook asks for it once per distinct change, right after a task is finished. Do not run it in the middle of a task unless the user asks.

The live MCP server instructions (first line `AWM agent protocol vN.`) are the authority on how to use AWM. The plugin's session-start text, its skills and the CLAUDE.md block written by `awm init` are cached copies tagged with the protocol version they implement. When versions drift, the copies are what goes stale.

## Steps

1. **Collect the versions.** Read every value; leave a value empty when it cannot be read instead of guessing.
   - **Running plugin:** the `AWM plugin v<x> (protocol <n>)` line of the AWM session-start context. This is the version this session loaded (hooks, skills, MCP config).
   - **Installed plugin:** the `awm@<marketplace>` entries in Claude Code's `installed_plugins.json`:
     ```sh
     node -e "const f=require('path').join(process.env.CLAUDE_CONFIG_DIR||require('os').homedir()+'/.claude','plugins','installed_plugins.json');const p=require(f).plugins||{};for(const k of Object.keys(p))if(k.startsWith('awm@'))for(const e of p[k])console.log(k,e.scope,e.version,e.projectPath||'')"
     ```
     Count the `user` entry and a `project`/`local` entry whose `projectPath` is the current repository.
   - **Server:** `GET <AWM url>/api/meta` (default `http://127.0.0.1:4000`, else `AWM_URL`) returns `{name, serverVersion, protocolVersion}`. With a token-protected server, send `Authorization: Bearer $AWM_TOKEN`. A 404 means a server older than protocol versioning (protocol 0).
   - **Project CLAUDE.md:** a `<!-- awm:start protocol=<n> -->` marker means `awm init` wrote an AWM block for protocol `<n>`. A bare `<!-- awm:start -->` is protocol 0.

2. **Tell the user what changed.** Use one line per change, each with the action that fixes it, and nothing else. When nothing differs, say so in one line and stop.

   | Finding | Meaning | Action |
   |---|---|---|
   | installed plugin > running plugin | a newer plugin is on disk, but this session still runs the old hooks and skills | `/reload-plugins`, or restart Claude Code |
   | server protocol > plugin protocol | the plugin is outdated | `/plugin` → `awm` → Update (or `claude plugin marketplace update awm` and then `claude plugin update awm@awm`), then `/reload-plugins`. Until then, follow the live MCP instructions where they differ. |
   | server protocol < plugin protocol, or `/api/meta` 404 | the AWM server is outdated | rebuild and restart AWM: `docker compose up -d --build` in the AWM repo when it runs in Docker, else `pnpm build && pnpm serve`. Ask before restarting a server other sessions use. |
   | server version changed during the session, same protocol | the server was redeployed | usually nothing; if AWM tools fail, reconnect with `/mcp` |
   | CLAUDE.md block protocol < server protocol | the project's protocol block is stale | `awm init <repo>` (or `pnpm awm init <repo>` in the AWM checkout) rewrites the block |

   Updating, reloading and restarting are the user's actions. Do not run `claude plugin ...`, restart Claude Code or restart the server yourself unless the user says so.

3. **Refresh how you use AWM.** Do this only for what actually changed:
   - **Protocol changed** (server protocol differs from the one you registered with): call `register_agent` again with the same `name`, `project` and `rootPath`, `repoUrl` and `protocolVersion` = the server's `protocolVersion`. Read the result: no `protocolNotice` means the handshake is current. From now on, follow the MCP server instructions for that version. Where the cached session-start text or the `awm-start` / `awm-plan` skills disagree with them, the MCP instructions win.
   - **Stale CLAUDE.md block:** offer to run `awm init` for the repository and ask first, since it edits a tracked file. Never hand-edit the text between the `awm:start` / `awm:end` markers.
   - **Your own notes:** if your memory files or the project's CLAUDE.md (outside the AWM block) describe AWM usage that no longer holds, such as old tool names, an old protocol version or old install steps, update or remove those lines. Ask before editing files under version control.
   - **Other agents:** if the protocol changed and `liveAgents` lists other agents in the project, `post_message` once (no `toAgentId`) in one sentence: what changed and that they should reload the plugin or re-register.

4. **Close.** In one line, report which versions you checked, what changed and what the user still has to do. Do not repeat this skill in the same session unless the Stop hook reports a different change.

## Notes

- Pass `agentId` to every AWM call, as always. This skill does not claim tasks and does not change task status.
- The plugin version lives in `plugin/.claude-plugin/plugin.json`. The protocol version is `PROTOCOL_VERSION` in the plugin's `hooks/scripts/lib.mjs`, and it must equal the server's `AWM_PROTOCOL_VERSION`.
