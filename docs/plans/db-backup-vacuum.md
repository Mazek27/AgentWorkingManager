# Plan: db-backup-vacuum

`awm backup [--out]`, scheduled `wal_checkpoint` / `VACUUM` inside `awm serve`, and `awm import` from a backup. CLI + server maintenance only; no API, MCP, plugin or UI change.

## 1. Problem

All state lives in one SQLite file opened in WAL mode (`db/index.ts:15-18`, default `~/.awm/awm.db`), but there is no supported way to back it up or restore it. A plain file copy of `awm.db` while `awm serve` runs misses the `-wal` sidecar (recent writes) or captures a torn state, and the README only says where the file is. The WAL is only passively auto-checkpointed (SQLite default 1000 pages), so `awm.db-wal` keeps its peak size, and freed pages from deleted tasks/notes are never reclaimed (`VACUUM` is not run anywhere). `cli.ts` offers only `serve`, `migrate`, `init`: nothing restores a DB, and `migrate` only upgrades a schema in place.

## 2. Scope

| In | Out (non-goals) |
|---|---|
| `awm backup [--out <path>] [--db <path>] [--force]`: consistent online snapshot via better-sqlite3 `backup()`, verified, atomic | REST endpoint / UI button for backup or restore (Q2) |
| `awm import <file> [--db <path>] [--yes]`: validated, migrated, atomic replace of the DB, with a safety copy | Merging a backup into an existing DB (import is a full replace) |
| In-server scheduled maintenance: `wal_checkpoint(TRUNCATE)` + conditional `VACUUM` + `PRAGMA optimize` | Scheduled / rotating automatic backups (Q1, default off) |
| Pure helper module `db/maintenance.ts` (testable, no CLI/HTTP deps) | New tables, columns, migrations, activity types, bus/SSE events |
| README: CLI table, env vars, "Backup & restore" section | New MCP tools, protocol lines, plugin changes |
| `docs/CONTRACT.md` unchanged (no REST/SSE/activity change) | Encryption, compression, remote/cloud targets |
| | Manual `awm vacuum` command (Q3) |

## 3. Data model

| Item | Change |
|---|---|
| Drizzle schema / `migrations.ts` | none. No new migration; existing DBs unaffected |
| `shared` zod schemas / types | none (nothing crosses the server/web contract) |
| Activity log | none: `activity.project_id` is `NOT NULL` (`migrations.ts`), maintenance is not project-scoped, and `import` replaces the log itself. Results go to stdout/stderr instead |
| Backup file format | a normal SQLite DB (same schema + `_migrations` rows). The copy is switched to `journal_mode=DELETE` so it is one self-contained file with no `-wal`/`-shm` |
| Older backup on import | `_migrations` ids subset of known `MIGRATIONS`: copied, then `runMigrations()` on the temp copy before the swap, so old backups upgrade cleanly |
| Newer backup on import | any unknown `_migrations` id: refused ("backup is from a newer AWM") |
| Backfill | n/a |

Config (env, read in `cli.ts` / `server.ts`; plain parsing, no zod):

| Var | Default | Meaning |
|---|---|---|
| `AWM_MAINTENANCE_HOURS` | `24` | interval of the maintenance tick; `0` disables; fractions allowed (for testing) |
| `AWM_BACKUP_DIR` | `<dirname(dbPath)>/backups` | default dir for `awm backup` without `--out` and for import safety copies |

Constants in `db/maintenance.ts`: `VACUUM_MIN_FREE_RATIO = 0.2`, `VACUUM_MIN_FREE_BYTES = 1 MiB`.

## 4. Services

Maintenance is operational, not domain state, so it deliberately bypasses the services layer, activity log and event bus (reason in section 3). It never touches `ServiceContext`. New `packages/server/src/db/maintenance.ts` (functions take a `Database.Database` or paths):

