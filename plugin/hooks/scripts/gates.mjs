// Project gates (`Project.gates`, CONTRACT "Gates"): glob matching, the gate base, diff stats, the static gates
// (size, protectedPaths, testChange), the command runner (build, test) and the freshness check of a recorded gate
// check. Dependency-free Node >= 20 ESM, no side effects on import. It lives in hooks/scripts because hooks never
// import plugin/scripts/lib; push-gate.mjs and plugin/scripts/awm-gate.mjs both use it (plugin/scripts/lib/git.mjs
// re-exports `git` / `GitError` from here).
//
// Error behaviour (safe for a fail-open hook):
// - Pure functions (globToRegExp, matchesAny, staticGateResults, commandGateFindings, gateFindingLines) never throw;
//   missing or malformed config fields count as "gate off".
// - Every git call has a timeout (`opts.timeoutMs`, default 5 s for the gate helpers, 10 s for `git()`).
// - `resolveGateBase` returns null when no base resolves (also outside a repository or when git is missing).
// - `diffStats`, `headSha`, `isDirty`, `aheadCount` (and `git` itself) throw GitError on any git failure (not a
//   repository, git missing, timeout, unknown ref). Callers in hooks catch it and skip the gates.
// - `runCommandGate` never rejects: a command that cannot start, fails or times out is a `fail` result. On timeout the
//   whole process group is killed (POSIX), so a compound command leaves no stray children behind.
import { execFileSync, spawn } from 'node:child_process';
import { formatSummary, parseTestOutput, stripAnsi } from './test-parsers.mjs';

// ---------------------------------------------------------------------------------------------------------------
// git

/** A git invocation failed (message = the first line of git's stderr), or git is missing. */
export class GitError extends Error {
  name = 'GitError'; // lets scripts/lib/cli.mjs's runCli recognise it without importing this module
}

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
    const fallback =
      err?.code === 'ETIMEDOUT'
        ? `git ${args[0] ?? ''} timed out`
        : err?.code === 'ENOENT'
          ? 'git not found'
          : (err?.message ?? 'git failed').split(/\r?\n/)[0];
    throw new GitError(first ? first.trim() : fallback);
  }
}

/** Default timeout of one git call made by the gate helpers (the push-gate hook has 10 s for everything). */
export const GATE_GIT_TIMEOUT_MS = 5000;

const gitOpts = (cwd, opts) => ({ cwd, timeoutMs: opts?.timeoutMs ?? GATE_GIT_TIMEOUT_MS });

/** A ref from settings or a caller must not be read as an option by git. */
function checkedRef(ref) {
  if (typeof ref !== 'string' || ref.trim() === '' || ref.trim().startsWith('-'))
    throw new GitError(`invalid ref: ${ref}`);
  return ref.trim();
}

/** A full commit id: 40 hex (SHA-1) or 64 hex (a SHA-256 repository). */
export const FULL_SHA_RE = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

/** The commit sha `ref` names, or null (unknown ref, not a repository, git missing, timeout). */
function commitOf(cwd, ref, opts) {
  try {
    const sha = git(['rev-parse', '--verify', '--quiet', `${checkedRef(ref)}^{commit}`], gitOpts(cwd, opts)).trim();
    return FULL_SHA_RE.test(sha) ? sha : null;
  } catch {
    return null;
  }
}

/**
 * The branch the gates measure the work against: `{ref, sha}` or null when none resolves.
 * - `baseBranch` set (non-empty string): that ref, else `origin/<baseBranch>` when it has no `/` (a fresh clone has
 *   only the remote branch).
 * - auto (null / empty): the remote default branch (`refs/remotes/origin/HEAD`, as `origin/<name>`), then
 *   `origin/main`, `origin/master`, `main`, `master`.
 */
export function resolveGateBase(cwd, baseBranch, opts) {
  const configured = typeof baseBranch === 'string' ? baseBranch.trim() : '';
  const candidates = [];
  if (configured) {
    candidates.push(configured);
    if (!configured.includes('/')) candidates.push(`origin/${configured}`);
  } else {
    try {
      const head = git(['symbolic-ref', '-q', 'refs/remotes/origin/HEAD'], gitOpts(cwd, opts)).trim();
      if (head.startsWith('refs/remotes/')) candidates.push(head.slice('refs/remotes/'.length));
    } catch {
      // no remote default branch recorded
    }
    candidates.push('origin/main', 'origin/master', 'main', 'master');
  }
  for (const ref of candidates) {
    const sha = commitOf(cwd, ref, opts);
    if (sha) return { ref, sha };
  }
  return null;
}

