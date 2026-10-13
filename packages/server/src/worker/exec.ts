import { spawn } from 'node:child_process';
import type { ExecFn } from './types.js';

/** Max bytes kept per stream; longer output keeps its tail. */
const MAX_OUTPUT = 1024 * 1024;

const keepTail = (s: string) => (s.length > MAX_OUTPUT ? s.slice(-MAX_OUTPUT) : s);

/**
 * `ExecFn` over `child_process.spawn` (no shell): collects stdout / stderr, kills the child after `timeoutMs`
 * (code null), and turns a spawn error (missing binary) into `{code: null, stderr: <message>}` instead of rejecting.
 */
export const nodeExec: ExecFn = (cmd, args, opts = {}) =>
  new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    let settled = false;
    const done = (code: number | null, extra = '') => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ code, stdout: keepTail(stdout), stderr: keepTail(stderr + extra) });
    };
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(cmd, args, {
        cwd: opts.cwd,
        env: (opts.env ?? process.env) as NodeJS.ProcessEnv,
        stdio: [opts.input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
        windowsHide: true,
      });
    } catch (err) {
      resolve({ code: null, stdout: '', stderr: (err as Error).message });
      return;
    }
    const timer = opts.timeoutMs
      ? setTimeout(() => {
          child.kill('SIGKILL');
          done(null, `\n${cmd} timed out after ${opts.timeoutMs} ms`);
        }, opts.timeoutMs)
      : undefined;
    child.stdout?.setEncoding('utf8').on('data', (d: string) => {
      stdout = keepTail(stdout + d);
    });
    child.stderr?.setEncoding('utf8').on('data', (d: string) => {
      stderr = keepTail(stderr + d);
    });
    child.on('error', (err) => done(null, err.message));
    child.on('close', (code) => done(code));
    if (opts.input !== undefined) child.stdin?.end(opts.input);
  });
