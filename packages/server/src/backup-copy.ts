import { spawn } from 'node:child_process';
import { copyFileSync, mkdirSync, renameSync, rmSync } from 'node:fs';
import { basename, dirname, isAbsolute, join } from 'node:path';
import type { BackupCopyResult } from '@awm/shared';

export const DEFAULT_BACKUP_COPY_TIMEOUT_SEC = 600;
const TAIL_CHARS = 2000;
const TARGET_CHARS = 200;

export interface BackupCopyOptions {
  /** Applied to the copy directory after a directory copy; a throw is logged as a warning only. */
  prune?: (dir: string) => unknown;
  warn?: (message: string) => void;
}

const errText = (err: unknown) => (err instanceof Error ? err.message : String(err));

/** POSIX single quotes; cmd.exe double quotes. */
export function shellQuote(value: string, win32: boolean = process.platform === 'win32'): string {
  return win32 ? `"${value.replace(/"/g, '""')}"` : `'${value.replace(/'/g, `'\\''`)}'`;
}

/** An absolute path without whitespace is a directory target, anything else a shell command. */
export function isDirectoryTarget(value: string): boolean {
  return !/\s/.test(value) && isAbsolute(value);
}

function copyToDir(file: string, dir: string, opts: BackupCopyOptions): BackupCopyResult {
  mkdirSync(dir, { recursive: true });
  const dest = join(dir, basename(file));
  const tmp = `${dest}.tmp-${process.pid}`;
  try {
    copyFileSync(file, tmp);
    renameSync(tmp, dest);
  } catch (err) {
    rmSync(tmp, { force: true });
    throw err;
  }
  try {
    opts.prune?.(dir);
  } catch (err) {
    opts.warn?.(`[awm] backup: retention in the copy directory ${dir} failed: ${errText(err)}`);
  }
  return { ok: true, target: dir };
}

function runCommand(file: string, command: string, timeoutSec: number): Promise<BackupCopyResult> {
  const win32 = process.platform === 'win32';
  const target = command.length > TARGET_CHARS ? `${command.slice(0, TARGET_CHARS)}...` : command;
  const line = command.split('{file}').join(shellQuote(file, win32));
  return new Promise((resolve) => {
    let tail = '';
    let settled = false;
    let timer: NodeJS.Timeout | undefined;
    const finish = (r: BackupCopyResult) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve(r);
    };
    const fail = (message: string) =>
      finish({ ok: false, target, error: tail.trim() ? `${message}: ${tail.trim()}` : message });
    const sh = win32 ? 'cmd' : '/bin/sh';
    const args = win32 ? ['/d', '/s', '/c', line] : ['-c', line];
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(sh, args, {
        env: { ...process.env, AWM_BACKUP_FILE: file, AWM_BACKUP_DIR: dirname(file) },
        stdio: ['ignore', 'pipe', 'pipe'],
        detached: !win32,
        windowsVerbatimArguments: win32,
      });
    } catch (err) {
      resolve({ ok: false, target, error: errText(err) });
      return;
    }
    timer = setTimeout(() => {
      try {
        if (!win32 && child.pid) process.kill(-child.pid, 'SIGKILL');
        else child.kill('SIGKILL');
      } catch {
        /* already gone */
      }
      fail(`timed out after ${timeoutSec}s`);
    }, timeoutSec * 1000);
    const collect = (chunk: Buffer) => {
      tail = (tail + chunk.toString('utf8')).slice(-TAIL_CHARS);
    };
    child.stdout?.on('data', collect);
    child.stderr?.on('data', collect);
    child.on('error', (err) => fail(`could not run the copy command: ${errText(err)}`));
    child.on('close', (code, signal) => {
      if (code === 0) finish({ ok: true, target });
      else fail(signal ? `copy command killed by ${signal}` : `copy command exited with code ${code}`);
    });
  });
}

/**
 * Off-host copy from `AWM_BACKUP_COPY` (undefined when unset / empty): a directory (absolute path without whitespace)
 * or a shell command with `{file}` and env `AWM_BACKUP_FILE` / `AWM_BACKUP_DIR`. The returned function never throws.
 */
export function createBackupCopy(
  env: NodeJS.ProcessEnv = process.env,
  opts: BackupCopyOptions = {},
): ((file: string) => Promise<BackupCopyResult>) | undefined {
  const spec = env.AWM_BACKUP_COPY?.trim();
  if (!spec) return undefined;
  const rawTimeout = Number(env.AWM_BACKUP_COPY_TIMEOUT_SEC);
  const timeoutSec = Number.isFinite(rawTimeout) && rawTimeout > 0 ? rawTimeout : DEFAULT_BACKUP_COPY_TIMEOUT_SEC;
  return async (file) => {
    try {
      if (isDirectoryTarget(spec)) return copyToDir(file, spec, opts);
      return await runCommand(file, spec, timeoutSec);
    } catch (err) {
      return { ok: false, target: spec.slice(0, TARGET_CHARS), error: errText(err) };
    }
  };
}