/**
 * `git diff --numstat -z --no-renames <baseRef>...HEAD` (the changes since the merge base) as
 * `[{path, added, deleted, binary}]`, paths repo-relative with `/`. A binary file counts 0 lines (and 1 file).
 * Throws GitError.
 */
export function diffStats(cwd, baseRef, opts) {
  const out = git(
    ['diff', '--no-color', '--no-ext-diff', '--numstat', '-z', '--no-renames', `${checkedRef(baseRef)}...HEAD`, '--'],
    gitOpts(cwd, opts),
  );
  const files = [];
  for (const chunk of out.split('\0')) {
    const m = /^(\d+|-)\t(\d+|-)\t([\s\S]+)$/.exec(chunk);
    if (!m) continue;
    const binary = m[1] === '-' && m[2] === '-';
    files.push({ path: m[3], added: binary ? 0 : Number(m[1]), deleted: binary ? 0 : Number(m[2]), binary });
  }
  return files;
}

/** The full sha of HEAD (40 hex; 64 in a SHA-256 repository). Throws GitError (also without commits). */
export function headSha(cwd, opts) {
  const sha = git(['rev-parse', '--verify', 'HEAD^{commit}'], gitOpts(cwd, opts)).trim();
  if (!FULL_SHA_RE.test(sha)) throw new GitError(`unexpected HEAD sha: ${sha}`);
  return sha;
}

/** True when tracked files have uncommitted (staged or unstaged) changes; untracked files do not count. Throws GitError. */
export function isDirty(cwd, opts) {
  return git(['status', '--porcelain', '--untracked-files=no'], gitOpts(cwd, opts)).trim() !== '';
}

/** Commits on HEAD that `baseRef` does not have (`rev-list --count <base>..HEAD`). Throws GitError. */
export function aheadCount(cwd, baseRef, opts) {
  const n = Number(git(['rev-list', '--count', `${checkedRef(baseRef)}..HEAD`], gitOpts(cwd, opts)).trim());
  if (!Number.isInteger(n) || n < 0) throw new GitError('unexpected rev-list --count output');
  return n;
}

// ---------------------------------------------------------------------------------------------------------------
// globs

const MAX_BRACE_EXPANSIONS = 64;
const REGEX_SPECIAL = /[\\^$.*+?()[\]{}|/]/;
const escapeChar = (c) => (REGEX_SPECIAL.test(c) ? `\\${c}` : c);

/** Index of the `}` closing the `{` at `open` (nesting and `\` escapes respected), or -1. */
function closingBrace(glob, open) {
  let depth = 0;
  for (let i = open; i < glob.length; i++) {
    const c = glob[i];
    if (c === '\\') i++;
    else if (c === '{') depth++;
    else if (c === '}' && --depth === 0) return i;
  }
  return -1;
}

