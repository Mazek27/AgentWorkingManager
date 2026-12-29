# AgentWorkingManager (AWM)

Local task board for Claude Code agents: MCP server (Rust) + PostgreSQL + live React UI. See README.md for usage.

## Working in this repo: always use the AWM plugin

Every session in this repo works through the AWM plugin (`awm@awm`, MCP server `awm`, project `AgentWorkingManager`). The board is the server that `AWM_MCP_URL` in `~/.claude/settings.json` points at (usually another machine on the LAN; its address is in the git-ignored `CLAUDE.local.md`); the plugin's MCP entry, hooks and statusline follow that variable (plugin 0.63 or newer). When `AWM_MCP_URL` is unset the board is local: `http://127.0.0.1:4000`. No work happens off the board:

- Before anything else, make sure the board is up. Its URL is `AWM_MCP_URL` without the `/mcp` suffix (`http://127.0.0.1:4000` when unset); `<board>` below stands for it.
  1. `curl -s <board>/api/health`. If it answers `{"status":"ok","name":"awm",...}`, go on.
  2. No answer and the board is remote (`AWM_MCP_URL` names another machine): the board host is down or unreachable. Tell the user and stop here; don't start a local instance (`pnpm serve`, Docker) in its place without asking.
  3. No answer and the board is local (`AWM_MCP_URL` unset, or it names this machine, i.e. you are on the board host): check Docker with `docker compose -p agentworkingmanager ps -a` (services `proxy`, `postgres`, `awm-blue`, `awm-green`; the board is the proxy, the database and one running colour). If containers exist but are stopped, run `docker compose up -d proxy postgres awm-blue` from the repo root (`docker-compose.yml`, the database on the `agentworkingmanager_awm-pg-data` volume, token and backups on `agentworkingmanager_awm-data`); if there are none and no image, use `node scripts/deploy.mjs`. A leftover container named `awm` is the legacy SQLite layout, which `deploy.mjs` refuses (docs/DEPLOY.md "PostgreSQL"): tell the user. Then re-check `/api/health` until it answers (a few seconds; the first build takes longer). If Docker itself is not available, or the containers do not come up (`docker compose -p agentworkingmanager logs`), tell the user. Don't start a second instance with `pnpm serve` on :4000 without asking.
- Then, at session start, run `/awm:awm-start` (registers the agent and lets you claim a task). For new work (a spec, feature, bug) use `/awm:awm-plan` to create a task with a subtask plan before writing code.
- Follow the AWM protocol from the plugin / MCP instructions: subtask statuses, `add_links` after every commit, `ask_human` for decisions, `update_task` with `summary` + `dodConfirmed` when finished, `release_task` if you stop early.
- Subagents you spawn work on their own AWM task or subtask (pass them the `taskId`), and they report through AWM too.
- If the `awm` MCP server is still unavailable after that (plugin not installed, server not reachable), tell the user and ask before going on without the board. Don't silently skip it.

## Finishing a task: end to end, no handing back

Take every task from the start to the deployed board yourself. Don't stop at an open PR or leave the merge or the deploy to the user:

