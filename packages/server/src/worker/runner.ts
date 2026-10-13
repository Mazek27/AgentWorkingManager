/**
 * The Claude runner (`runTask`): start the run, worktree, headless `claude -p`, phases, verify, finish.
 * Placeholder until the runner step lands; the slot loop injects `runTask` through its deps.
 */
import type { RunTask } from './types.js';

export const runTask: RunTask = async () => {
  throw new Error('awm worker: the Claude runner is not implemented yet');
};