/** Splits the inside of a brace group at its top-level commas. */
function braceParts(inner) {
  const parts = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < inner.length; i++) {
    const c = inner[i];
    if (c === '\\') i++;
    else if (c === '{') depth++;
    else if (c === '}') depth--;
    else if (c === ',' && depth === 0) {
      parts.push(inner.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(inner.slice(start));
  return parts;
}

/** `{a,b}` groups expanded (nested too, at most MAX_BRACE_EXPANSIONS results); a group without a comma stays literal. */
function expandBraces(glob) {
  for (let i = 0; i < glob.length; i++) {
    if (glob[i] === '\\') {
      i++;
      continue;
    }
    if (glob[i] !== '{') continue;
    const close = closingBrace(glob, i);
    if (close < 0) return [glob];
    const parts = braceParts(glob.slice(i + 1, close));
    if (parts.length < 2) continue; // `{a}`: literal braces
    const head = glob.slice(0, i);
    const out = [];
    for (const tail of expandBraces(glob.slice(close + 1))) {
      for (const part of parts) {
        for (const p of expandBraces(part)) {
          out.push(head + p + tail);
          if (out.length >= MAX_BRACE_EXPANSIONS) return out;
        }
      }
    }
    return out;
  }
  return [glob];
}

/** Regex source of one brace-free glob, anchored by the caller. */
function globSource(glob) {
  let src = '';
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === '\\') {
      if (i + 1 < glob.length) src += escapeChar(glob[++i]);
      continue;
    }
    if (c === '*') {
      if (glob[i + 1] === '*') {
        let j = i;
        while (glob[j] === '*') j++;
        const segStart = i === 0 || glob[i - 1] === '/';
        if (segStart && j === glob.length) {
          src += '.*'; // trailing `**`: everything below
          i = j - 1;
          continue;
        }
        if (segStart && glob[j] === '/') {
          src += '(?:[^/]+/)*'; // `**/`: zero or more directories
          i = j;
          continue;
        }
        src += '[^/]*'; // `a**b` is a plain `*`
        i = j - 1;
        continue;
      }
      src += '[^/]*';
      continue;
    }
    if (c === '?') {
      src += '[^/]';
      continue;
    }
    if (c === '[') {
      let j = i + 1;
      if (glob[j] === '!' || glob[j] === '^') j++;
      if (glob[j] === ']') j++;
      while (j < glob.length && glob[j] !== ']') j++;
      if (j < glob.length) {
        let body = glob.slice(i + 1, j);
        const negate = body.startsWith('!') || body.startsWith('^');
        if (negate) body = body.slice(1);
        body = body.replace(/\\/g, '\\\\').replace(/\]/g, '\\]').replace(/\[/g, '\\[');
        src += negate ? `(?!/)[^${body}]` : `[${body}]`;
        i = j;
        continue;
      }
      // an unclosed `[` is literal
    }
    src += escapeChar(c);
  }
  return src;
}

/** Repo-relative path with `/` separators and no leading `./` or `/`. */
const normalizePath = (p) =>
  String(p ?? '')
    .replace(/\\/g, '/')
    .replace(/^(?:\.\/)+/, '')
    .replace(/^\/+/, '');

/**
 * A RegExp for a gate glob, matched against repo-relative `/` paths: `**` (any depth, also none, as a whole segment),
 * `*` (within one segment), `?`, `{a,b}`, `[...]` / `[!...]`, `\` escapes. A pattern without `/` matches the
 * basename at any depth (`*.md`); a trailing `/` means everything below (`deploy/` = `deploy/**`); a leading `/` or
 * `./` is dropped. Matches never stop inside a segment (`deploy/**` does not match `deployment/x`).
 */
export function globToRegExp(glob) {
  const alternatives = expandBraces(String(glob ?? '').trim()).map((g) => {
    let p = g.replace(/^(?:\.\/)+/, '').replace(/^\/+/, ''); // `\` stays an escape in a glob
    if (p.endsWith('/')) p += '**';
    const src = globSource(p);
    return p.includes('/') ? src : `(?:[^/]+/)*${src}`;
  });
  return new RegExp(`^(?:${alternatives.join('|')})$`);
}

const regexCache = new Map();
const MAX_CACHE = 500;

function cachedRegExp(glob) {
  let re = regexCache.get(glob);
  if (!re) {
    re = globToRegExp(glob);
    if (regexCache.size >= MAX_CACHE) regexCache.clear();
    regexCache.set(glob, re);
  }
  return re;
}

/** True when the repo-relative `path` matches one of `globs` (non-strings and empty globs are skipped). */
export function matchesAny(path, globs) {
  if (!Array.isArray(globs) || globs.length === 0) return false;
  const p = normalizePath(path);
  return globs.some((g) => typeof g === 'string' && g.trim() !== '' && cachedRegExp(g).test(p));
}

// ---------------------------------------------------------------------------------------------------------------
// gates

