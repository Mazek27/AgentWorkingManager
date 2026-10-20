import { type CliContext, CliError, type CommonOptions, createApi, STATUS_TIMEOUT_MS } from './client.js';
import { statusLine } from './format.js';
import { resolveProject } from './resolve.js';

export interface StatusOptions extends Pick<CommonOptions, 'url' | 'project' | 'token'> {
  json?: boolean;
  verbose?: boolean;
}

/**
 * `awm status`: one prompt-safe line for the project of cwd (`awm <name>: 2 doing, 5 todo, 1 blocked` / `idle`).
 * One request (`GET /api/projects`, 800 ms timeout). Any failure prints nothing and returns 0, unless
 * `--verbose`, which prints the reason to stderr and returns the error's exit code.
 */
export async function runStatus(ctx: CliContext, opts: StatusOptions): Promise<number> {
  try {
    const api = createApi(ctx, { ...opts, agent: '' }, STATUS_TIMEOUT_MS);
    const p = await resolveProject(ctx, api, opts.project);
    const c = p.taskCounts;
    // `in_review` only for projects with the review gate (or tasks still in review): unchanged output otherwise.
    const review = p.reviewRequired || c.in_review > 0 ? { in_review: c.in_review } : {};
    ctx.stdout(
      opts.json
        ? `${JSON.stringify({ project: p.name, todo: c.todo, in_progress: c.in_progress, ...review, blocked: c.blocked, done: c.done })}\n`
        : `${statusLine(p)}\n`,
    );
    return 0;
  } catch (err) {
    if (!opts.verbose) return 0;
    ctx.stderr(`${err instanceof Error ? err.message : String(err)}\n`);
    return err instanceof CliError ? err.exitCode : 1;
  }
}