| Function | Behaviour |
|---|---|
| `backupDb(sqlite, outPath, opts?: { force?: boolean }): Promise<BackupResult>` | writes `<out>.tmp-<pid>` via `sqlite.backup(tmp, { progress })` (progress callback returns 1000 pages per step so a busy writer cannot starve it); opens tmp, sets `journal_mode=DELETE`, runs `PRAGMA integrity_check` (must be `ok`), counts `projects`/`tasks`; `renameSync` tmp to out; any error deletes tmp. Refuses an existing `out` unless `force`. Throws for a `:memory:` source. `BackupResult = { path, bytes, projects, tasks }` |
| `defaultBackupPath(dbPath, now = new Date()): string` | `<AWM_BACKUP_DIR or dirname(db)/backups>/awm-YYYYMMDD-HHmmss.db` (local time, no `:`, Windows-safe) |
| `inspectBackup(file): BackupInfo` | opens `readonly, fileMustExist`; checks it is SQLite, `integrity_check = ok`, tables `projects, agents, tasks, subtasks, activity, _migrations` exist, every `_migrations.id` is in `MIGRATIONS`; returns `{ projects, tasks, pendingMigrations: string[] }`. Throws plain `Error` with a one-line reason (CLI-only, not a domain error) |
| `restoreDb(file, dbPath): Promise<{ safetyCopy: string \| null } & BackupInfo>` | sequence below |
| `runMaintenance(sqlite, log): MaintenanceResult` | `wal_checkpoint(TRUNCATE)` (if result `busy=1`, retry `PASSIVE` and report it); read `freelist_count`, `page_count`, `page_size`; run `VACUUM` only if `free*pageSize >= VACUUM_MIN_FREE_BYTES` and `free/page_count >= VACUUM_MIN_FREE_RATIO`; then `PRAGMA optimize`. Never throws: errors are logged and returned as `{ ok: false, error }` |
| `startMaintenance(sqlite, { everyMs, log }): () => void` | `setInterval(...).unref()`, first tick after `everyMs` (not at boot); returns a stop fn; no-op when `everyMs <= 0` |

`restoreDb` sequence (the live file is untouched until step 5):

1. `inspectBackup(file)`; abort on failure.
2. Refuse if a server answers on the target port (probe `GET http://127.0.0.1:<port>/api/projects`, 500 ms timeout; port from `--port` / `AWM_PORT` / 4000). `--yes` does not override this (Q4).
3. Copy the backup to `<db>.import-<pid>` in the **same directory** (same volume, so the rename is atomic); open it read-write, `runMigrations()`, set `journal_mode=WAL`, `integrity_check`, close (closing removes its sidecars).
4. If the live DB exists: `backupDb` it to `<AWM_BACKUP_DIR>/awm-pre-import-<ts>.db` (safety copy). If that fails, abort.
5. Delete the live `<db>-wal` and `<db>-shm` (a stale WAL applied to the restored file would corrupt it), then `renameSync(tmp, db)`. On Windows a held file makes the rename fail with `EBUSY`; it is reported as "is the server still running?" (second guard behind step 2). Any failure before this step leaves the live DB untouched and removes the temp file.

Concurrency: in-server maintenance runs on the server's synchronous better-sqlite3 connection, so `VACUUM` / checkpoint cannot interleave with `ctx.mutate` transactions (JS is single threaded). Only other processes (a stdio MCP process, `awm backup`) can see `SQLITE_BUSY`, covered by `busy_timeout = 5000`. `VACUUM` rewrites the file, needs up to 2x free disk, and blocks the event loop while it runs (small DB: milliseconds to seconds; the free-space threshold keeps it rare). `awm backup` opens its own `readonly` connection; `backup()` restarts if another process writes mid-copy, which the large progress step makes unlikely to matter. A future in-server backup (Q1) would use the server's own connection, where `backup()` never restarts.

Activity types / payloads / bus events: none.

## 5. MCP tools

| Tool | Change |
|---|---|
| (none) | No tool added or changed; results unchanged. Agents do not back up the board |

CLAUDE.md agent-protocol block (`claude-md-block.ts`): **no change**; `awm init` does not need re-running.

## 6. REST & SSE

None. No endpoint, no `ServerEvent`, no web query-invalidation mapping, `docs/CONTRACT.md` unchanged. CLI commands (commander in `cli.ts`, same style as `migrate`; logic lives in `db/maintenance.ts` and a small `cli/backup.ts` for output/prompt):