const DETAIL_MAX = 500;
const MAX_LISTED = 5;
const sha7 = (sha) => String(sha ?? '').slice(0, 7);
const clip = (text, max = DETAIL_MAX) => (text.length > max ? `${text.slice(0, max - 1)}…` : text);
const limitOf = (v) => (typeof v === 'number' && Number.isFinite(v) && v >= 1 ? Math.floor(v) : null);
const globsOf = (v) => (Array.isArray(v) ? v.filter((g) => typeof g === 'string' && g.trim() !== '') : []);
const commandOf = (v) => (typeof v === 'string' && v.trim() !== '' ? v.trim() : null);
const result = (gate, status, detail) => ({ gate, status, detail: clip(detail) });
const statsOf = (stats) => (Array.isArray(stats) ? stats.filter((f) => f && typeof f.path === 'string') : []);
const listed = (paths) =>
  paths.slice(0, MAX_LISTED).join(', ') + (paths.length > MAX_LISTED ? ` (+${paths.length - MAX_LISTED})` : '');

/** `size`: lines (added + deleted) and files of the diff, without `ignorePaths`. Off when both limits are null. */
function sizeGate(gates, stats) {
  const maxLines = limitOf(gates.maxLines);
  const maxFiles = limitOf(gates.maxFiles);
  if (maxLines === null && maxFiles === null) return null;
  const ignore = globsOf(gates.ignorePaths);
  const counted = stats.filter((f) => !matchesAny(f.path, ignore));
  const lines = counted.reduce((n, f) => n + (Number(f.added) || 0) + (Number(f.deleted) || 0), 0);
  const files = counted.length;
  const linesOver = maxLines !== null && lines > maxLines;
  const filesOver = maxFiles !== null && files > maxFiles;
  if (linesOver && filesOver)
    return result('size', 'fail', `${lines} changed lines > ${maxLines} max; ${files} files > ${maxFiles} max`);
  if (linesOver) return result('size', 'fail', `${lines} changed lines > ${maxLines} max (${files} files)`);
  if (filesOver) return result('size', 'fail', `${files} files > ${maxFiles} max`);
  return result('size', 'pass', `${lines} lines, ${files} files`);
}

/** `protectedPaths`: fails when a changed file matches one of the globs. Off when the list is empty. */
function protectedPathsGate(gates, stats) {
  const globs = globsOf(gates.protectedPaths);
  if (globs.length === 0) return null;
  const hits = stats.map((f) => f.path).filter((p) => matchesAny(p, globs));
  return hits.length > 0
    ? result('protectedPaths', 'fail', `touches protected paths: ${listed(hits)}`)
    : result('protectedPaths', 'pass', 'no protected path touched');
}

/**
 * `testChange`: when a source file changed (not a test, not `*.md`, not in `ignorePaths`), a file matching
 * `testPathPatterns` must have changed too. Off unless `requireTestChange`.
 */
function testChangeGate(gates, stats) {
  if (gates.requireTestChange !== true) return null;
  const patterns = globsOf(gates.testPathPatterns);
  const ignore = globsOf(gates.ignorePaths);
  const tests = stats.filter((f) => matchesAny(f.path, patterns));
  const sources = stats.filter(
    (f) => !matchesAny(f.path, patterns) && !matchesAny(f.path, ['*.md']) && !matchesAny(f.path, ignore),
  );
  if (tests.length > 0)
    return result('testChange', 'pass', `${tests.length} test file${tests.length === 1 ? '' : 's'} changed`);
  if (sources.length === 0) return result('testChange', 'pass', 'no source file changed');
  return result(
    'testChange',
    'fail',
    `no test file changed (patterns: ${patterns.length > 0 ? listed(patterns) : 'none'})`,
  );
}

/**
 * The gates, in evaluation order. `static` gates are evaluated from the diff (`evaluate(gates, stats)` → GateResult or
 * null when off); `command` gates run a configured shell command (`command(gates)` → the command or null when off).
 * `record` gates (review) are evaluated from the task's recorded result (`reviewGateFindings`), not from the diff.
 */
export const GATES = Object.freeze([
  Object.freeze({ name: 'size', kind: 'static', evaluate: sizeGate }),
  Object.freeze({ name: 'protectedPaths', kind: 'static', evaluate: protectedPathsGate }),
  Object.freeze({ name: 'testChange', kind: 'static', evaluate: testChangeGate }),
  Object.freeze({ name: 'build', kind: 'command', command: (g) => commandOf(g?.buildCommand) }),
  Object.freeze({ name: 'test', kind: 'command', command: (g) => commandOf(g?.testCommand) }),
  Object.freeze({ name: 'review', kind: 'record' }),
]);

