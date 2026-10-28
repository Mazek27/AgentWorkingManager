#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import {
  AGENT_LIVE_WINDOW_MS,
  AGENT_STALE_AFTER_MS,
  AWM_PROTOCOL_VERSION,
  DEFAULT_ARCHIVE_AFTER_DAYS,
} from '@awm/shared';
import { Command, type CommanderError, InvalidArgumentError } from 'commander';
import { type CommonOptions, defaultCliContext } from './cli/client.js';
import { gitHookLines, installGitHook, removeGitHook } from './cli/git-hook.js';
import { parseHookSets } from './cli/hooks.js';
import { DEFAULT_MCP_URL, InitRefusedError, runCheck, runInit, runRemove, type TokenHeaderOption } from './cli/init.js';
import { checkLines, initLines, removeLines } from './cli/init-output.js';
import { taskLinkCommit } from './cli/link-commit.js';
import { runStatus } from './cli/status-cmd.js';
import { parseStatusLineMode } from './cli/statusline.js';
import {
  type ImportCliOptions,
  type MigrateCliOptions,
  runCliCommand,
  taskClaim,
  taskDone,
  taskImport,
  taskList,
  taskMigrate,
  taskNote,
  taskRelease,
  taskShow,
} from './cli/task-cmd.js';
import { type WorkerCmdFlags, workerCommand } from './cli/worker-cmd.js';
import { serverVersion } from './util.js';

/** `awm init --token [value]` / `--token-env [var]` / `--no-token` -> the token header option (at most one). */
function tokenOption(
  token: string | boolean | undefined,
  tokenEnv: string | true | undefined,
): TokenHeaderOption | undefined {
  if (token !== undefined && tokenEnv !== undefined) {
    throw new InitRefusedError('Use only one of --token, --token-env and --no-token.');
  }
  if (tokenEnv !== undefined) return tokenEnv === true ? { mode: 'env' } : { mode: 'env', variable: tokenEnv };
  if (token === false) return { mode: 'none' };
  if (token === true) return { mode: 'literal' };
  if (typeof token === 'string') return { mode: 'literal', token };
  return undefined;
}

function parsePort(value: string): number {
  const n = Number(value);
  if (!Number.isInteger(n) || n < 0 || n > 65535) throw new InvalidArgumentError('Port must be an integer 0-65535.');
  return n;
}

/**
 * Stale threshold in minutes -> ms. `0` disables staleness; anything else must be at least the
 * 2-minute live window (AGENT_LIVE_WINDOW_MS), otherwise healthy agents would be orphaned.
 */
function parseStaleAfter(value: string): number {
  const min = Number(value);
  if (!Number.isFinite(min) || min < 0)
    throw new InvalidArgumentError('Stale threshold must be a number of minutes >= 0.');
  const ms = Math.round(min * 60_000);
  if (ms !== 0 && ms < AGENT_LIVE_WINDOW_MS) {
    throw new InvalidArgumentError(
      `Stale threshold must be 0 (off) or at least ${AGENT_LIVE_WINDOW_MS / 60_000} minutes.`,
    );
  }
  return ms;
}

/** Archive threshold in whole days; `0` disables the archive sweep. */
function parseArchiveAfterDays(value: string): number {
  const days = Number(value);
  if (value.trim() === '' || !Number.isInteger(days) || days < 0 || days > 3650) {
    throw new InvalidArgumentError('Archive threshold must be an integer number of days 0-3650 (0 = off).');
  }
  return days;
}

function openBrowser(url: string): void {
  const cmd =
    process.platform === 'win32'
      ? { bin: 'cmd', args: ['/c', 'start', '""', url] }
      : process.platform === 'darwin'
        ? { bin: 'open', args: [url] }
        : { bin: 'xdg-open', args: [url] };
  try {
    const child = spawn(cmd.bin, cmd.args, { stdio: 'ignore', detached: true });
    child.on('error', () => {});
    child.unref();
  } catch {
    // best effort
  }
}

async function appliedMigrationIds(dbPath: string): Promise<Set<string>> {
  if (dbPath === ':memory:' || !existsSync(dbPath)) return new Set();
  const { default: Database } = await import('better-sqlite3');
  const sqlite = new Database(dbPath, { readonly: true });
  try {
    return new Set(sqlite.prepare('SELECT id FROM _migrations').pluck().all() as string[]);
  } catch {
    return new Set(); // no _migrations table yet
  } finally {
    sqlite.close();
  }
}

// Heavy modules (server, database, MCP SDK) are imported inside the actions that need them, so the REST-client
// commands (`awm status` in a shell prompt, `awm task ...`) start fast.
const program = new Command();
program
  .name('awm')
  .description('AgentWorkingManager: a local task board for Claude Code agents')
  .version(`${serverVersion()} (protocol ${AWM_PROTOCOL_VERSION})`);

