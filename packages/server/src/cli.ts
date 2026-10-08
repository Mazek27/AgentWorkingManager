#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { Command, type CommanderError, InvalidArgumentError } from 'commander';
import { AGENT_LIVE_WINDOW_MS, AGENT_STALE_AFTER_MS, AWM_PROTOCOL_VERSION, DEFAULT_ARCHIVE_AFTER_DAYS } from '@awm/shared';
import { type CommonOptions, defaultCliContext } from './cli/client.js';
import { DEFAULT_MCP_URL, InitRefusedError, runCheck, runInit } from './cli/init.js';
import { runStatus } from './cli/status-cmd.js';
import { runCliCommand, taskClaim, taskDone, taskList, taskNote, taskRelease, taskShow } from './cli/task-cmd.js';
import { serverVersion } from './util.js';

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
  if (!Number.isFinite(min) || min < 0) throw new InvalidArgumentError('Stale threshold must be a number of minutes >= 0.');
  const ms = Math.round(min * 60_000);
  if (ms !== 0 && ms < AGENT_LIVE_WINDOW_MS) {
    throw new InvalidArgumentError(`Stale threshold must be 0 (off) or at least ${AGENT_LIVE_WINDOW_MS / 60_000} minutes.`);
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
program.name('awm').description('AgentWorkingManager: a local task board for Claude Code agents').version(`${serverVersion()} (protocol ${AWM_PROTOCOL_VERSION})`);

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
  .option('--open', 'open the UI in the default browser')
  .action(async (opts: { port?: number; host?: string; db?: string; staleAfter?: number; archiveAfterDays?: number; open?: boolean }) => {
    const port = opts.port ?? (process.env.AWM_PORT ? parsePort(process.env.AWM_PORT) : 4000);
    const hostname = opts.host ?? (process.env.AWM_HOST || '127.0.0.1');
    const { defaultDbPath } = await import('./db/index.js');
    const { startServer } = await import('./server.js');
    const dbPath = opts.db ?? defaultDbPath();
    const staleAfterMs =
      opts.staleAfter ?? (process.env.AWM_STALE_AFTER_MIN ? parseStaleAfter(process.env.AWM_STALE_AFTER_MIN) : undefined);
    const archiveAfterDays =
      opts.archiveAfterDays ??
      (process.env.AWM_ARCHIVE_AFTER_DAYS ? parseArchiveAfterDays(process.env.AWM_ARCHIVE_AFTER_DAYS) : undefined);
    const server = await startServer({
      port,
      hostname,
      dbPath,
      ...(staleAfterMs === undefined ? {} : { staleAfterMs }),
      ...(archiveAfterDays === undefined ? {} : { archiveAfterDays }),
    });
    if (opts.open) openBrowser(server.url);
  });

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

program
  .command('init')
  .description('Configure a project for AWM: merge .mcp.json and add/upgrade the agent protocol block in CLAUDE.md')
  .argument('[targetDir]', 'project directory', '.')
  .option('--url <url>', 'MCP endpoint URL', DEFAULT_MCP_URL)
  .option('--check', 'only report the CLAUDE.md block state (exit 0 current, 1 missing/outdated/modified, 2 newer/corrupt)')
  .option('--force', 'replace a block written by a newer awm (protocol downgrade)')
  .action(async (targetDir: string, opts: { url: string; check?: boolean; force?: boolean }) => {
    if (opts.check) {
      const check = await runCheck({ targetDir });
      console.log(`${check.claudeMdPath}: ${check.message}`);
      process.exitCode = check.exitCode;
      return;
    }
    let result;
    try {
      result = await runInit({ targetDir, url: opts.url, force: opts.force });
    } catch (err) {
      if (!(err instanceof InitRefusedError)) throw err;
      console.error(err.message);
      process.exitCode = err.exitCode;
      return;
    }
    const { previous } = result;
    console.log(`Wrote ${result.mcpJsonPath} (mcpServers.awm -> ${opts.url})`);
    console.log(`${result.claudeMdAction === 'unchanged' ? 'Unchanged' : `Wrote (${result.claudeMdAction})`} ${result.claudeMdPath}`);
    if (previous.state === 'outdated') console.log(`Upgraded AWM block: protocol v${previous.version} -> v${AWM_PROTOCOL_VERSION}`);
    if (previous.state === 'modified') console.log('replaced locally modified block');
    if (previous.state === 'newer') console.log(`Downgraded AWM block (--force): protocol v${previous.version} -> v${AWM_PROTOCOL_VERSION}`);
  });

program
  .command('export')
  .description('Print a Markdown (or JSON) changelog of the done tasks of a project; reads the database directly')
  .argument('[project]', 'project name (case-insensitive) or id; optional when there is exactly one project')
  .option('-f, --format <format>', 'md or json', 'md')
  .option('--since <date>', 'completed on or after this date (YYYY-MM-DD, UTC) or ISO-8601 time')
  .option('--until <date>', 'completed on or before this date (YYYY-MM-DD, inclusive, UTC) or ISO-8601 time')
  .option('--subtasks', 'list the done subtasks of each task')
  .option('--no-archived', 'leave out archived tasks (included by default)')
  .option('-o, --out <file>', 'write to this file instead of stdout')
  .option('--db <path>', 'SQLite database file (env AWM_DB_PATH, default ~/.awm/awm.db)')
  .action(
    async (
      project: string | undefined,
      opts: { format: string; since?: string; until?: string; subtasks?: boolean; archived: boolean; out?: string; db?: string },
    ) => {
      const { runExport } = await import('./cli/export.js');
      const { defaultDbPath } = await import('./db/index.js');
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

/** REST-client commands: usage errors exit 2 (not commander's 1), like an unreachable server. */
const usageExit = (err: CommanderError) => process.exit(err.exitCode === 0 ? 0 : 2);

/** `--url` / `--project` / `--agent`, shared by every `awm task` subcommand. */
function withCommon(cmd: Command, agent = true): Command {
  cmd
    .option('--url <url>', 'AWM server URL (env AWM_URL, default http://localhost:$AWM_PORT or 4000)')
    .option('--project <name|id>', 'project (env AWM_PROJECT; default: by rootPath of the current directory, then its folder name)');
  if (agent) cmd.option('--agent <id>', 'act as this registered agent (env AWM_AGENT_ID)');
  return cmd;
}

async function runTask(fn: (ctx: ReturnType<typeof defaultCliContext>) => Promise<void>): Promise<void> {
  const ctx = defaultCliContext();
  process.exitCode = await runCliCommand(ctx, () => fn(ctx));
}

const task = program
  .command('task')
  .description('List, show, claim, release, finish or annotate tasks of the running server (REST client)')
  .exitOverride(usageExit);

withCommon(
  task
    .command('list')
    .description('List the open tasks of the project (todo, in_progress, blocked)')
    .option('--status <s>', 'only this status (comma list allowed: todo,in_progress,done,blocked)')
    .option('--all', 'every status (archived tasks excluded)')
    .option('--json', 'print the raw TaskWithCounts[] JSON'),
  false,
).action((opts: CommonOptions & { status?: string; all?: boolean; json?: boolean }) => runTask((ctx) => taskList(ctx, opts)));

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
    .description('Append a note to the task (or one of its subtasks)')
    .argument('<id>', 'task id or unique prefix (at least 4 characters)')
    .argument('<text>', 'note text, or - to read it from stdin')
    .option('--subtask <subtaskId>', 'append to this subtask (full id) instead'),
).action((id: string, text: string, opts: CommonOptions & { subtask?: string }) => runTask((ctx) => taskNote(ctx, id, text, opts)));

program
  .command('status')
  .description('One-line task summary of the current project for a shell prompt; prints nothing when the server is down')
  .option('--url <url>', 'AWM server URL (env AWM_URL, default http://localhost:$AWM_PORT or 4000)')
  .option('--project <name|id>', 'project (env AWM_PROJECT; default: by rootPath of the current directory, then its folder name)')
  .option('--json', 'print {project, todo, in_progress, blocked, done}')
  .option('--verbose', 'print why nothing was printed (stderr) and exit non-zero')
  .exitOverride(usageExit)
  .action(async (opts: { url?: string; project?: string; json?: boolean; verbose?: boolean }) => {
    process.exitCode = await runStatus(defaultCliContext(), opts);
  });

program.parseAsync(process.argv).catch((err: unknown) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
