#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import Database from 'better-sqlite3';
import { Command, InvalidArgumentError } from 'commander';
import { runInit, DEFAULT_MCP_URL } from './cli/init.js';
import { defaultDbPath, openDb } from './db/index.js';
import { MIGRATIONS } from './db/migrations.js';
import { startServer } from './server.js';

function parsePort(value: string): number {
  const n = Number(value);
  if (!Number.isInteger(n) || n < 0 || n > 65535) throw new InvalidArgumentError('Port must be an integer 0-65535.');
  return n;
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

function appliedMigrationIds(dbPath: string): Set<string> {
  if (dbPath === ':memory:' || !existsSync(dbPath)) return new Set();
  const sqlite = new Database(dbPath, { readonly: true });
  try {
    return new Set(sqlite.prepare('SELECT id FROM _migrations').pluck().all() as string[]);
  } catch {
    return new Set(); // no _migrations table yet
  } finally {
    sqlite.close();
  }
}

const program = new Command();
program.name('awm').description('AgentWorkingManager: a local task board for Claude Code agents').version('0.1.0');

program
  .command('serve')
  .description('Start the AWM server (REST API, MCP endpoint and web UI)')
  .option('-p, --port <n>', 'port to listen on (env AWM_PORT, default 4000)', parsePort)
  .option('--host <addr>', 'interface to bind (env AWM_HOST, default 127.0.0.1)')
  .option('--db <path>', 'SQLite database file (env AWM_DB_PATH, default ~/.awm/awm.db)')
  .option('--open', 'open the UI in the default browser')
  .action(async (opts: { port?: number; host?: string; db?: string; open?: boolean }) => {
    const port = opts.port ?? (process.env.AWM_PORT ? parsePort(process.env.AWM_PORT) : 4000);
    const hostname = opts.host ?? (process.env.AWM_HOST || '127.0.0.1');
    const dbPath = opts.db ?? defaultDbPath();
    const server = await startServer({ port, hostname, dbPath });
    if (opts.open) openBrowser(server.url);
  });

program
  .command('migrate')
  .description('Open the database, apply pending migrations and print a summary')
  .option('--db <path>', 'SQLite database file (env AWM_DB_PATH, default ~/.awm/awm.db)')
  .action((opts: { db?: string }) => {
    const dbPath = opts.db ?? defaultDbPath();
    const before = appliedMigrationIds(dbPath);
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
  .description('Configure a project for AWM: merge .mcp.json and add the agent protocol to CLAUDE.md')
  .argument('[targetDir]', 'project directory', '.')
  .option('--url <url>', 'MCP endpoint URL', DEFAULT_MCP_URL)
  .action(async (targetDir: string, opts: { url: string }) => {
    const result = await runInit({ targetDir, url: opts.url });
    console.log(`Wrote ${result.mcpJsonPath} (mcpServers.awm -> ${opts.url})`);
    console.log(`${result.claudeMdAction === 'unchanged' ? 'Unchanged' : `Wrote (${result.claudeMdAction})`} ${result.claudeMdPath}`);
  });

program.parseAsync(process.argv).catch((err: unknown) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