program
  .command('serve')
  .description('Start the AWM server (REST API, MCP endpoint and web UI)')
  .option('-p, --port <n>', 'port to listen on (env AWM_PORT, default 4000)', parsePort)
  .option('--host <addr>', 'interface to bind (env AWM_HOST, default 127.0.0.1)')
  .option('--db <path>', 'SQLite database file (env AWM_DB_PATH, default ~/.awm/awm.db)')
  .option(
    '--stale-after <min>',
    `mark agents stale after this many silent minutes; 0 disables (env AWM_STALE_AFTER_MIN, default ${AGENT_STALE_AFTER_MS / 60_000})`,
    parseStaleAfter,
  )
  .option(
    '--archive-after-days <n>',
    `archive done tasks untouched for this many days; 0 disables (env AWM_ARCHIVE_AFTER_DAYS, default ${DEFAULT_ARCHIVE_AFTER_DAYS})`,
    parseArchiveAfterDays,
  )
  .option(
    '--token <token>',
    'API token for /api and /mcp (env AWM_TOKEN, else ~/.awm/token; generated there for a non-loopback --host)',
  )
  .option(
    '--no-auth',
    'turn token authentication off (env AWM_AUTH=off); anyone who can reach the port gets full access',
  )
  .option('--tls-cert <file>', 'serve HTTPS with this PEM certificate (env AWM_TLS_CERT; needs --tls-key)')
  .option('--tls-key <file>', 'PEM private key for --tls-cert (env AWM_TLS_KEY)')
  .option('--no-push', 'turn Web Push off (env AWM_PUSH=off)')
  .option('--open', 'open the UI in the default browser')
  .action(
    async (opts: {
      tlsCert?: string;
      tlsKey?: string;
      push: boolean;
      port?: number;
      host?: string;
      db?: string;
      staleAfter?: number;
      archiveAfterDays?: number;
      token?: string;
      auth: boolean;
      open?: boolean;
    }) => {
      const port = opts.port ?? (process.env.AWM_PORT ? parsePort(process.env.AWM_PORT) : 4000);
      const hostname = opts.host ?? (process.env.AWM_HOST || '127.0.0.1');
      // Fail fast (exit 1) on an invalid AWM_MAX_BODY_BYTES / AWM_RATE_LIMIT / AWM_RATE_WINDOW_MS / AWM_TRUST_PROXY / AWM_LOCAL_PEERS.
      const { loadLimits } = await import('./http/limits.js');
      const limits = loadLimits(process.env);
      const { loadProxyConfig } = await import('./http/client-ip.js');
      const proxy = loadProxyConfig(process.env);
      const { defaultDbPath } = await import('./db/index.js');
      const { startServer } = await import('./server.js');
      const dbPath = opts.db ?? defaultDbPath();
      const staleAfterMs =
        opts.staleAfter ??
        (process.env.AWM_STALE_AFTER_MIN ? parseStaleAfter(process.env.AWM_STALE_AFTER_MIN) : undefined);
      const archiveAfterDays =
        opts.archiveAfterDays ??
        (process.env.AWM_ARCHIVE_AFTER_DAYS ? parseArchiveAfterDays(process.env.AWM_ARCHIVE_AFTER_DAYS) : undefined);
      if ((opts.tlsCert === undefined) !== (opts.tlsKey === undefined)) {
        console.error('awm serve: --tls-cert and --tls-key go together');
        process.exit(1);
      }
      const server = await startServer({
        port,
        hostname,
        ...(opts.tlsCert && opts.tlsKey ? { tls: { certFile: opts.tlsCert, keyFile: opts.tlsKey } } : {}),
        ...(opts.push === false ? { push: false } : {}),
        dbPath,
        limits,
        proxy,
        ...(staleAfterMs === undefined ? {} : { staleAfterMs }),
        ...(archiveAfterDays === undefined ? {} : { archiveAfterDays }),
        ...(opts.token === undefined ? {} : { token: opts.token }),
        ...(opts.auth === false ? { noAuth: true } : {}),
      });
      if (opts.open) openBrowser(server.url);
    },
  );

program
  .command('migrate')
  .description('Open the database, apply pending migrations and print a summary')
  .option('--db <path>', 'SQLite database file (env AWM_DB_PATH, default ~/.awm/awm.db)')
  .action(async (opts: { db?: string }) => {
    const { defaultDbPath, openDb } = await import('./db/index.js');
    const { MIGRATIONS } = await import('./db/migrations.js');
    const dbPath = opts.db ?? defaultDbPath();
    const before = await appliedMigrationIds(dbPath);
    const { sqlite } = openDb(dbPath);
    sqlite.close();
    const ids = MIGRATIONS.map((m) => m.id).sort();
    const applied = ids.filter((id) => !before.has(id));
    console.log(`Database: ${dbPath}`);
    console.log(`Applied now: ${applied.length ? applied.join(', ') : '(none)'}`);
    console.log(`Already applied: ${ids.filter((id) => before.has(id)).length}`);
    console.log('Pending: 0');
  });

/** URL baked into the post-commit hook: an explicit `--url`, else env `AWM_URL` / `AWM_MCP_URL`, else the default. */
function hookUrl(url: string): string {
  if (url !== DEFAULT_MCP_URL) return url;
  return process.env.AWM_URL || process.env.AWM_MCP_URL || url;
}

