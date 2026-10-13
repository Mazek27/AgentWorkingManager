/**
 * `awm worker`: reads `.claude/awm.json` (key `worker`), parses the options and runs the worker loop. The loop
 * (`../worker/loop.js`, with git / child process / runner code) is imported lazily, so other commands never load it.
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { type WorkerFlags, parseWorkerOptions } from '../worker/options.js';
import { type CliContext, CliError, type CommonOptions } from './client.js';
import { REPO_SETTINGS_FILE } from './repo-settings.js';

export type WorkerCmdFlags = WorkerFlags & Omit<CommonOptions, 'agent'>;

type LoopModule = Pick<typeof import('../worker/loop.js'), 'runWorker' | 'defaultWorkerDeps'>;

export interface WorkerCmdIo {
  /** File read; null = missing. */
  readText?: (p: string) => string | null;
  load?: () => Promise<LoopModule>;
}

const readOrNull = (p: string): string | null => {
  try {
    return readFileSync(p, 'utf8');
  } catch {
    return null;
  }
};

/** The parsed `.claude/awm.json` of `root` (null when absent); invalid JSON is a usage error. */
export function readRepoSettings(root: string, readText: (p: string) => string | null = readOrNull): unknown {
  const file = path.join(root, REPO_SETTINGS_FILE);
  const raw = readText(file);
  if (raw === null) return null;
  try {
    return JSON.parse(raw.replace(/^﻿+/, '')) as unknown;
  } catch (err) {
    throw new CliError(`${file}: invalid JSON: ${(err as Error).message}`, 2);
  }
}

/** Runs `awm worker`; returns the exit code (0 ok / `--once` reached in_review, 1 failure, 2 usage or preflight). */
export async function workerCommand(ctx: CliContext, flags: WorkerCmdFlags, io: WorkerCmdIo = {}): Promise<number> {
  try {
    const root = path.resolve(ctx.cwd, flags.root?.trim() || '.');
    const settings = readRepoSettings(root, io.readText);
    const opts = parseWorkerOptions(flags, settings, ctx.env, ctx.cwd);
    const { runWorker, defaultWorkerDeps } = await (io.load ?? (() => import('../worker/loop.js')))();
    return await runWorker(opts, defaultWorkerDeps(ctx, { url: flags.url, token: flags.token, project: opts.project }));
  } catch (err) {
    if (err instanceof CliError) {
      ctx.stderr(`${err.message}\n`);
      return err.exitCode;
    }
    ctx.stderr(`${err instanceof Error ? err.message : String(err)}\n`);
    return 1;
  }
}