| Command | Options | Output (stdout) | Exit code |
|---|---|---|---|
| `awm backup` | `--out <path>` (file; default `defaultBackupPath`), `--db <path>` (env `AWM_DB_PATH`), `--force` (overwrite `--out`) | `Backup written: <path> (1.2 MB; 3 projects, 41 tasks)` | 1 + message on missing DB, existing out without `--force`, integrity failure, `:memory:` |
| `awm import <file>` | `--db <path>`, `--port <n>` (server probe only), `--yes` (skip the y/N prompt; required when stdin is not a TTY) | `Restored <db> from <file> (3 projects, 41 tasks; migrated: 0001_x). Safety copy: <path>. Restart 'awm serve' and have agents call register_agent again.` | 1 + message on bad/newer backup, server reachable, rename failure |

`awm backup` never creates a DB: it opens the source with `fileMustExist` and does not run migrations on it (unlike `openDb`).

## 7. Claude Code plugin

no plugin impact. (No MCP tool, protocol line, hook, skill or `.mcp.json` change; hooks only call REST/MCP. No version bump in `plugin/.claude-plugin/plugin.json` / `.claude-plugin/marketplace.json`.) Side note for `import`: `~/.awm/sessions/<session_id>.json` (hook state) may hold `agentId`s absent from the restored DB; hooks fail soft and never block, and agents recover by calling `register_agent` again. Rollout: `pnpm build`, restart `pnpm serve`; no `/mcp` reconnect or `/reload-plugins`.

## 8. Web UI

No UI change. Backup/restore buttons would need REST and auth thinking (Q2). README note only: the UI reflects a restored DB after the server restarts.

## 9. Status rules / edge cases

`todo | in_progress | done | blocked` rules are untouched (no service write path). Operational cases:

| Case | Behaviour |
|---|---|
| Backup while the server writes | consistent snapshot via the SQLite backup API; no server stop needed |
| Backup of a DB with a large `-wal` | included (backup reads through the WAL); the copy is DELETE-mode, one file |
| Output file exists | refused unless `--force`; tmp + atomic rename, no partial file left |
| Output dir missing | created (`mkdirSync recursive`) |
| `--db :memory:` / missing DB | clear error, nothing created |
| Disk full / tmp write error | tmp deleted, original untouched, exit 1 |
| Import while server running | refused by the probe and, on Windows, by `EBUSY` on rename |
| Import of corrupt / non-SQLite / empty file | `inspectBackup` fails before anything is touched |
| Import of a backup from a newer AWM | refused with an "upgrade AWM" message |
| Import of an older backup | migrated on the temp copy before the swap; a failing migration leaves the live DB untouched |
| Stale `-wal` / `-shm` of the old DB | removed before the swap (correctness-critical) |
| Safety copy impossible (read-only dir) | import aborts; `--yes` does not bypass |
| Agents in the restored DB | `lastSeenAt` is old until they call a tool; no automatic status changes |
| Tasks `in_progress` in the backup | restored as-is, nothing reset; UI-originated (`agentId = null`) rows restored unchanged |
| Deletes | a restore can resurrect deleted tasks (by design: full replace); documented in README |
| Scheduled tick errors (`SQLITE_BUSY`, full disk) | logged `[awm] maintenance failed: ...`; next tick retries; server keeps running |
| Server shutdown | `close()` stops the timer before `sqlite.close()` (which checkpoints on last connection) |

## 10. Tests

vitest with `mkdtempSync(tmpdir())` DB files (WAL mode needs real files, not `:memory:`). New `db/maintenance.test.ts` and `cli/backup.test.ts`.