program
  .command('init')
  .description(
    'Configure a project for AWM: merge .mcp.json, add/upgrade the agent protocol block in CLAUDE.md and (with --hooks) Claude Code hooks in .claude/settings.local.json',
  )
  .argument('[targetDir]', 'project directory', '.')
  .option('--url <url>', 'MCP endpoint URL', DEFAULT_MCP_URL)
  .option('--hooks [sets]', 'install AWM hooks: stop (default), pretool, all (comma-separated), or none to remove them')
  .option(
    '--statusline [mode]',
    'install the AWM statusline segment into .claude/settings.local.json ("none" removes it)',
  )
  .option(
    '--plugin-dir <path>',
    'AWM plugin directory with the hook and statusline scripts (env AWM_PLUGIN_DIR; default: this checkout)',
  )
  .option(
    '--git-hook',
    'install a git post-commit hook that links commits by [awm:<id>] / [KEY-12] / branch key (with --remove: remove only that hook)',
  )
  .option(
    '--remove',
    'undo awm init: remove mcpServers.awm, the CLAUDE.md block, the AWM hooks, the AWM statusline and the AWM permissions',
  )
  .option(
    '--check',
    'only report the CLAUDE.md block, hooks and statusline state (exit 0 current, 1 awm init would fix it, 2 newer/corrupt)',
  )
  .option('--force', 'replace a block written by a newer awm (protocol downgrade)')
  .option(
    '--token [value]',
    'send this API token from .mcp.json (default: the ~/.awm/token file); plain text, prefer --token-env',
  )
  .option('--token-env [var]', 'send the token from an env variable: Authorization "Bearer ${VAR}" (default AWM_TOKEN)')
  .option('--no-token', 'remove the Authorization header from mcpServers.awm')
  .option('--no-repo-settings', 'do not create .claude/awm.json with the AWM plugin defaults')
  .option(
    '--no-permissions',
    'do not add the AWM board tools (mcp__plugin_awm_awm__*, mcp__awm__*) to permissions.allow in .claude/settings.json',
  )
  .action(
    async (
      targetDir: string,
      opts: {
        url: string;
        check?: boolean;
        force?: boolean;
        hooks?: string | true;
        statusline?: string | true;
        pluginDir?: string;
        remove?: boolean;
        gitHook?: boolean;
        token?: string | boolean;
        tokenEnv?: string | true;
        repoSettings?: boolean;
        permissions?: boolean;
      },
    ) => {
      if (opts.gitHook) {
        try {
          const res = opts.remove
            ? await removeGitHook({ targetDir })
            : await installGitHook({ targetDir, url: hookUrl(opts.url) });
          for (const line of gitHookLines(res)) console.log(line);
        } catch (err) {
          console.error(err instanceof Error ? err.message : String(err));
          process.exitCode = 2;
        }
        return;
      }
      if (opts.check) {
        const check = await runCheck({ targetDir, pluginDir: opts.pluginDir, url: opts.url });
        for (const line of checkLines(check)) console.log(line);
        process.exitCode = check.exitCode;
        return;
      }
      if (opts.remove) {
        let removed;
        try {
          removed = await runRemove({ targetDir });
        } catch (err) {
          if (!(err instanceof InitRefusedError)) throw err;
          console.error(err.message);
          process.exitCode = err.exitCode;
          return;
        }
        for (const line of removeLines(removed)) console.log(line);
        return;
      }
      const hooks = opts.hooks === undefined ? undefined : parseHookSets(opts.hooks);
      const statusline = opts.statusline === undefined ? undefined : parseStatusLineMode(opts.statusline);
      let result;
      try {
        const token = tokenOption(opts.token, opts.tokenEnv);
        result = await runInit({
          targetDir,
          url: opts.url,
          force: opts.force,
          hooks,
          statusline,
          pluginDir: opts.pluginDir,
          token,
          repoSettings: opts.repoSettings,
          permissions: opts.permissions,
        });
      } catch (err) {
        if (!(err instanceof InitRefusedError)) throw err;
        console.error(err.message);
        process.exitCode = err.exitCode;
        return;
      }
      for (const line of initLines(result, opts.url)) console.log(line);
    },
  );

