# AgentWorkingManager (AWM)

Local task board for Claude Code agents: MCP server + SQLite + live React UI. See README.md for usage.

## Layout

pnpm monorepo (`packages/*`):

- `shared` - zod schemas and TS types; the single source of truth for the server/web contract. Must be built before the others (`pnpm build` handles the order).
- `server` - Hono app, MCP tools (`src/mcp`), REST routes + SSE (`src/http`), services (`src/services`), Drizzle + better-sqlite3 (`src/db`), CLI (`src/cli.ts`, `src/cli/init.ts`).
- `web` - React + Vite + Tailwind + TanStack Query UI; SSE events invalidate queries.
- `docs/CONTRACT.md` - REST/SSE/activity/status-rule contract. Update it together with any API change.

## Commands

- `pnpm install`, `pnpm build`, `pnpm serve` (http://localhost:4000)
- `pnpm dev` - server (tsx watch, :4000) + Vite (:5173, proxies /api and /mcp)
- `pnpm test` - run before every commit; `pnpm typecheck`
- `pnpm awm <cmd>` - run the built CLI (`serve`, `migrate`, `init`)

## Conventions

- ESM everywhere; relative imports in TS use the `.js` suffix (`import { x } from './x.js'`).
- zod v4 (`z.prettifyError`, etc.). Validate at the boundary using the schemas from `@awm/shared`; JSON is camelCase, timestamps ISO-8601, ids nanoid strings.
- Every state change goes through the services (which write the activity log and emit bus events); REST and MCP are thin layers over them.
- Domain errors: `NotFoundError`/`ConflictError` -> 404/409, `UpstreamError` (external service such as GitHub failed / is unavailable) -> 502/503 over REST, `isError` results over MCP.
- Changes to the CLAUDE.md block written by `awm init` live in `packages/server/src/cli/claude-md-block.ts`; this file does not contain that block.
- `plugin/hooks/hooks.json` is also the template for `awm init --hooks` (`packages/server/src/cli/hooks.ts`): keep every command in the form `node "${CLAUDE_PLUGIN_ROOT}/hooks/scripts/<name>.mjs"` (a plugin test and a server test enforce it). Hook scripts must stay dependency-free and go through `main()` in `lib.mjs` (dedupe + fail-open).
- Protocol text change (MCP instructions, CLAUDE.md block, plugin `protocolLines`, skills) → decide on an `AWM_PROTOCOL_VERSION` bump (agent behaviour changes = bump, together with the plugin's `PROTOCOL_VERSION` and a plugin minor version), then update the fingerprints in `packages/server/src/protocol.test.ts`. See docs/CONTRACT.md "Protocol versioning".
