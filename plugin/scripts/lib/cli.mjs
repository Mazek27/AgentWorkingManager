// Shared plumbing of the plugin's CLI scripts (awm-handoff, awm-review, awm-resume, ...): argument parsing, the
// exit-code contract and two REST reads. Importing this module has no side effects.
// Exit 0 = done (result on stdout), 1 = bad usage or input (nothing sent), 2 = server, network or git error.
import { api, baseUrl } from '../../hooks/scripts/lib.mjs';

/** Bad usage or input: reported with the usage line, exit code 1. */
export class UsageError extends Error {}

/**
 * Parses `--name value` / `--name=value` for `values`, `--name` for `booleans`; other tokens (including `-`) go to
 * `_`. A token right after a value flag is its value unless it starts with `--` (`-` alone is a valid value).
 * Only the given flags are set; the last occurrence wins. Unknown flags and missing or empty values throw UsageError.
 */
export function parseArgs(argv, { values = [], booleans = [] } = {}) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    const m = /^--([A-Za-z][\w-]*)(?:=([\s\S]*))?$/.exec(token);
    if (!m) {
      if (token.startsWith('--')) throw new UsageError(`unknown argument ${token}`);
      out._.push(token);
      continue;
    }
    const name = m[1];
    if (booleans.includes(name)) {
      if (m[2] !== undefined) throw new UsageError(`--${name} takes no value`);
      out[name] = true;
    } else if (values.includes(name)) {
      let value = m[2];
      if (value === undefined && i + 1 < argv.length && !argv[i + 1].startsWith('--')) value = argv[++i];
      if (value === undefined || value === '') throw new UsageError(`--${name} needs a value`);
      out[name] = value;
    } else {
      throw new UsageError(`unknown argument ${token}`);
    }
  }
  return out;
}

/**
 * Runs `fn(argv)` and prints its result: a string as is (plus a newline), anything else as one JSON line.
 * UsageError -> `<name>: <msg>` + `usage` on stderr, exit code 1; a git error (`err.name === 'GitError'`, see git.mjs;
 * duck-typed to avoid an import cycle) -> `<name>: <msg>`, exit code 2; any other error -> `<name>: <msg> (AWM at <url>)`,
 * exit code 2. Sets `process.exitCode` (stdout is flushed before the process ends).
 */
export async function runCli(name, usage, fn) {
  try {
    const result = await fn(process.argv.slice(2));
    process.stdout.write(typeof result === 'string' ? `${result}\n` : `${JSON.stringify(result)}\n`);
  } catch (err) {
    const msg = err && err.message ? err.message : String(err);
    if (err instanceof UsageError) {
      process.stderr.write(`${name}: ${msg}\n${usage}\n`);
      process.exitCode = 1;
    } else {
      const where = err && err.name === 'GitError' ? '' : ` (AWM at ${baseUrl()})`;
      process.stderr.write(`${name}: ${msg}${where}\n`);
      process.exitCode = 2;
    }
  }
}

/** `GET /api/tasks/:id` without the embedded activity (the task detail: subtasks, commits, summary, ...). */
export const fetchTask = (id, timeoutMs = 10000) =>
  api(`/api/tasks/${encodeURIComponent(id)}?activityLimit=0`, { timeoutMs });

/** `GET /api/projects/:id` (the project, with its `definitionOfDone`: `[{ id, text }]`). */
export const fetchProject = (id, timeoutMs = 10000) => api(`/api/projects/${encodeURIComponent(id)}`, { timeoutMs });

/** `GET /api/tasks/:id/activity`: the task's and its subtasks' activity rows, newest first (limit 1..200). */
export const fetchTaskActivity = (id, limit = 200) =>
  api(`/api/tasks/${encodeURIComponent(id)}/activity?limit=${limit}`, { timeoutMs: 10000 });

/** `GET /api/agents/:id/tool-calls`: the agent's buffered tool-call trace (empty when the project has it off). */
export const fetchToolCalls = (id, timeoutMs = 10000) =>
  api(`/api/agents/${encodeURIComponent(id)}/tool-calls`, { timeoutMs });