program
  .command('export')
  .description('Print a Markdown (or JSON) changelog of the done tasks of a project; reads the database directly')
  .argument('[project]', 'project name (case-insensitive) or id; optional when there is exactly one project')
  .option('-f, --format <format>', 'md or json (with --all: json or csv)')
  .option('--all', 'export every task with its details (JSON envelope or CSV) instead of the changelog')
  .option('--scope <scope>', 'with --all: all, open or done (default all)')
  .option('--documents', 'with --all: include the latest version of each task document')
  .option('--since <date>', 'completed on or after this date (YYYY-MM-DD, UTC) or ISO-8601 time')
  .option('--until <date>', 'completed on or before this date (YYYY-MM-DD, inclusive, UTC) or ISO-8601 time')
  .option('--subtasks', 'list the done subtasks of each task')
  .option('--no-archived', 'leave out archived tasks (included by default)')
  .option('-o, --out <file>', 'write to this file instead of stdout')
  .option('--db <path>', 'SQLite database file (env AWM_DB_PATH, default ~/.awm/awm.db)')
  .action(
    async (
      project: string | undefined,
      opts: {
        format?: string;
        all?: boolean;
        scope?: string;
        documents?: boolean;
        since?: string;
        until?: string;
        subtasks?: boolean;
        archived: boolean;
        out?: string;
        db?: string;
      },
    ) => {
      const { ExportError, runExport, runFullExport } = await import('./cli/export.js');
      const { defaultDbPath } = await import('./db/index.js');
      if (opts.all) {
        if (opts.format === 'md') throw new ExportError('--all exports json or csv, not md');
        if (opts.since || opts.until || opts.subtasks)
          throw new ExportError('--since, --until and --subtasks belong to the changelog export, not --all');
        const full = await runFullExport({
          project,
          format: opts.format,
          scope: opts.scope,
          archived: opts.archived,
          documents: opts.documents,
          out: opts.out,
          dbPath: opts.db ?? defaultDbPath(),
        });
        if (full.outPath)
          console.error(
            `Wrote ${full.tasks} task(s) and ${full.subtasks} subtask(s) of ${full.projectName} to ${full.outPath}`,
          );
        else process.stdout.write(full.output);
        return;
      }
      if (opts.scope || opts.documents) throw new ExportError('--scope and --documents need --all');
      const result = await runExport({
        project,
        format: opts.format,
        since: opts.since,
        until: opts.until,
        subtasks: opts.subtasks,
        archived: opts.archived,
        out: opts.out,
        dbPath: opts.db ?? defaultDbPath(),
      });
      if (result.outPath) {
        console.error(`Wrote ${result.total} task(s) of ${result.projectName} to ${result.outPath}`);
      } else {
        process.stdout.write(result.output);
      }
    },
  );

program
  .command('backup')
  .description('Write a consistent snapshot of the database (safe while the server runs); reads the database directly')
  .option(
    '-o, --out <file>',
    'backup file; a name ending in .gz is gzip-compressed (default <db dir>/backups/awm-YYYYMMDD-HHmmss.db.gz, or env AWM_BACKUP_DIR; .db with AWM_BACKUP_COMPRESS=off)',
  )
  .option('--db <path>', 'SQLite database file (env AWM_DB_PATH, default ~/.awm/awm.db)')
  .option('--force', 'overwrite an existing --out file')
  .action(async (opts: { out?: string; db?: string; force?: boolean }) => {
    const { defaultBackupIo, runBackupCommand } = await import('./cli/backup.js');
    const { defaultDbPath } = await import('./db/index.js');
    process.exitCode = await runBackupCommand(
      { dbPath: opts.db ?? defaultDbPath(), ...(opts.out ? { out: opts.out } : {}), force: opts.force ?? false },
      defaultBackupIo(),
    );
  });

program
  .command('backup-prune')
  .description(
    'Apply the backup retention (env AWM_BACKUP_KEEP, AWM_BACKUP_MAX_AGE_DAYS) to the backup directory; used by scripts/deploy.mjs after its backup',
  )
  .option('--dir <path>', 'backup directory (env AWM_BACKUP_DIR, default <db dir>/backups)')
  .option('--db <path>', 'SQLite database file locating the default directory (env AWM_DB_PATH, default ~/.awm/awm.db)')
  .action(async (opts: { dir?: string; db?: string }) => {
    const { defaultBackupIo, runBackupPruneCommand } = await import('./cli/backup.js');
    const { defaultDbPath } = await import('./db/index.js');
    process.exitCode = runBackupPruneCommand(
      { dbPath: opts.db ?? defaultDbPath(), ...(opts.dir ? { dir: opts.dir } : {}) },
      defaultBackupIo(),
    );
  });

program
  .command('import')
  .description(
    'Replace the database with a backup (full replace; stop the server first). Writes a safety copy of the current database',
  )
  .argument('<file>', 'backup file written by awm backup (.db or .db.gz)')
  .option('--db <path>', 'SQLite database file to replace (env AWM_DB_PATH, default ~/.awm/awm.db)')
  .option('-p, --port <n>', 'port of awm serve to check for a running server (env AWM_PORT, default 4000)', parsePort)
  .option('-y, --yes', 'do not ask for confirmation (required when stdin is not a terminal)')
  .action(async (file: string, opts: { db?: string; port?: number; yes?: boolean }) => {
    const { defaultBackupIo, runImportCommand } = await import('./cli/backup.js');
    const { defaultDbPath } = await import('./db/index.js');
    const port = opts.port ?? (process.env.AWM_PORT ? parsePort(process.env.AWM_PORT) : 4000);
    process.exitCode = await runImportCommand(
      { file, dbPath: opts.db ?? defaultDbPath(), port, yes: opts.yes ?? false },
      defaultBackupIo(),
    );
  });

