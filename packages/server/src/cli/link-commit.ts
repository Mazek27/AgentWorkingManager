/** `awm task link-commit`: links a git commit to the task(s) named by its message markers or branch (post-commit hook). */
import { execFile } from 'node:child_process';
import { type CliContext, CliError, type CommonOptions, createApi } from './client.js';
import { parseCommitRefs } from './git-hook.js';

export const LINK_COMMIT_TIMEOUT_MS = 2000;

export interface CommitInfo {
  sha: string;
  subject: string;
  author: string;
  committedAt: string;
  message: string;
  branch: string;
}

export type ReadCommit = (cwd: string, rev: string) => Promise<CommitInfo | null>;

function git(cwd: string, args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile('git', ['-C', cwd, ...args], { timeout: 3000, windowsHide: true, maxBuffer: 1 << 20 }, (err, stdout) =>
      err ? reject(err) : resolve(String(stdout)),
    );
  });
}

/** Reads `rev` and the current branch with git; null when git fails. */
export async function readCommit(cwd: string, rev: string): Promise<CommitInfo | null> {
  try {
    const out = await git(cwd, ['log', '-1', '--format=%H%x00%s%x00%an%x00%cI%x00%B', rev]);
    const [sha = '', subject = '', author = '', committedAt = '', ...rest] = out.split('\0');
    const branch = (await git(cwd, ['rev-parse', '--abbrev-ref', 'HEAD']).catch(() => '')).trim();
    return { sha: sha.trim(), subject, author, committedAt: committedAt.trim(), message: rest.join('\0'), branch };
  } catch {
    return null;
  }
}

export interface LinkCommitOptions extends CommonOptions {
  rev?: string;
  readCommit?: ReadCommit;
}

/**
 * Posts the commit to every referenced task. Never throws and always returns exit code 0: a hook must not fail a
 * commit. Base URL: `--url` > `AWM_URL` > `AWM_MCP_URL` (`/mcp` stripped) > default.
 */
export async function taskLinkCommit(ctx: CliContext, opts: LinkCommitOptions): Promise<number> {
  try {
    const info = await (opts.readCommit ?? readCommit)(ctx.cwd, opts.rev || 'HEAD');
    if (!info || !info.sha) return 0;
    const refs = parseCommitRefs(info.message, info.branch);
    if (refs.length === 0) return 0;
    const api = createApi(
      ctx,
      { ...opts, url: opts.url || ctx.env.AWM_URL || ctx.env.AWM_MCP_URL },
      LINK_COMMIT_TIMEOUT_MS,
    );
    const meta: { sha: string; subject?: string; author?: string; committedAt?: string } = { sha: info.sha };
    if (info.subject) meta.subject = info.subject.slice(0, 300);
    if (info.author) meta.author = info.author.slice(0, 200);
    if (info.committedAt) meta.committedAt = info.committedAt;
    for (const ref of refs) {
      try {
        await api.call({
          method: 'POST',
          path: `/api/tasks/${encodeURIComponent(ref)}/links`,
          body: { commits: [info.sha], commitMeta: [meta] },
        });
        ctx.stdout(`awm: linked ${info.sha.slice(0, 7)} to ${ref}\n`);
      } catch (err) {
        const why =
          err instanceof CliError && err.status === 404
            ? 'task not found'
            : err instanceof Error
              ? err.message
              : String(err);
        ctx.stderr(`awm: could not link ${info.sha.slice(0, 7)} to ${ref}: ${why}\n`);
      }
    }
  } catch (err) {
    ctx.stderr(`awm: link-commit failed: ${err instanceof Error ? err.message : String(err)}\n`);
  }
  return 0;
}