// ---------------------------------------------------------------------------------------------------------------
// Second-model review gate (`gates.review`, CONTRACT "Second-model review")

/** The reviewer models the plugin knows (REVIEW_MODELS in @awm/shared). */
export const REVIEW_MODELS = ['haiku', 'sonnet', 'opus', 'fable'];

/** Number of the task's open `review:` subtasks (title starts with `review: `, status not done). */
export function openReviewSubtasks(task) {
  const subtasks = Array.isArray(task?.subtasks) ? task.subtasks : [];
  return subtasks.filter(
    (s) => s && typeof s.title === 'string' && s.title.startsWith('review: ') && s.status !== 'done' && !s.deletedAt,
  ).length;
}

/**
 * Freshness of a recorded review: 'none' | 'failed' | 'dirty' | 'stale' | 'open-findings' | 'ok' (checked in this
 * order). Plugin-local copy of `reviewState` in @awm/shared (hooks are dependency-free); one test table pins both.
 * `dirty` = the current worktree has uncommitted tracked changes; `sha` = HEAD or null to skip the current-tree checks.
 */
export function reviewState(record, openReviewCount, sha, dirty) {
  if (!record || typeof record !== 'object') return 'none';
  if (record.verdict === 'fail') return 'failed';
  if (record.dirty === true || (dirty === true && sha !== null && sha !== undefined)) return 'dirty';
  if (sha !== null && sha !== undefined && sha !== record.sha) return 'stale';
  if (openReviewCount > 0) return 'open-findings';
  return 'ok';
}

const short7 = (sha) => String(sha ?? '').slice(0, 7);

/**
 * `reviewState` plus the gate's forced model, as `{state, model?, problem?}`: a passing review that ran on another model
 * is 'wrong-model'; `problem` names a forced model this plugin does not know, which no review it starts can satisfy.
 */
export function reviewGateState(review, record, openReviewCount, sha, dirty) {
  let state = reviewState(record, openReviewCount, sha, dirty);
  const model = review?.model;
  if (model == null) return { state };
  if (state === 'ok' && record.model !== model) state = 'wrong-model';
  if (state === 'ok' || REVIEW_MODELS.includes(model)) return { state, model };
  const problem = `the project's review gate forces model ${model}, which this plugin does not know (${REVIEW_MODELS.join(', ')}): update the awm plugin, do not review on another model`;
  return { state, model, problem };
}

/**
 * The review gate's findings (strings starting `gate review:`) for `task` before `kind`: [] when the project's
 * `gates.review` is off or does not cover `kind`. `ahead` = commits ahead of the base: 0 (merge from main) skips the
 * sha / worktree checks, so only the verdict and the open `review:` subtasks count.
 */
export function reviewGateFindings(gates, task, { sha = null, dirty = false, kind, ahead } = {}) {
  const review = gates?.review;
  if (!review || review.enabled !== true || !Array.isArray(review.steps) || !review.steps.includes(kind)) return [];
  const record = task?.gateCheck?.review ?? null;
  const open = openReviewSubtasks(task);
  const head = ahead === 0 || typeof sha !== 'string' || sha === '' ? null : sha.toLowerCase();
  switch (reviewGateState(review, record, open, head, dirty === true).state) {
    case 'none':
      return [`gate review: no review recorded for HEAD ${short7(sha)} (run /awm:awm-review)`];
    case 'failed': {
      const n = Number(record?.counts?.confirmed) || 0;
      return [`gate review: failed at ${short7(record.sha)}: ${n} confirmed findings`];
    }
    case 'dirty':
      return ['gate review: the review ran on uncommitted changes (commit, then review)'];
    case 'stale':
      return [`gate review: reviewed ${short7(record.sha)} but HEAD is ${short7(sha)} (run /awm:awm-review again)`];
    case 'open-findings':
      return [`gate review: ${open} open review: subtasks`];
    case 'wrong-model':
      return [
        `gate review: the gate requires model ${review.model} but the review ran on ${record.model} (run /awm:awm-review again)`,
      ];
    default:
      return [];
  }
}