1. Commit on a feature branch, push, and open the PR (`gh pr create`).
2. The `merge-deploy` lease is only for a merge that takes a reserved number (migration, protocol or plugin version) and for deploys. Ask first: `node plugin/scripts/awm-lock.mjs need` (or `acquire --if-needed`); the numbered paths are in `.claude/awm.json`. On `no lease needed` run the gate below and merge at once, without the lease and without `reserve_number` (the deploy in step 3 still takes the lease). Merge it yourself (`gh pr merge --merge --delete-branch --repo Mazek27/AgentWorkingManager`, the repo uses merge commits; `--repo` makes gh delete only the remote branch; then delete your merged local branch, and remove finished worktrees from outside them, e.g. with `node scripts/cleanup-worktrees.mjs --apply`). Numbers (migration, protocol and plugin versions) are reserved with `reserve_number`, never taken from main alone: after `git pull` main, and again at merge time inside the merge-deploy lease (taken with `node plugin/scripts/awm-lock.mjs acquire --agent <agentId> --task <taskId>`, or the MCP `acquire_lease`; released with `release --token`), call `reserve_number` with the floor from the freshly merged main; you get the same value back while it is still free, else a new one: renumber yours, re-run the related tests, then merge. After the pull, run the consistency check `pnpm check` (`scripts/check-consistency.mjs`: migration numbers, protocol version vs fingerprints and plugin version, plugin version files, hooks.json form; then `export-contract.mjs --check`; it runs no tests) and fix every `error:`, then `pnpm lint` (Biome; it must exit 0, on a finding run `pnpm format`, commit, push and rerun it), both before `gh pr merge`, plus the tests related to the changed files (see "Tests"; never a whole suite): this repo has no GitHub Actions CI, so these are the merge gate. The board's project gate (`Project.gates`, mode block, step `pr-merge`) asks for the same: with a test command set there, run `node plugin/scripts/awm-gate.mjs --task <taskId> --agent <agentId> --step pr-merge` on the clean, final HEAD (in the background: it can outlast a 10 minute Bash call), else the plugin denies `gh pr merge`. A merge that takes a number runs all of this under the merge-deploy lease. Do this in the same session, without asking.
3. Redeploy the board from the updated `main` on the host that serves it (see "Updating the board container" below: on the board host `node scripts/deploy.mjs`, from any other machine ship the image over SSH and run `deploy.mjs --no-build` there). Take the merge-deploy lease for the deploy (if you don't already hold it), `post_message` first, then deploy, then check `<board>/api/health` (and `protocolVersion` after a protocol bump). Docs-only changes need no deploy. Exception: in an orchestrated wave whose shared brief is in batch mode (`awm-orchestrate.mjs brief --deploy batch`), a ticket merges and finishes without deploying (its handoff says so); the orchestrating session deploys `main` in batches and at the end.
4. Only then finish the task (`update_task` done + summary) and `post_message` what was merged and deployed. The handoff `remaining` lists only real follow-up work, never "review / merge / deploy".

## Updating the board container (zero downtime)

Before a deploy, load the `deploy-board` project skill (`.claude/skills/deploy-board/SKILL.md`): the commands for the board host and for shipping the image over SSH, disk space, Caddyfile changes and the `CLAUDE.local.md` template. These rules always hold:

- `node scripts/deploy.mjs` updates the board only when it runs **on the host that serves `AWM_MCP_URL`**; elsewhere it starts a local stack. Host name, SSH user and alias are in the git-ignored `CLAUDE.local.md`.
- Never `docker compose up -d --build`, never `docker stop` / `docker compose stop` the active colour by hand, and don't reach for `--skip-disk-check` when the script refuses to build: free space instead.
- Announce on the board with `post_message` before deploying.
- Migrations must be expand/contract (old and new server run on one DB for a moment; see docs/CONTRACT.md). A migration that rebuilds, drops or renames a table needs a planned stop/start deploy, noted in the PR.

## Layout

The server is Rust (Cargo workspace at the root, `crates/*`); the web UI and the shared contract are a pnpm monorepo (`packages/*`). There is no Node server any more (removed in AWM-771; comments in the crates that name `packages/server/...` point at that removed code, last present in commit 174eb0f9e).

- `crates/awm-cli` - the `awm` binary (`serve`, `init`, `backup`, `worker`, ...). `awm-http` - REST, MCP, WebSocket and the static UI (axum). `awm-core` - the services and the protocol texts (`protocol/*.txt`). `awm-db` - PostgreSQL (the only database), migrations (`src/migrations.rs` + `migrations-pg/<id>.sql`). `awm-jobs` - background jobs. `awm-integrations` - mail, Web Push, GitHub, webhooks. `awm-shared` - wire types checked against `packages/shared`. `awm-client` - the plugin's native client (own version and releases, no server crates; docs/INSTALL-NATIVE.md "Plugin client").
- `packages/shared` - zod schemas and TS types; the single source of truth for the server/web contract. Must be built before the others (`pnpm build` handles the order).
- `packages/web` - the React UI. `packages/parity` - the black-box API suite.
- Run from source: `pnpm build` (shared + web), then `pnpm serve` (`cargo run --release -p awm-cli -- serve` through `scripts/cargo.mjs`); `pnpm awm <args>` runs any other CLI command.
- `docs/CONTRACT.md` - REST/WebSocket/activity/status-rule contract. Update it together with any API change.
- Web UI rules: `packages/web/CLAUDE.md`; plugin script rules: `plugin/CLAUDE.md`.

## Tests

Writing tests: new non-trivial logic ships with a test in the same PR, written before or after the code, whichever is quicker. A test runs before the code change in two cases only, where that run tells you something: a bug fix, a security hole included (the test is red on the old code: it reproduces the bug), and a refactor (a characterization test, green on the old code before you touch it; an existing test that covers the behaviour is enough). A new feature needs no red run before its code exists: "not implemented yet" proves nothing and costs a run. A new test you have never seen fail gets one negative control: break the code, run that test file alone, see it go red, then restore the code and rerun it green (the plugin's push gate refuses a PR step after a red last run). In a plan or a brief for a subagent, ask for a test before the code only in those two cases; this holds over a plan template or a skill that says "failing test first" (superpowers `writing-plans`, `test-driven-development`).

Never run a full suite, not before a merge either: no `pnpm test`, `pnpm -r test`, bare `vitest run` in a package, `cargo test` without `-p`, `cargo.mjs @test`, whole `pnpm parity` or whole `pnpm e2e`. Before every commit run only the tests linked by the dependency graph to the files you changed, per package, with paths relative to the package:

- `node scripts/cargo.mjs test -p awm-core` (Rust: the crates you changed, see below)
- `pnpm --filter @awm/web exec vitest related --run src/components/...`
- `pnpm --filter @awm/plugin exec vitest related --run hooks/scripts/lib.mjs`

The graph has two gaps, fill them by hand:

- `@awm/shared` resolves to its `dist`, so `related` on `packages/shared/src` finds nothing. Run `pnpm --filter @awm/shared build`, then `vitest related` in `web` on the files that use the changed schema or type (grep for the symbol).
- Plugin tests run hook and CLI scripts as child processes, not imports. For a changed `plugin/hooks/scripts/*.mjs` or `plugin/scripts/*.mjs`, also pass the test files that spawn it (grep `plugin/test` for the script name), e.g. `vitest run test/hooks.test.mjs`.
- Changed a zod schema in `packages/shared`? `pnpm check` fails until `node scripts/export-contract.mjs` is rerun (writes `crates/awm-shared/contract/schemas.json` and `src/registry.rs`); then run `node scripts/cargo.mjs test -p awm-shared contract` until it passes: fix the Rust type in `crates/awm-shared` or, on purpose, list the difference in `contract/known-drift.txt` with a `# reason` line (the check compares property names, enum values, types, required / nullable and the limits the Rust schema declares).
- Root `scripts/*.mjs` tests use `node:test`: run the changed one with `node --test scripts/<name>.test.mjs`.
- Rust crates (`crates/*`, Cargo workspace at the root, toolchain pinned in `rust-toolchain.toml`): every cargo command goes through `node scripts/cargo.mjs <cargo args>`, which uses a native `cargo` when a C compiler exists and the `awm-rust:dev` Docker image (`scripts/rust-dev.Dockerfile`) otherwise. Run only the crates you changed: `node scripts/cargo.mjs test -p awm-core` (never the whole workspace). `pnpm lint` also runs `cargo fmt --check` and `clippy -D warnings` (`@lint`); fix with `node scripts/cargo.mjs fmt`. On a machine with neither cargo nor Docker these Rust steps print a notice and are skipped (exit 0), so web-only and plugin-only work is not blocked; `AWM_REQUIRE_RUST=1` makes them fail instead. Commit `Cargo.lock`.

Database tests (`awm_db::pgtest::test_db()` / `with_pg`, one fresh database per test): `node scripts/cargo.mjs test -p <crate>` starts a throwaway PostgreSQL 17 container itself (`scripts/pg-test.mjs`, Docker needed) unless `AWM_TEST_DATABASE_URL` names a server. Without a database a test fails, it is not skipped.

A changed test file runs on its own. Only docs or config changed: no tests.

`pnpm lint` is not a test, but it is cheap (the whole repo in under a second): run it before every commit.

The web and plugin vitest configs set `retry: 1` because their timer-based tests can miss a timing window on a loaded machine (rationale in each config). A test that passes only on its retry is reported as passed, so don't lean on it: a test you see fail once, fix or file as flaky.

API suite (`packages/parity`, black-box: HTTP / MCP / WebSocket against a spawned server on a throwaway PostgreSQL, which the script starts, Docker needed): `pnpm parity` runs it against `target/release/awm` (build it first: `node scripts/cargo.mjs build --release -p awm-cli`; `target/debug/awm` is the fallback), `pnpm parity --target <binary>` against another binary (it must accept `serve --host --port --token --no-push` and `AWM_DATABASE_URL`), and prints the failing scenarios per checklist line. Scenarios compare their normalised transcript with golden files in `packages/parity/golden`, first recorded from the Node server. Run it when you change observable server behaviour (REST, MCP tools, WebSocket, activity log rows), and only the scenario files of the changed area (`pnpm parity rest-b-tasks`); a changed answer means rewriting the golden files in the same commit, deliberately (`pnpm parity --record <file filter>`, then review the diff). It is not part of `pnpm check` and not run by the default suites. In a git worktree a native `cargo.mjs` build lands in the main checkout's `target/`, which the parity and e2e harnesses do not find: pass `--target <binary>` / `AWM_E2E_BIN`.

Optional before merging a web change (kanban, palette, task page, login, live updates): `pnpm e2e e2e/<area>.spec.ts` (builds the UI, then runs the named Playwright specs of the changed area in `packages/web/e2e` against a throwaway `target/release/awm`, which you build first, on a throwaway PostgreSQL (Docker); Chromium only; README "Browser tests"). It is not part of `vitest related` and there is no CI.

## Conventions

- TS / JS: ESM everywhere; relative imports in TS use the `.js` suffix (`import { x } from './x.js'`).
- zod v4 (`z.prettifyError`, etc.). Validate at the boundary using the schemas from `@awm/shared`; JSON is camelCase, timestamps ISO-8601, ids nanoid strings.
- Every state change goes through the services in `crates/awm-core` (which write the activity log and emit bus events); REST and MCP (`crates/awm-http`) are thin layers over them.
- Domain errors: `NotFoundError`/`ConflictError` -> 404/409, `UpstreamError` (external service such as GitHub failed / is unavailable) -> 502/503 over REST, `isError` results over MCP.
- Changes to the CLAUDE.md block written by `awm init` live in `crates/awm-core/protocol/claude-md-block.txt`; this file does not contain that block.
- New migration: an entry in `crates/awm-db/src/migrations.rs` plus `crates/awm-db/migrations-pg/<id>.sql` (number from `reserve_number`) and the column in `crates/awm-db/src/rows.rs` (a new table also gets its `check::<rows::...>` line in `src/migrations/tests.rs`), then `node scripts/cargo.mjs test -p awm-db migrations`.
- Biome (`/biome.json`) formats and lints TS/JS/JSON/CSS; run `pnpm format` before committing. Disable a rule only with a scoped `overrides` entry in `biome.json` or a `// biome-ignore lint/<group>/<rule>: <reason>` comment. Biome is a root devDependency only (hook scripts stay dependency-free). Markdown is not formatted.
- `plugin/hooks/hooks.json` is also the template for `awm init --hooks` (`crates/awm-cli/src/commands/init/settings.rs`): keep every command in the form `node "${CLAUDE_PLUGIN_ROOT}/hooks/scripts/<name>.mjs"` (a plugin test enforces it, and `pnpm check` too). Hook scripts must stay dependency-free and go through `main()` in `lib.mjs` (dedupe + fail-open).
- Protocol text change (MCP instructions, CLAUDE.md block, plugin `protocolLines`, skills) → decide on an `AWM_PROTOCOL_VERSION` bump (agent behaviour changes = bump, together with the plugin's `PROTOCOL_VERSION` and a plugin minor version), then update the texts in `crates/awm-core/protocol/*.txt` (they carry the version number literally), the version constants (`packages/shared/src/index.ts`, `crates/awm-shared/src/model_a.rs`, `crates/awm-core/src/lib.rs`) and the fingerprints in `scripts/protocol-fingerprints.mjs`; `pnpm check` compares all of them. See docs/CONTRACT.md "Protocol versioning".
