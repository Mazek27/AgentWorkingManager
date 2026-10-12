# AgentWorkingManager (AWM)

Local task board for Claude Code agents: MCP server + SQLite + live React UI. See README.md for usage.

## Working in this repo: always use the AWM plugin

Every session in this repo works through the AWM plugin (`awm@awm`, MCP server `awm`, board at http://localhost:4000, project `AgentWorkingManager`). No work happens off the board:

- Before anything else, make sure the AWM server is up, Docker first:
  1. `curl -s http://localhost:4000/api/health`. If it answers `{"status":"ok","name":"awm",...}`, go on.
  2. Otherwise check Docker: `docker compose -p agentworkingmanager ps -a` (services `proxy`, `awm-blue`, `awm-green`; the board is the proxy plus one running colour). If containers exist but are stopped, run `docker compose up -d proxy awm-blue` from the repo root (`docker-compose.yml`, data on the `agentworkingmanager_awm-data` volume); if there are none and no image, use `node scripts/deploy.mjs`. A leftover container named `awm` is the legacy layout: `node scripts/deploy.mjs --migrate-legacy` once.
  3. Re-check `/api/health` until it answers (a few seconds; the first build takes longer). If Docker itself is not available, or the containers do not come up (`docker compose -p agentworkingmanager logs`), tell the user. Don't start a second instance with `pnpm serve` on :4000 without asking.
- Then, at session start, run `/awm:awm-start` (registers the agent and lets you claim a task). For new work (a spec, feature, bug) use `/awm:awm-plan` to create a task with a subtask plan before writing code.
- Follow the AWM protocol from the plugin / MCP instructions: subtask statuses, `add_links` after every commit, `ask_human` for decisions, `update_task` with `summary` + `dodConfirmed` when finished, `release_task` if you stop early.
- Subagents you spawn work on their own AWM task or subtask (pass them the `taskId`), and they report through AWM too.
- If the `awm` MCP server is still unavailable after that (plugin not installed, server not reachable), tell the user and ask before going on without the board. Don't silently skip it.

## Finishing a task: end to end, no handing back

Take every task from the start to the deployed board yourself. Don't stop at an open PR or leave the merge or the deploy to the user:

1. Commit on a feature branch, push, and open the PR (`gh pr create`).
2. Merge it yourself (`gh pr merge --merge`, the repo uses merge commits). Before merging, `git pull` main and check that nobody has merged the same protocol version or migration number since you claimed it (board messages). If they have, renumber, re-run the related tests, then merge. Do this in the same session, without asking.
3. Redeploy the board container from the updated `main`: `post_message`, then `node scripts/deploy.mjs` (see below), then check `/api/health` (and `protocolVersion` after a protocol bump).
4. Only then finish the task (`update_task` done + summary) and `post_message` what was merged and deployed. The handoff `remaining` lists only real follow-up work, never "review / merge / deploy".

## Updating the board container (zero downtime)

- Always `node scripts/deploy.mjs` from the repo root. Never `docker compose up -d --build`, never `docker stop` / `docker compose stop` the active colour by hand. It builds, backs up, starts the idle colour (blue/green behind the Caddy `proxy`), waits for health, then drains the old one. `--dry-run` shows the steps; `-p <project>` + `AWM_PORT` + `AWM_VOLUME` target a throwaway test stack.
- Announce on the board with `post_message` before deploying.
- `deploy/Caddyfile` is baked into the `awm-proxy:local` image; Caddyfile changes need `node scripts/deploy.mjs --proxy` (~1 s gap).
- Migrations must be expand/contract (old and new server run on one DB for a moment; see docs/CONTRACT.md). A migration that rebuilds, drops or renames a table needs a planned stop/start deploy, noted in the PR.

## Layout

pnpm monorepo (`packages/*`):

- `shared` - zod schemas and TS types; the single source of truth for the server/web contract. Must be built before the others (`pnpm build` handles the order).
- `server` - Hono app, MCP tools (`src/mcp`), REST routes + SSE (`src/http`), services (`src/services`), Drizzle + better-sqlite3 (`src/db`), CLI (`src/cli.ts`, `src/cli/init.ts`).
- `web` - React + Vite + Tailwind + TanStack Query UI on shadcn/ui primitives (Radix + cva, restyled with the AWM tokens); one folder per component, `@/` imports; SSE events invalidate queries.
- `docs/CONTRACT.md` - REST/SSE/activity/status-rule contract. Update it together with any API change.

## Commands

- `pnpm install`, `pnpm build`, `pnpm serve` (http://localhost:4000)
- `pnpm dev` - server (tsx watch, :4000) + Vite (:5173, proxies /api and /mcp)
- `pnpm typecheck`
- `pnpm awm <cmd>` - run the built CLI (`serve`, `migrate`, `init`)

## Tests

Never run the full suite (`pnpm test`, `pnpm -r test`, a bare `vitest run` in a package). Before every commit run only the tests linked by the dependency graph to the files you changed, per package, with paths relative to the package:

- `pnpm --filter @awm/server exec vitest related --run src/services/tasks.ts src/http/tasks.ts`
- `pnpm --filter @awm/web exec vitest related --run src/components/...`
- `pnpm --filter @awm/plugin exec vitest related --run hooks/scripts/lib.mjs`

The graph has two gaps, fill them by hand:

- `@awm/shared` resolves to its `dist`, so `related` on `packages/shared/src` finds nothing. Run `pnpm --filter @awm/shared build`, then `vitest related` in `server` / `web` on the files that use the changed schema or type (grep for the symbol).
- Plugin tests run hook and CLI scripts as child processes, not imports. For a changed `plugin/hooks/scripts/*.mjs` or `plugin/scripts/*.mjs`, also pass the test files that spawn it (grep `plugin/test` for the script name), e.g. `vitest run test/hooks.test.mjs`.

A changed test file runs on its own. Only docs or config changed: no tests.

## Conventions

- ESM everywhere; relative imports in TS use the `.js` suffix (`import { x } from './x.js'`).
- zod v4 (`z.prettifyError`, etc.). Validate at the boundary using the schemas from `@awm/shared`; JSON is camelCase, timestamps ISO-8601, ids nanoid strings.
- Every state change goes through the services (which write the activity log and emit bus events); REST and MCP are thin layers over them.
- Domain errors: `NotFoundError`/`ConflictError` -> 404/409, `UpstreamError` (external service such as GitHub failed / is unavailable) -> 502/503 over REST, `isError` results over MCP.
- Changes to the CLAUDE.md block written by `awm init` live in `packages/server/src/cli/claude-md-block.ts`; this file does not contain that block.
- `plugin/hooks/hooks.json` is also the template for `awm init --hooks` (`packages/server/src/cli/hooks.ts`): keep every command in the form `node "${CLAUDE_PLUGIN_ROOT}/hooks/scripts/<name>.mjs"` (a plugin test and a server test enforce it). Hook scripts must stay dependency-free and go through `main()` in `lib.mjs` (dedupe + fail-open).
- Plugin CLI scripts (`plugin/scripts/*.mjs`, `plugin/statusline/*.mjs`) are dependency-free, with the pure logic in `plugin/scripts/lib/` (`format.mjs` for the statusline) so tests import it. Repo settings (`.claude/awm.json`) go through `plugin/hooks/scripts/settings.mjs` (`loadSettings`, `hookEnabled`) on top of the single `readRepoSettings` in `lib.mjs`; docs in `plugin/README.md`, record in `docs/plans/plugin-skills.md`.
- Web UI (`packages/web`, spec `docs/plans/web-components-refactor.md`):
  - Primitives are shadcn/ui sources in `src/components/ui/<Name>/` (Button, Input, Select, Dialog, AlertDialog, Sheet, Tip, Badge, Card, Tabs, Toggle, ...), restyled with the AWM utilities; no shadcn CSS-variable layer and no shadcn token classes (`bg-muted`, `text-foreground`, ...; guard test `ui/noShadcnTokens.test.ts`). Shared app components live in `src/components/common/` (ConfirmDialog, MutationError, RelativeTime, SectionCard, EntityListSection, ...), shared hooks in `src/hooks/`, pure helpers in domain folders of `src/lib/` (`tasks/`, `links/`, `nav/`, `common/`, ...; imported as `@/lib/<folder>/<module>`, no loose files besides `utils.ts`).
  - One folder per component: `<domain>/<Name>/<Name>.tsx` + `index.ts` (+ `<Name>.test.tsx`, private files used only there); pages too (`src/pages/<Name>/`).
  - Imports use the `@/` alias (`./x` inside a folder, never `../`, no `.js` suffix in web). No class-string module (the old `lib/ui.ts` is gone): use the primitives or their `*Variants()` and `cn()`.
  - No native `<select>` (ui/Select), `window.confirm` (common/ConfirmDialog / `useConfirm`), `<dialog>` (ui/Dialog) or DOM `title=` tooltips (`Tip`, plus `aria-label` for icon-only / non-interactive triggers); relative times through `RelativeTime`, mutation errors through `MutationError`.
  - Tests stay node-only `renderToStaticMarkup` (no jsdom / testing-library): render through `src/test/renderStatic` (QueryClient, router, TooltipProvider) and assert on triggers, `data-tip`, `aria-*` (Radix portals are never in static markup). `src/noLegacy.test.ts` guards the rules above.
- Protocol text change (MCP instructions, CLAUDE.md block, plugin `protocolLines`, skills) → decide on an `AWM_PROTOCOL_VERSION` bump (agent behaviour changes = bump, together with the plugin's `PROTOCOL_VERSION` and a plugin minor version), then update the fingerprints in `packages/server/src/protocol.test.ts`. See docs/CONTRACT.md "Protocol versioning".
