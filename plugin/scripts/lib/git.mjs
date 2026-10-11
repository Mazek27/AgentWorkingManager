// Git helpers of the plugin's CLI scripts. Argument arrays only (never a shell string), `core.quotepath=off`, NUL-separated
// output wherever paths are listed, repo-relative paths with `/`. Importing this module has no side effects.
import { execFileSync } from 'node:child_process';
import { UsageError } from './cli.mjs';

/** A git invocation failed (message = the first line of git's stderr), or git is missing. */
export class GitError extends Error {
  name = 'GitError'; // lets cli.mjs's runCli recognise it without importing this module
}

/** The well-known hash of the empty tree: the "base" of a repository's whole history. */
export const EMPTY_TREE = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';

const SHA_RE = /^[0-9a-f]{4,64}$/i;

/** Runs `git -c core.quotepath=off <args>` in `cwd` and returns stdout. Any failure throws GitError. */
export function git(args, { cwd, timeoutMs = 10000 } = {}) {
  try {
    return execFileSync('git', ['-c', 'core.quotepath=off', ...args], {
      cwd,
      encoding: 'utf8',
      windowsHide: true,
      timeout: timeoutMs,
      maxBuffer: 16 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch (err) {
    const stderr = typeof err?.stderr === 'string' ? err.stderr : String(err?.stderr ?? '');
    const first = stderr.split(/\r?\n/).find((l) => l.trim() !== '');
    const fallback = err?.code === 'ETIMEDOUT' ? `git ${args[0] ?? ''} timed out` : err?.code === 'ENOENT' ? 'git not found' : (err?.message ?? 'git failed').split(/\r?\n/)[0];
    throw new GitError(first ? first.trim() : fallback);
  }
}

/** The repository's top level (trimmed, `/` separators), or null outside a repository (or when git is missing). */
export function repoRoot(cwd) {
  try {
    return git(['rev-parse', '--show-toplevel'], { cwd }).trim() || null;
  } catch {
    return null;
  }
}

/**
 * Run from the top level so every path git prints (also `ls-files --others`) is repo-relative. Callers that already
 * know the top level (`repoRoot`) pass it as `opts.top` and save the extra git process.
 */
const topOf = (cwd, opts) => opts?.top ?? repoRoot(cwd) ?? cwd;

/** NUL-separated git output as a list (empty entries dropped). */
const splitZ = (out) => out.split('\0').filter((p) => p !== '');

/** A caller-supplied `head` hint is trusted only when it is a real boolean; anything else is looked up again. */
function knownHead(cwd, head) {
  return typeof head === 'boolean' ? head : hasHead(cwd);
}

/** A caller-supplied base must be a commit sha (or the empty tree) before it reaches a git argument list. */
function checkedBase(baseSha) {
  if (typeof baseSha !== 'string' || !SHA_RE.test(baseSha)) throw new GitError('invalid base sha');
  return baseSha;
}

/** True when HEAD resolves to a commit (false in a repository without commits). */
export function hasHead(cwd) {
  try {
    git(['rev-parse', '--verify', '--quiet', 'HEAD^{commit}'], { cwd });
    return true;
  } catch {
    return false;
  }
}

/**
 * When the current assignee started on the task: `createdAt` of the newest `task.claimed` activity row of
 * `task.assignedAgentId`, else the newest `task.created` row of that agent, else `task.createdAt`.
 */
export function claimTime(task, activity) {
  const agent = task.assignedAgentId;
  const rows = Array.isArray(activity) ? activity : [];
  const newest = (type) =>
    rows
      .filter((r) => r && r.type === type && agent && r.agentId === agent && typeof r.createdAt === 'string')
      .map((r) => r.createdAt)
      .reduce((best, t) => (best === null || Date.parse(t) > Date.parse(best) ? t : best), null);
  return newest('task.claimed') ?? newest('task.created') ?? task.createdAt;
}

/** The task's own commits followed by its subtasks' commits, de-duplicated (the order is the link order). */
export function linkedCommitsOf(task) {
  const subtaskCommits = (task.subtasks ?? []).flatMap((s) => s.commits ?? []);
  return [...new Set([...(task.commits ?? []), ...subtaskCommits])];
}

/** True when `ancestor` is an ancestor of (or equal to) `descendant`; false otherwise and on any git failure. */
function isAncestor(cwd, ancestor, descendant) {
  try {
    git(['merge-base', '--is-ancestor', ancestor, descendant], { cwd });
    return true;
  } catch {
    return false;
  }
}

/**
 * A resumed task's earlier work: the parent of the oldest (by commit time) of `linkedCommits` that exists locally and is
 * in HEAD's history, when that parent is an older ancestor of `claimSha`; else null (no such commit, it is a root
 * commit, or the work starts at or after the claim base). One `rev-list --parents` for all linked commits, then at most
 * two ancestry checks for the usual single candidate.
 */
function linkedBaseBefore(cwd, claimSha, linkedCommits) {
  const valid = linkedCommits.filter((c) => typeof c === 'string' && SHA_RE.test(c));
  if (valid.length === 0) return null;
  let oldestFirst;
  try {
    // newest first, one `<sha> <parent>...` line per linked commit; unknown shas are skipped
    oldestFirst = git(['rev-list', '--no-walk', '--ignore-missing', '--parents', ...valid.map((c) => `${c}^{commit}`)], { cwd })
      .split(/\r?\n/)
      .map((l) => l.trim().split(/\s+/))
      .filter((parts) => parts[0] !== '')
      .reverse();
  } catch {
    return null;
  }
  for (const [commit, parent] of oldestFirst) {
    if (parent === claimSha) return null; // the work starts at the claim base: nothing earlier
    if (!isAncestor(cwd, commit, 'HEAD')) continue; // another branch, or a sha rebased away
    if (!parent) return null; // a root commit
    return isAncestor(cwd, parent, claimSha) ? parent : null;
  }
  return null;
}

/**
 * The commit that the work is measured from: `{ ref, sha, source }`. In order:
 * 1. `argBase` (`--base`): any ref that names a commit (UsageError otherwise), source `arg`.
 * 2. `since`: the last commit of HEAD's first-parent history at or before that time (the claim time), source `claim`.
 *    A resumed task was claimed again by a new session, so its earlier sessions' work lies before that claim: when the
 *    parent of the oldest linked commit (in HEAD's history) is an older ancestor of the claim base, that parent is the
 *    base instead, source `linked`. So the base covers all linked work of the task.
 * 3. The first of `linkedCommits` (the task's commits, in link order) that exists locally: its parent, source `linked`.
 * 4. The empty tree: `{ ref: 'root', sha: EMPTY_TREE, source: 'root' }`.
 * `head` (optional) is an already known `hasHead(cwd)` result.
 */
export function resolveBase({ cwd, argBase, since, linkedCommits = [], head }) {
  if (argBase) {
    let sha = '';
    if (!argBase.startsWith('-')) {
      try {
        sha = git(['rev-parse', '--verify', '--quiet', `${argBase}^{commit}`], { cwd }).trim();
      } catch {
        sha = '';
      }
    }
    if (!sha) throw new UsageError(`--base ${argBase} is not a commit in this repository`);
    return { ref: argBase, sha, source: 'arg' };
  }

  const sinceMs = since ? Date.parse(since) : NaN;
  if (Number.isFinite(sinceMs) && knownHead(cwd, head)) {
    const iso = new Date(sinceMs).toISOString().replace(/\.\d{3}Z$/, 'Z');
    try {
      const sha = git(['rev-list', '-1', '--first-parent', `--before=${iso}`, 'HEAD'], { cwd }).trim();
      if (sha) {
        const earlier = linkedBaseBefore(cwd, sha, linkedCommits);
        return earlier ? { ref: earlier, sha: earlier, source: 'linked' } : { ref: sha, sha, source: 'claim' };
      }
    } catch {
      // fall through to the linked commits
    }
  }

  for (const linked of linkedCommits) {
    if (typeof linked !== 'string' || !SHA_RE.test(linked)) continue;
    try {
      git(['cat-file', '-e', `${linked}^{commit}`], { cwd });
    } catch {
      continue; // not in this clone
    }
    try {
      const parent = git(['rev-parse', '--verify', '--quiet', `${linked}^`], { cwd }).trim();
      if (parent) return { ref: parent, sha: parent, source: 'linked' };
    } catch {
      // a root commit has no parent: the whole history is the work
    }
    break;
  }

  return { ref: 'root', sha: EMPTY_TREE, source: 'root' };
}

/** Parses `git diff --numstat -z --no-renames` output into `[{ path, insertions, deletions, binary }]` (`-\t-` = binary, 0/0). */
export function parseNumstatZ(out) {
  const files = [];
  for (const chunk of splitZ(out)) {
    const m = /^(\d+|-)\t(\d+|-)\t([\s\S]+)$/.exec(chunk);
    if (!m) continue;
    const binary = m[1] === '-' && m[2] === '-';
    files.push({ path: m[3], insertions: binary ? 0 : Number(m[1]), deletions: binary ? 0 : Number(m[2]), binary });
  }
  return files;
}

/** Untracked, not ignored files (repo-relative), from the top level. */
function untrackedFiles(top) {
  return splitZ(git(['ls-files', '--others', '--exclude-standard', '-z'], { cwd: top }));
}

/**
 * Changes of the working tree against `baseSha` (committed, staged and unstaged) plus untracked files:
 * `{ files: [{ path, insertions, deletions, binary }], untracked: [path], insertions, deletions }`.
 * Untracked files are not counted in insertions/deletions. `opts.top`: the already resolved top level.
 */
export function diffFiles(cwd, baseSha, opts) {
  const top = topOf(cwd, opts);
  const files = parseNumstatZ(git(['diff', '--no-color', '--no-ext-diff', '--numstat', '-z', '--no-renames', checkedBase(baseSha), '--'], { cwd: top }));
  const untracked = untrackedFiles(top);
  return {
    files,
    untracked,
    insertions: files.reduce((n, f) => n + f.insertions, 0),
    deletions: files.reduce((n, f) => n + f.deletions, 0),
  };
}

/**
 * Files with changes not yet committed (staged, unstaged, untracked), sorted, repo-relative.
 * Optional `opts` save git processes: `top` (resolved top level), `head` (known `hasHead(top)`), `untracked` (the
 * untracked list a `diffFiles` call already returned).
 */
export function uncommittedFiles(cwd, opts) {
  const top = topOf(cwd, opts);
  const against = knownHead(top, opts?.head) ? 'HEAD' : EMPTY_TREE;
  const changed = splitZ(git(['diff', '--no-color', '--no-ext-diff', '--name-only', '-z', against, '--'], { cwd: top }));
  return [...new Set([...changed, ...(opts?.untracked ?? untrackedFiles(top))])].sort();
}

/**
 * Commits in `baseSha..HEAD` (all of HEAD for EMPTY_TREE), newest first, at most `max`: `[{ sha, subject }]`.
 * Optional `opts`: `top` (resolved top level), `head` (known `hasHead(top)`).
 */
export function commitsSince(cwd, baseSha, max = 50, opts) {
  const top = topOf(cwd, opts);
  checkedBase(baseSha);
  if (!knownHead(top, opts?.head)) return [];
  const range = baseSha === EMPTY_TREE ? 'HEAD' : `${baseSha}..HEAD`;
  const out = git(['log', '--no-color', '--no-show-signature', `--max-count=${max}`, '--format=%H%x1f%s%x1e', range], { cwd: top });
  return out
    .split('\x1e')
    .map((rec) => rec.replace(/^\s+/, ''))
    .filter((rec) => rec !== '')
    .map((rec) => {
      const [sha, ...subject] = rec.split('\x1f');
      return { sha, subject: subject.join('\x1f').trim() };
    });
}