| Name | Asserts |
|---|---|
| `backupDb: snapshot includes data still in the WAL and is a valid DB` | seed via services, backup, open copy, counts match, `integrity_check` ok, no `-wal` sidecar |
| `backupDb: refuses existing out without force, overwrites with force` | error text, file replaced |
| `backupDb: failure leaves no tmp or partial out` | bad out path / failing verify |
| `backupDb: rejects :memory: source` | error |
| `backupDb: copy is consistent while another connection writes` | writes between steps |
| `defaultBackupPath: format and AWM_BACKUP_DIR override` | name regex, no `:` |
| `inspectBackup: rejects non-sqlite, empty file, missing tables, unknown migration id` | each message |
| `inspectBackup: lists pending migrations for an older backup` | injected older `_migrations` set |
| `restoreDb: replaces DB, removes stale -wal/-shm, writes safety copy` | content equals backup; safety copy has old content; sidecars gone |
| `restoreDb: older backup is migrated before swap; failing migration leaves live DB untouched` | injected migrations |
| `restoreDb: aborts when the safety copy cannot be written` | live DB unchanged |
| `restoreDb: no live DB yet` | restores, `safetyCopy: null` |
| `restoreDb: aborts when a server answers the probe` | stub HTTP server on a free port |
| `runMaintenance: truncates the WAL file` | `-wal` size 0 afterwards |
| `runMaintenance: vacuums only above the free ratio/bytes threshold` | skipped on fresh DB; runs after bulk delete (thresholds injectable); file shrinks |
| `runMaintenance: never throws on busy or closed DB` | returns `ok: false` |
| `startMaintenance: ticks on interval, stop() clears, everyMs 0 is a no-op` | fake timers |
| `startServer: close() stops maintenance` | no tick after close |
| `cli backup/import: output, exit codes, --yes required without TTY` | exported command functions |
| `migrate after import is a no-op` | `runMigrations` returns `[]` |

Manual checklist:
- [ ] `pnpm serve`, create tasks, `pnpm awm backup` from a second terminal while an agent writes: file appears in `~/.awm/backups/` and opens in `sqlite3`
- [ ] `pnpm awm backup --out x.db` twice: second run fails, `--force` succeeds
- [ ] `awm import <backup> --yes` while the server runs: refused
- [ ] Stop the server, import: data restored, safety copy present, `awm serve` shows restored tasks
- [ ] Import a backup made by an older build: migrated, UI loads
- [ ] `AWM_MAINTENANCE_HOURS=0.0003` (about 1 s): log shows checkpoint (and vacuum after a bulk delete); server stays up
- [ ] Windows: paths with spaces; import while server up gives a clear error

## 11. Implementation steps

| # | Step | Size |
|---|---|---|
| 1 | `db/maintenance.ts`: `defaultBackupPath`, `backupDb` (tmp, verify, rename) + tests | M |
| 2 | `inspectBackup` + tests (corrupt, newer, older) | S |
| 3 | `restoreDb` (migrate-on-temp, safety copy, sidecar removal, swap, server probe) + tests | M |
| 4 | `runMaintenance` + `startMaintenance` + tests (fake timers) | S |
| 5 | `server.ts`: start timer from `AWM_MAINTENANCE_HOURS`, stop in `close()`; test | S |
| 6 | `cli.ts` + `cli/backup.ts`: `backup` and `import` commands (prompt, output, exit codes) + tests | M |
| 7 | README: CLI table rows, env vars, "Backup & restore" section (use the CLI, not file copy), security note about backups being unencrypted | S |
| 8 | `pnpm test && pnpm typecheck && pnpm build`; manual checklist | S |

(`shared`, services, mcp/http, plugin, web: no steps.)

## 12. Open questions

| # | Question | Proposed default |
|---|---|---|
| Q1 | Scheduled automatic backups with retention (`AWM_BACKUP_KEEP`)? | Out for now: manual `awm backup` plus a documented cron / Task Scheduler one-liner. Add later using the server's own connection |
| Q2 | REST/UI trigger for backup (download) or restore? | No: API has no auth (README security notes) and restore needs the server stopped |
| Q3 | Manual `awm vacuum` / `awm maintenance` command? | No; scheduled tick only (`AWM_MAINTENANCE_HOURS=0.0003` for testing) |
| Q4 | How does import detect a running server? | HTTP probe of `/api/projects` on the configured port + `EBUSY` on rename; no pid/lock file |
| Q5 | Maintenance interval and VACUUM thresholds | 24 h; vacuum at >= 20% free pages and >= 1 MiB free |
| Q6 | Default backup location and name | `<dbdir>/backups/` (`~/.awm/backups/`), `awm-YYYYMMDD-HHmmss.db` |
| Q7 | Confirmation prompt on import | Yes (interactive y/N); `--yes` required when not a TTY |
| Q8 | Maintenance run at boot (e.g. after a crash left a big WAL)? | No; SQLite recovers the WAL on open, first tick after one interval |