program
  .command('purge')
  .description(
    'Permanently remove trashed (soft-deleted) tasks and subtasks; reads the database directly. Activity entries are kept without links',
  )
  .option('--older-than <days>', 'only items deleted at least this many days ago (30 is a sensible choice)')
  .option('--all', 'every item in the trash')
  .option('--project <name|id>', 'only this project (default: every project)')
  .option('--dry-run', 'print what would be removed; change nothing')
  .option('--db <path>', 'SQLite database file (env AWM_DB_PATH, default ~/.awm/awm.db)')
  .action(async (opts: { olderThan?: string; all?: boolean; project?: string; dryRun?: boolean; db?: string }) => {
    const { parsePurgeArgs, purgeSummary, runPurge } = await import('./cli/purge.js');
    const { defaultDbPath } = await import('./db/index.js');
    const args = parsePurgeArgs(opts);
    const result = runPurge({ ...args, dbPath: opts.db ?? defaultDbPath() });
    for (const line of purgeSummary(result, args.olderThanDays)) console.log(line);
  });

program
  .command('backfill-links')
  .description(
    'One-off, idempotent: relativise file links stored before the rootPath/worktree fix (tasks, subtasks, handoff summaries); reads the database directly',
  )
  .option('--dry-run', 'print what would be rewritten; change nothing')
  .option('--db <path>', 'SQLite database file (env AWM_DB_PATH, default ~/.awm/awm.db)')
  .action(async (opts: { dryRun?: boolean; db?: string }) => {
    const { backfillSummary, runBackfillLinks } = await import('./cli/backfill-links.js');
    const { defaultDbPath } = await import('./db/index.js');
    const result = runBackfillLinks({ dbPath: opts.db ?? defaultDbPath(), dryRun: opts.dryRun === true });
    for (const line of backfillSummary(result)) console.log(line);
  });

/** `awm user ...`: run on the database file, print the lines, exit with the command's code. */
async function runUser(
  dbOpt: string | undefined,
  fn: (
    m: typeof import('./cli/user-cmd.js'),
    users: import('./services/index.js').UsersService,
  ) => import('./cli/user-cmd.js').UserCmdResult,
) {
  const m = await import('./cli/user-cmd.js');
  const { defaultDbPath } = await import('./db/index.js');
  const result = m.runUserCommand(dbOpt ?? defaultDbPath(), (users) => fn(m, users));
  for (const line of result.lines) (result.exitCode === 0 ? console.log : console.error)(line);
  process.exitCode = result.exitCode;
}

/** Base URL of printed login links: `--url`, `AWM_PUBLIC_URL`, else http://localhost:$AWM_PORT. */
const boardUrl = (url?: string) =>
  url ?? process.env.AWM_PUBLIC_URL ?? `http://localhost:${process.env.AWM_PORT || 4000}`;

const user = program
  .command('user')
  .description('Manage the named users of the board (reads the database directly; CONTRACT "Users")');

user
  .command('add')
  .description('Add a user and print its token and login link (shown once)')
  .argument('<name>', 'user name (unique, case-insensitive)')
  .option('--role <role>', 'admin | member | viewer', 'member')
  .option('--email <addr>', 'email address for the email channel')
  .option('--url <url>', 'board URL for the login link (env AWM_PUBLIC_URL, default http://localhost:$AWM_PORT)')
  .option('--db <path>', 'SQLite database file (env AWM_DB_PATH, default ~/.awm/awm.db)')
  .action(async (name: string, opts: { role: string; email?: string; url?: string; db?: string }) => {
    let role;
    try {
      const { parseRole } = await import('./cli/user-cmd.js');
      role = parseRole(opts.role);
    } catch (err) {
      console.error((err as Error).message);
      process.exitCode = 2;
      return;
    }
    await runUser(opts.db, (m, users) => m.userAdd(users, name, role, boardUrl(opts.url), opts.email));
  });

user
  .command('invite')
  .description('Create a single-use invite link (expires; shown once) for a new user')
  .option('--role <role>', 'admin | member | viewer', 'member')
  .option('--project <name...>', 'project(s) the new user joins (member role on each)')
  .option('--email <addr>', 'address the invite is meant for (recorded; sent only by the running server)')
  .option('--url <url>', 'board URL for the link (env AWM_PUBLIC_URL, default http://localhost:$AWM_PORT)')
  .option('--db <path>', 'SQLite database file (env AWM_DB_PATH, default ~/.awm/awm.db)')
  .action(async (opts: { role: string; project?: string[]; email?: string; url?: string; db?: string }) => {
    const m = await import('./cli/user-cmd.js');
    let role;
    try {
      role = m.parseRole(opts.role);
    } catch (err) {
      console.error((err as Error).message);
      process.exitCode = 2;
      return;
    }
    await runAccess(opts.db, (mod, s) =>
      mod.userInvite(s, { role, projects: opts.project ?? [], email: opts.email }, boardUrl(opts.url)),
    );
  });