/**
 * The static gates' results (`[{gate, status: 'pass'|'fail', detail}]`) for the diff `stats` (from diffStats). Only
 * configured gates produce a result, so the defaults (no limits, no protected paths, requireTestChange false) give [].
 * Does not look at `enabled` / `steps`: the caller decides whether gates apply.
 */
export function staticGateResults(gates, stats) {
  if (!gates || typeof gates !== 'object') return [];
  const files = statsOf(stats);
  const out = [];
  for (const g of GATES) {
    if (g.kind !== 'static') continue;
    const r = g.evaluate(gates, files);
    if (r) out.push(r);
  }
  return out;
}

/** The commands the command gates run with now, `{build, test}` (trimmed; null = off): recorded as `GateCheck.commands`. */
export function gateCommands(gates) {
  const out = {};
  for (const g of GATES) if (g.kind === 'command') out[g.name] = g.command(gates);
  return out;
}

/**
 * True when `gateCheck` recorded the commands it ran with (`commands`) and command gate `name` ran with another one
 * than `command` (the current one). A check without `commands` (older plugin or server) is not judged.
 */
export function ranWithOtherCommand(gateCheck, name, command) {
  const recorded =
    gateCheck && gateCheck.commands && typeof gateCheck.commands === 'object' ? gateCheck.commands : null;
  if (!recorded) return false;
  return commandOf(recorded[name]) !== command;
}

/** The detail / finding text of a command gate whose command changed since the check. */
export const COMMAND_CHANGED = 'command changed since the check';

/** `gate <name>: <detail>` for each failed result. */
export function gateFindingLines(results) {
  return (Array.isArray(results) ? results : [])
    .filter((r) => r && r.status === 'fail')
    .map((r) => `gate ${r.gate}: ${r.detail}`);
}

/**
 * Whether the recorded `gateCheck` (Task.gateCheck) covers the command gates for HEAD `sha`: one finding per
 * configured command gate (`buildCommand` / `testCommand` set) that is not fresh and green:
 * - `gate <g>: not run for HEAD <sha7>` (no check, a check for another sha, or no result for that gate)
 * - `gate <g>: command changed since the check` (the check recorded another `buildCommand` / `testCommand`)
 * - `gate <g>: ran on uncommitted changes` (the check was made on a dirty tree)
 * - `gate <g>: failed at <sha7>: <detail>`
 * A `skip` result (e.g. `gateCommands: false` in .claude/awm.json) is no finding. [] when no command gate is configured.
 */
export function commandGateFindings(gates, gateCheck, sha) {
  if (!gates || typeof gates !== 'object') return [];
  const head = String(sha ?? '').toLowerCase();
  const checkSha = typeof gateCheck?.sha === 'string' ? gateCheck.sha.toLowerCase() : null;
  const fresh = Boolean(head) && checkSha === head;
  const results = fresh && Array.isArray(gateCheck.results) ? gateCheck.results : [];
  const out = [];
  for (const g of GATES) {
    if (g.kind !== 'command' || !g.command(gates)) continue;
    const r = results.find((x) => x && x.gate === g.name);
    if (!r) out.push(`gate ${g.name}: not run for HEAD ${sha7(head)}`);
    else if (ranWithOtherCommand(gateCheck, g.name, g.command(gates))) out.push(`gate ${g.name}: ${COMMAND_CHANGED}`);
    else if (gateCheck.dirty === true) out.push(`gate ${g.name}: ran on uncommitted changes`);
    else if (r.status === 'fail') out.push(`gate ${g.name}: failed at ${sha7(head)}: ${r.detail ?? ''}`);
  }
  return out;
}

// ---------------------------------------------------------------------------------------------------------------
// command gates

const OUTPUT_LINES = 60;
const OUTPUT_CHARS = 4000;
/** Output kept in memory while a command runs (only the tail is needed: the summary lines and the output tail). */
const BUFFER_CHARS = 256 * 1024;
const DEFAULT_TIMEOUT_SEC = 600;
/** After SIGTERM on timeout, how long until SIGKILL, and until the result is returned regardless. */
const KILL_GRACE_MS = 2000;

/** The last OUTPUT_LINES lines / OUTPUT_CHARS chars of `text`, without ANSI escapes and trailing blank lines. */
export function outputTail(text) {
  const lines = stripAnsi(text).replace(/\s+$/, '').split('\n').slice(-OUTPUT_LINES).join('\n');
  return lines.length > OUTPUT_CHARS ? lines.slice(-OUTPUT_CHARS) : lines;
}

/** Kills `child` and, on POSIX, its whole process group (it was spawned detached). */
function killTree(child, signal) {
  try {
    if (process.platform !== 'win32' && child.pid) process.kill(-child.pid, signal);
    else child.kill(signal);
  } catch {
    try {
      child.kill(signal);
    } catch {
      // already gone
    }
  }
}

/**
 * Runs a command gate: `command` in a shell in `cwd` (the repository root) with `CI=1`, at most `timeoutSec`
 * (default 600) seconds. Resolves (never rejects) to `{gate, status: 'pass'|'fail', detail, output}`:
 * - detail `exit 0 in 41 s` / `exit 2 in 12 s` / `timed out after 600 s` / `killed by SIGKILL in 3 s` /
 *   `could not start: <error>`; for the `test` gate the parsed test summary comes first
 *   (`tests: 40 passed, 0 failed — vitest; exit 0 in 12 s`) when the output has one.
 * - output: the last 60 lines / 4000 chars of stdout + stderr (interleaved, ANSI escapes removed).
 * On timeout the process group gets SIGTERM, then SIGKILL after 2 s.
 */
export function runCommandGate(gate, command, { cwd, timeoutSec } = {}) {
  const limitSec =
    typeof timeoutSec === 'number' && Number.isFinite(timeoutSec) && timeoutSec > 0 ? timeoutSec : DEFAULT_TIMEOUT_SEC;
  const started = Date.now();
  return new Promise((resolve) => {
    let buffer = '';
    let timedOut = false;
    let done = false;
    const timers = [];
    const append = (chunk) => {
      buffer += chunk;
      if (buffer.length > BUFFER_CHARS) buffer = buffer.slice(-BUFFER_CHARS);
    };
    const finish = (status, base) => {
      if (done) return;
      done = true;
      for (const t of timers) clearTimeout(t);
      const output = outputTail(buffer);
      let detail = base;
      if (gate === 'test') {
        const parsed = parseTestOutput(buffer);
        if (parsed) detail = `${formatSummary(parsed)}; ${base}`;
      }
      resolve({ gate, status, detail: clip(detail), output });
    };
    const elapsed = () => `${Math.round((Date.now() - started) / 1000)} s`;

    let child;
    try {
      child = spawn(String(command ?? ''), {
        shell: true,
        cwd,
        env: { ...process.env, CI: '1' },
        detached: process.platform !== 'win32',
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      });
    } catch (err) {
      finish('fail', `could not start: ${String(err?.message ?? err).split('\n')[0]}`);
      return;
    }
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', append);
    child.stderr.on('data', append);
    child.on('error', (err) => finish('fail', `could not start: ${String(err?.message ?? err).split('\n')[0]}`));
    child.on('close', (code, signal) => {
      if (timedOut) finish('fail', `timed out after ${limitSec} s`);
      else if (code === 0) finish('pass', `exit 0 in ${elapsed()}`);
      else if (code !== null) finish('fail', `exit ${code} in ${elapsed()}`);
      else finish('fail', `killed by ${signal ?? 'a signal'} in ${elapsed()}`);
    });
    timers.push(
      setTimeout(() => {
        timedOut = true;
        killTree(child, 'SIGTERM');
        timers.push(setTimeout(() => killTree(child, 'SIGKILL'), KILL_GRACE_MS));
        // a grandchild that escaped the group may keep the pipes open: answer anyway
        timers.push(
          setTimeout(() => {
            child.stdout.destroy();
            child.stderr.destroy();
            finish('fail', `timed out after ${limitSec} s`);
          }, 2 * KILL_GRACE_MS),
        );
      }, limitSec * 1000),
    );
  });
}