user
  .command('list')
  .description('List the users (name, role, state)')
  .option('--db <path>', 'SQLite database file (env AWM_DB_PATH, default ~/.awm/awm.db)')
  .action(async (opts: { db?: string }) => runUser(opts.db, (m, users) => m.userList(users)));

user
  .command('email')
  .description("Set a user's email address (`none` clears it)")
  .argument('<name>', 'user name')
  .argument('<address>', 'email address, or none')
  .option('--db <path>', 'SQLite database file (env AWM_DB_PATH, default ~/.awm/awm.db)')
  .action(async (name: string, address: string, opts: { db?: string }) =>
    runUser(opts.db, (m, users) => m.userSetEmail(users, name, address)),
  );

user
  .command('link')
  .description("Issue a new login link for a user (the old one and the user's sessions stop working)")
  .argument('<name>', 'user name')
  .option('--url <url>', 'board URL for the login link (env AWM_PUBLIC_URL, default http://localhost:$AWM_PORT)')
  .option('--db <path>', 'SQLite database file (env AWM_DB_PATH, default ~/.awm/awm.db)')
  .action(async (name: string, opts: { url?: string; db?: string }) =>
    runUser(opts.db, (m, users) => m.userLink(users, name, boardUrl(opts.url))),
  );

for (const [cmd, active] of [
  ['deactivate', false],
  ['activate', true],
] as const) {
  user
    .command(cmd)
    .description(active ? 'Reactivate a user' : 'Deactivate a user (the token is refused; the name stays in history)')
    .argument('<name>', 'user name')
    .option('--db <path>', 'SQLite database file (env AWM_DB_PATH, default ~/.awm/awm.db)')
    .action(async (name: string, opts: { db?: string }) =>
      runUser(opts.db, (m, users) => m.userSetActive(users, name, active)),
    );
}

/** Runs an access command (grant / revoke / access) on the database file. */
async function runAccess(
  dbOpt: string | undefined,
  fn: (
    m: typeof import('./cli/user-cmd.js'),
    s: import('./services/index.js').Services,
  ) => import('./cli/user-cmd.js').UserCmdResult,
) {
  const m = await import('./cli/user-cmd.js');
  const { defaultDbPath } = await import('./db/index.js');
  const result = m.runServicesCommand(dbOpt ?? defaultDbPath(), (s) => fn(m, s));
  for (const line of result.lines) (result.exitCode === 0 ? console.log : console.error)(line);
  process.exitCode = result.exitCode;
}

user
  .command('grant')
  .description('Add a user to a project or change their project role (CONTRACT "Project access")')
  .argument('<name>', 'user name')
  .argument('<project>', 'project name')
  .option('--role <role>', 'member | owner', 'member')
  .option('--db <path>', 'SQLite database file (env AWM_DB_PATH, default ~/.awm/awm.db)')
  .action(async (name: string, project: string, opts: { role: string; db?: string }) => {
    let role;
    try {
      role = (await import('./cli/user-cmd.js')).parseProjectRole(opts.role);
    } catch (err) {
      console.error((err as Error).message);
      process.exitCode = 2;
      return;
    }
    await runAccess(opts.db, (m, s) => m.userGrant(s, name, project, role));
  });

user
  .command('revoke')
  .description("Remove a user's membership of a project")
  .argument('<name>', 'user name')
  .argument('<project>', 'project name')
  .option('--db <path>', 'SQLite database file (env AWM_DB_PATH, default ~/.awm/awm.db)')
  .action(async (name: string, project: string, opts: { db?: string }) =>
    runAccess(opts.db, (m, s) => m.userRevoke(s, name, project)),
  );

user
  .command('access')
  .description("Show a project's visibility and members; --visibility switches it")
  .argument('<project>', 'project name')
  .option('--visibility <visibility>', 'open | restricted')
  .option('--db <path>', 'SQLite database file (env AWM_DB_PATH, default ~/.awm/awm.db)')
  .action(async (project: string, opts: { visibility?: string; db?: string }) => {
    let visibility: import('@awm/shared').ProjectVisibility | undefined;
    try {
      if (opts.visibility !== undefined)
        visibility = (await import('./cli/user-cmd.js')).parseVisibility(opts.visibility);
    } catch (err) {
      console.error((err as Error).message);
      process.exitCode = 2;
      return;
    }
    await runAccess(opts.db, (m, s) => m.userAccess(s, project, visibility));
  });

/** REST-client commands: usage errors exit 2 (not commander's 1), like an unreachable server. */
const usageExit = (err: CommanderError) => process.exit(err.exitCode === 0 ? 0 : 2);

/** `--url` / `--project` / `--agent`, shared by every `awm task` subcommand. */
function withCommon(cmd: Command, agent = true): Command {
  cmd
    .option('--url <url>', 'AWM server URL (env AWM_URL, default http://localhost:$AWM_PORT or 4000)')
    .option(
      '--project <name|id>',
      'project (env AWM_PROJECT; default: by rootPath of the current directory, then its folder name)',
    )
    .option('--token <token>', 'API token of a server that requires one (env AWM_TOKEN, else ~/.awm/token)');
  if (agent) {
    cmd.option(
      '--agent <id>',
      'act as this registered agent (env AWM_AGENT_ID); <agentId>.<secret> adds its credential (or env AWM_AGENT_SECRET)',
    );
  }
  return cmd;
}

async function runTask(fn: (ctx: ReturnType<typeof defaultCliContext>) => Promise<void>): Promise<void> {
  const ctx = defaultCliContext();
  process.exitCode = await runCliCommand(ctx, () => fn(ctx));
}

const task = program
  .command('task')
  .description('List, show, claim, release, finish, annotate or import tasks of the running server (REST client)')
  .exitOverride(usageExit);

withCommon(
  task
    .command('list')
    .description('List the open tasks of the project (todo, in_progress, blocked)')
    .option('--status <s>', 'only this status (comma list allowed: todo,in_progress,in_review,done,blocked)')
    .option('--all', 'every status (archived tasks excluded)')
    .option('--json', 'print the raw TaskWithCounts[] JSON'),
  false,
).action((opts: CommonOptions & { status?: string; all?: boolean; json?: boolean }) =>
  runTask((ctx) => taskList(ctx, opts)),
);

withCommon(
  task
    .command('show')
    .description('Show one task: status, assignee, subtasks, notes, handoff')
    .argument('<id>', 'task id or unique prefix (at least 4 characters)')
    .option('--json', 'print the raw TaskDetail JSON'),
  false,
).action((id: string, opts: CommonOptions & { json?: boolean }) => runTask((ctx) => taskShow(ctx, id, opts)));

withCommon(
  task
    .command('claim')
    .description('Claim the task as the agent (--agent / AWM_AGENT_ID), or as a human just set it in_progress')
    .argument('<id>', 'task id or unique prefix (at least 4 characters)'),
).action((id: string, opts: CommonOptions) => runTask((ctx) => taskClaim(ctx, id, opts)));

withCommon(
  task
    .command('release')
    .description('Give your claimed task back (needs an agent id); in_progress returns to todo')
    .argument('<id>', 'task id or unique prefix (at least 4 characters)')
    .option('--note <text>', 'handoff note appended to the task'),
).action((id: string, opts: CommonOptions & { note?: string }) => runTask((ctx) => taskRelease(ctx, id, opts)));

withCommon(
  task
    .command('done')
    .description('Mark the task done (warns about open subtasks); no-op when already done')
    .argument('<id>', 'task id or unique prefix (at least 4 characters)')
    .option('--note <text>', 'note appended before the status change'),
).action((id: string, opts: CommonOptions & { note?: string }) => runTask((ctx) => taskDone(ctx, id, opts)));

withCommon(
  task
    .command('note')
    .description('Add a note entry to the task (or one of its subtasks)')
    .argument('<id>', 'task id or unique prefix (at least 4 characters)')
    .argument('<text>', 'note text, or - to read it from stdin')
    .option('--subtask <subtaskId>', 'add the note to this subtask (full id) instead'),
).action((id: string, text: string, opts: CommonOptions & { subtask?: string }) =>
  runTask((ctx) => taskNote(ctx, id, text, opts)),
);

withCommon(
  task
    .command('import')
    .description(
      'Import tasks from an AWM JSON export, a CSV file (AWM, Jira, Asana, Trello or any, with --map) or a Trello board JSON; previews first',
    )
    .argument('<file>', 'file to import')
    .option('--format <format>', 'awm-json | csv | trello (default: inferred from the extension and content)')
    .option(
      '--map <pairs>',
      'CSV column mapping "Column=field,..." (field: title, status, labels, ... field:<name> or ignore); detected columns otherwise',
    )
    .option('--status-map <pairs>', 'file status value -> AWM status, "Doing=in_progress,Shipped=done"')
    .option('--delimiter <char>', 'CSV delimiter: "," ";" or tab (default: detected)')
    .option('--skip-duplicates', 'leave out tasks whose title already exists in the project')
    .option('--preserve-timestamps', "keep the file's created / completed times instead of the import time")
    .option('--map-assignees', "assign open tasks to this project's agents by the file's assignee name")
    .option('--dry-run', 'only print the preview; write nothing'),
).action((file: string, opts: ImportCliOptions) => runTask((ctx) => taskImport(ctx, file, opts)));

withCommon(
  task
    .command('migrate')
    .description(
      'Pull a project from another AWM (its URL and project name or id) into the current project; previews first',
    )
    .argument('<url>', 'the other AWM, e.g. http://192.168.1.20:4000')
    .argument('<project>', 'its project: name (case-insensitive) or id')
    .option('--remote-token <token>', "the other AWM's token (env AWM_REMOTE_TOKEN); --token stays this server's")
    .option('--scope <scope>', 'all | open | done (default all)')
    .option('--no-archived', 'leave archived done tasks out')
    .option('--no-documents', 'leave task documents out')
    .option('--skip-duplicates', 'leave out tasks whose title already exists in the project')
    .option('--preserve-timestamps', 'keep the original created / completed times instead of the import time')
    .option('--map-assignees', "assign open tasks to this project's agents by the original assignee name")
    .option('--dry-run', 'only print the preview; write nothing'),
).action((url: string, project: string, opts: MigrateCliOptions) =>
  runTask((ctx) => taskMigrate(ctx, url, project, opts)),
);

withCommon(
  task
    .command('link-commit')
    .description(
      'Link a git commit to the task named by [awm:<id>] / [KEY-12] in its message (else the key in the branch name); used by the post-commit hook, always exits 0',
    )
    .option('--rev <rev>', 'commit to link (default HEAD)'),
  false,
).action((opts: CommonOptions & { rev?: string }) =>
  taskLinkCommit(defaultCliContext(), opts).then((code) => {
    process.exitCode = code;
  }),
);

program
  .command('status')
  .description(
    'One-line task summary of the current project for a shell prompt; prints nothing when the server is down',
  )
  .option('--url <url>', 'AWM server URL (env AWM_URL, default http://localhost:$AWM_PORT or 4000)')
  .option(
    '--project <name|id>',
    'project (env AWM_PROJECT; default: by rootPath of the current directory, then its folder name)',
  )
  .option('--token <token>', 'API token of a server that requires one (env AWM_TOKEN, else ~/.awm/token)')
  .option('--json', 'print {project, todo, in_progress, in_review (review gate only), blocked, done}')
  .option('--verbose', 'print why nothing was printed (stderr) and exit non-zero')
  .exitOverride(usageExit)
  .action(async (opts: { url?: string; project?: string; token?: string; json?: boolean; verbose?: boolean }) => {
    process.exitCode = await runStatus(defaultCliContext(), opts);
  });

withCommon(
  program
    .command('worker')
    .description(
      'Run Claude Code on tasks a human approved with the marker label: claim, worktree, headless claude -p, PR; stops at in_review (never merges or deploys)',
    )
    .option('--label <name>', 'marker label of approved tasks (default ready-for-agent)')
    .option('--root <dir>', 'repository the worktrees branch from (default: the current directory)')
    .option('--base <branch>', 'base branch on origin (default main)')
    .option('--concurrency <n>', 'parallel slots, 1-8 (default 1); each slot is its own agent worker-<host>-<n>')
    .option('--model <model>', 'Claude model of the headless run')
    .option('--permission-mode <mode>', 'auto (default), acceptEdits, default, plan, dontAsk or bypassPermissions')
    .option('--allowed-tools <list>', 'comma list passed as --allowedTools (default: none)')
    .option(
      '--disallowed-tools <list>',
      'comma list passed as --disallowedTools (default: Bash(gh pr merge:*),Bash(node scripts/deploy.mjs:*))',
    )
    .option('--max-turns <n>', 'max agent turns per run (default 200)')
    .option('--max-budget-usd <usd>', 'max spend per run')
    .option('--max-attempts <n>', 'failed attempts before the task is escalated to blocked (default 3)')
    .option('--step-timeout <min>', 'minutes without progress before a run times out (default 30)')
    .option('--run-timeout <min>', 'minutes of wall time per run (default 90)')
    .option('--poll <sec>', 'seconds between polls for new tasks (default 30)')
    .option('--pr <mode>', 'github (default: gh pr create) or none')
    .option('--setup <cmd>', 'shell command run in each fresh worktree before the agent starts')
    .option('--plugin-dir <dir>', 'AWM plugin directory (default: the installed awm@awm plugin)')
    .option('--claude-bin <path>', 'Claude Code binary (default claude)')
    .option('--gh-bin <path>', 'GitHub CLI binary (default gh)')
    .option(
      '--sandbox <mode>',
      'none (default) or docker: run claude and --setup in a disposable container (env AWM_WORKER_SANDBOX)',
    )
    .option(
      '--sandbox-image <ref>',
      'image of the sandbox container (default awm-worker:local; env AWM_WORKER_SANDBOX_IMAGE)',
    )
    .option(
      '--sandbox-network <name>',
      'docker network of the sandbox container (default: docker bridge; env AWM_WORKER_SANDBOX_NETWORK)',
    )
    .option(
      '--sandbox-proxy <url>',
      'egress proxy for the container, set as HTTP(S)_PROXY (env AWM_WORKER_SANDBOX_PROXY)',
    )
    .option('--docker-bin <path>', 'docker binary (default docker)')
    .option('--once', 'take one task, run it and exit (0 when it reached in_review, else 1)')
    .option('--dry-run', 'run the checks, print the candidate tasks and exit (writes nothing)')
    .option('--set-review-gate', "turn the project's review gate on if it is off (as a human)")
    .exitOverride(usageExit),
  false,
).action(async (opts: WorkerCmdFlags) => {
  process.exitCode = await workerCommand(defaultCliContext(), opts);
});

program.parseAsync(process.argv).catch((err: unknown) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
