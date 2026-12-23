// PostToolUse / PostToolUseFailure on Bash / PowerShell: links what a shell command produced to an AWM task,
// attributed to the session's agent (inside a known subagent: the subagent's agent). Best effort: missing output or
// git / gh failures -> silently nothing (or less); an unreachable server -> the writes are queued in the outbox
// (sendOrQueue) and sent with their original time later.
// - A failed command (PostToolUseFailure, output = `error`) may still have committed or merged: `git commit && git
//   push` with a rejected push, `gh pr merge 12 -d` in a worktree (merged on GitHub, then exit 1 because it cannot
//   switch to main). Only the commit and merge steps run then, with the same rules; `gh pr create` does not.
// - `git commit`: the new commit (SHA + the files it changed, from `git show --name-only`) via POST
//   /api/tasks/:id/links. Task = `[awm:<taskId>]` marker in the commit message (or command), else the session's
//   current task. Inside a subagent with a subtask (subagent-lifecycle), linked to that subtask unless a marker names
//   another task.
// - `gh pr create`: the PR URL printed by gh, as `prs` on the task (task-level only, also inside a subagent).
//   Task (create and merge) = marker in the command, else the task named by a key or id in the PR's head branch or
//   title (`gh pr view`), else the current task. Another task than the current one is named in the hook message.
// - `gh pr merge` (not `--auto` / `--disable-auto`): `gh pr view` resolves the PR; only when it is MERGED its URL and
//   merge commit are linked and a note `Merged PR #<n> (<sha7>)` is added. gh failing -> the note only, and only when
//   the output names the merged PR (gh prints that line only to a terminal). A re-run on an already merged PR (gh
//   exits 1, `gh pr view` still says MERGED) adds no second note: the links response (TaskDetail) already has a
//   `Merged PR #<n>` note entry.
import { execFileSync } from 'node:child_process';
import { findTaskKeys } from '../../scripts/lib/taskKey.mjs';
import {
  ApiError,
  api,
  commitMarker,
  commitShaFrom,
  debug,
  emit,
  ghPrMergeTarget,
  isGhPrCreate,
  isGhPrMerge,
  isGitCommit,
  loadState,
  main,
  outputText,
  prNumberFrom,
  prUrlFrom,
  sendOrQueue,
  sessionActor,
} from './lib.mjs';
import { hookEnabled } from './settings.mjs';

// Per-call / per-entry caps of AddLinksInput (LINK_LIMITS in @awm/shared; keep in sync).
const MAX_FILES = 100;
const MAX_PATH = 500;
const MAX_SUBJECT = 300;
const MAX_AUTHOR = 200;
const GIT_TIMEOUT_MS = 3000;
// gh 3 s + links 3 s + note 3 s stay inside the hook's 15 s timeout (hooks.json).
const GH_TIMEOUT_MS = 3000;
const LOOKUP_TIMEOUT_MS = 2000;
/** Candidates checked against the board when there is a current task to override. */
const MAX_LOOKUPS = 3;
/** A token that may be a task id (nanoid, 12 chars): not a plain word; the board confirms it. */
const TASK_ID_RE = /^(?=.+[A-Z]|.*[0-9_])[A-Za-z0-9_-]{12}$/;
/** `owner/repo` or `host/owner/repo`, the only `--repo` values passed on to gh. */
const REPO_RE = /^[\w.-]+(\/[\w.-]+){1,2}$/;

/**
 * `commitMeta` entry (`{sha, subject?, author?, committedAt?}`, empty fields omitted, caps of CommitMeta) of a
 * gitCommit() result, or undefined when git failed or gave nothing beyond the SHA.
 */
function commitMetaOf(commit) {
  if (!commit) return undefined;
  const meta = { sha: commit.sha };
  if (commit.subject) meta.subject = commit.subject.slice(0, MAX_SUBJECT);
  if (commit.author) meta.author = commit.author.slice(0, MAX_AUTHOR);
  if (commit.committedAt) meta.committedAt = commit.committedAt;
  return Object.keys(meta).length > 1 ? meta : undefined;
}

/** Full SHA, subject, author, author date, message and changed files of a commit, or null when git fails (not a repo, other repo, timeout). */
function gitCommit(sha, cwd) {
  try {
    const out = execFileSync(
      'git',
      [
        '-c',
        'core.quotepath=off',
        'show',
        '--no-color',
        '--name-only',
        '--format=%H%x1f%s%x1f%an%x1f%aI%x1f%B%x1e',
        sha,
        '--',
      ],
      { cwd, encoding: 'utf8', timeout: GIT_TIMEOUT_MS, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] },
    );
    const [head, rest = ''] = out.split('\x1e');
    const [full, subject = '', author = '', committedAt = '', ...msg] = head.split('\x1f');
    const message = msg.join('\x1f');
    if (!/^[0-9a-f]{40}$/.test(full.trim())) return null;
    const files = rest
      .split(/\r?\n/)
      .map((f) => f.trim())
      .filter((f) => f && f.length <= MAX_PATH);
    return {
      sha: full.trim(),
      subject: subject.trim(),
      author: author.trim(),
      committedAt: committedAt.trim(),
      message,
      files: [...new Set(files)].slice(0, MAX_FILES),
    };
  } catch (err) {
    debug(`git show ${sha} failed: ${err && err.message ? err.message : String(err)}`);
    return null;
  }
}

/**
 * `gh pr view [<arg>] [--repo <repo>] --json <fields>` in the hook cwd, or null when gh fails
 * (missing, not authenticated, timeout, bad JSON). `AWM_GH_BIN` overrides the gh executable (a `.mjs` / `.js` path
 * runs with node; used by the tests).
 */
function ghPrView(arg, repo, cwd, fields) {
  const bin = process.env.AWM_GH_BIN || 'gh';
  const [file, pre] = /\.[cm]?js$/i.test(bin) ? [process.execPath, [bin]] : [bin, []];
  const repoArg = REPO_RE.test(repo) ? [`--repo=${repo}`] : [];
  const args = [...pre, 'pr', 'view', ...(arg ? [arg] : []), ...repoArg, '--json', fields];
  try {
    const out = execFileSync(file, args, {
      cwd,
      encoding: 'utf8',
      timeout: GH_TIMEOUT_MS,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    const pr = JSON.parse(out);
    return pr && typeof pr === 'object' ? pr : null;
  } catch (err) {
    debug(`gh pr view failed: ${err && err.message ? err.message : String(err)}`);
    return null;
  }
}

/** Current git branch of `cwd`, or '' (not a repo, git missing, timeout). */
function currentBranch(cwd) {
  try {
    return execFileSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], {
      cwd,
      encoding: 'utf8',
      timeout: GIT_TIMEOUT_MS,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  } catch (err) {
    debug(`git rev-parse failed: ${err && err.message ? err.message : String(err)}`);
    return '';
  }
}

/** Values of `--title` / `-t` / `--head` / `-H` in a `gh pr create` command (`--flag value`, `--flag=value`, quoted or not). */
function ghFlagEntries(command) {
  const re = /(?:^|\s)(--title|-t|--head|-H)(?:=|\s+)(?:"([^"]*)"|'([^']*)'|(\S+))/g;
  return [...command.matchAll(re)].map((m) => ({ flag: m[1], value: m[2] ?? m[3] ?? m[4] }));
}

/**
 * Fallback task for a commit when there is no marker and no session task: the first task key in the current branch.
 * null when `hooks.keyLinks` is off or nothing matches. The server resolves the key; an unknown key answers 404,
 * which the step swallows.
 */
function branchKey(cwd) {
  return hookEnabled(cwd, 'keyLinks') ? findTaskKeys(currentBranch(cwd))[0] || null : null;
}

/** Task keys and ids named by a PR's head branch, then by its title. */
function refCandidates(branch, title) {
  const out = [];
  for (const [text, matchedIn, separator] of [
    [branch, 'branch', /[/:]/],
    [title, 'title', /[^A-Za-z0-9_-]+/],
  ]) {
    for (const ref of findTaskKeys(text)) out.push({ ref, matchedIn, isKey: true });
    for (const part of String(text ?? '').split(separator)) {
      // A second branch of the same task is `<taskId>-2`.
      const ref = part.replace(/(?<=^[A-Za-z0-9_-]{12})-\d{1,2}$/, '');
      if (TASK_ID_RE.test(ref)) out.push({ ref, matchedIn, isKey: false });
    }
  }
  return out;
}

/** The board's task for an id or key, or null (unknown, server unreachable). */
const findTask = (ref) =>
  api(`/api/tasks/${encodeURIComponent(ref)}`, { timeoutMs: LOOKUP_TIMEOUT_MS }).catch((err) => {
    debug(`task lookup ${ref} failed: ${err && err.message ? err.message : String(err)}`);
    return null;
  });

/**
 * The task of a PR: the command's marker, else a task named by the branch or title, else the current task.
 * Returns `{ taskId, prSource?, why }`; `why` (a sentence for the hook message) is set when the branch or title
 * overrides the current task. A candidate overrides it only when the board knows it (`fix/utf-8` is no task).
 */
async function prTask(marker, actor, candidates) {
  const current = actor.taskId;
  const done = (taskId, prSource, why = '') => ({ taskId: taskId || '', prSource, why });
  if (marker.ref) return done(marker.ref, marker.prSource);
  const match = ({ ref, matchedIn, isKey }, task) => {
    const key = isKey ? ref : task && task.key;
    const where = matchedIn === 'branch' ? 'branch name' : 'title';
    return done(
      ref,
      key ? { source: 'plugin', matchedKey: key, matchedIn } : undefined,
      current ? ` ${ref} is in the PR's ${where}, so it is not linked to your current ${taskLabel(current)}.` : '',
    );
  };
  if (!current) {
    for (const c of candidates) {
      // A key is sent unverified: an unknown one answers 404, and an unreachable server queues it.
      if (c.isKey) return match(c);
      const task = await findTask(c.ref);
      if (task) return match(c, task);
    }
    return done('');
  }
  if (candidates.some((c) => c.ref === current)) return done(current);
  const checked = candidates.slice(0, MAX_LOOKUPS);
  const tasks = await Promise.all(checked.map((c) => findTask(c.ref)));
  if (tasks.some((t) => t && (t.id === current || t.key === current))) return done(current);
  const i = tasks.findIndex(Boolean);
  return i < 0 ? done(current) : match(checked[i], tasks[i]);
}

/** Task ref of a `[AWM-12]` / `[awm:<id>]` marker in `text`; `prSource` only for a key marker (not for an id). */
function markerRef(text) {
  const ref = commitMarker(text);
  if (!ref || String(text).includes(`[awm:${ref}]`)) return { ref };
  return { ref, prSource: { source: 'plugin', matchedKey: ref.toUpperCase(), matchedIn: 'marker' } };
}

/** "task #id" for an id, "task AWM-12" for a key. */
const taskLabel = (ref) => (/^[A-Za-z][A-Za-z0-9]{1,9}-[1-9][0-9]{0,8}$/.test(ref) ? `task ${ref}` : `task #${ref}`);

const failedCommand = (input) => input.hook_event_name === 'PostToolUseFailure';

/** The command's output: stdout (PostToolUse), or the `error` text (`Exit code N` + output) of a failed command. */
function mainOutput(input) {
  if (failedCommand(input)) return typeof input.error === 'string' ? input.error : '';
  return outputText(input.tool_response);
}

/** stdout, then stderr (gh prints its status lines, e.g. "Merged pull request #12", to stderr); `error` on failure. */
function allOutput(input) {
  if (failedCommand(input)) return mainOutput(input);
  const resp = input.tool_response;
  const stderr = resp && typeof resp === 'object' && typeof resp.stderr === 'string' ? resp.stderr : '';
  return [outputText(resp), stderr].filter(Boolean).join('\n');
}

/**
 * Context line for a queued write. `behind` (sendOrQueue's reason 'behind'): the server answers, the write only waits
 * behind earlier queued writes; otherwise the server is unreachable.
 */
const queuedText = (what, behind) =>
  behind
    ? `AWM: ${what} queued behind earlier writes.`
    : `AWM: server unreachable; ${what} queued and will be sent when the board is back.`;

/** Links the commit of a `git commit`; returns the context line or ''. */
async function linkCommit(input, command, actor) {
  const short = commitShaFrom(mainOutput(input));
  if (!short) return ''; // nothing committed (or -q / failed)

  const commit = gitCommit(short, input.cwd || process.cwd());
  const taskId =
    commitMarker(commit && commit.message) ||
    commitMarker(command) ||
    actor.taskId ||
    branchKey(input.cwd || process.cwd());
  if (!taskId) return '';
  // The subagent's subtask only when the commit goes to its task (a marker for another task drops it).
  const subtaskId = actor.subtaskId && taskId === actor.taskId ? actor.subtaskId : null;

  const sha = commit ? commit.sha : short;
  const files = commit ? commit.files : [];
  const path = `/api/tasks/${encodeURIComponent(taskId)}/links`;
  const send = (links) =>
    sendOrQueue(path, {
      method: 'POST',
      body: subtaskId ? { subtaskId, ...links } : links,
      agentId: actor.agentId,
      sessionId: input.session_id,
    });
  let linkedFiles = files.length;
  let sent;
  const meta = commitMetaOf(commit);
  try {
    sent = await send({
      commits: [sha],
      ...(files.length > 0 ? { files } : {}),
      ...(meta ? { commitMeta: [meta] } : {}),
    });
  } catch (err) {
    // A file path or metadata the server rejects must not lose the commit link: retry with the SHA only.
    if (!(err instanceof ApiError && err.status === 400 && (files.length > 0 || meta))) throw err;
    sent = await send({ commits: [sha] });
    linkedFiles = 0;
  }
  if (sent.status === 'queued') return queuedText(`commit ${sha.slice(0, 7)} link`, sent.reason === 'behind');
  const filesText = linkedFiles > 0 ? ` and ${linkedFiles} file(s)` : '';
  return `AWM: linked commit ${sha.slice(0, 7)}${filesText} to ${subtaskId ? `subtask #${subtaskId} of ` : ''}${taskLabel(taskId)} (no add_links needed for it).`;
}

/** Links the PR printed by `gh pr create` to the task (task-level); returns the context line or ''. */
async function linkCreatedPr(input, command, actor) {
  const url = prUrlFrom(mainOutput(input)) || prUrlFrom(allOutput(input));
  if (!url) return '';
  const cwd = input.cwd || process.cwd();
  const marker = markerRef(command);
  let candidates = [];
  if (!marker.ref && hookEnabled(cwd, 'keyLinks')) {
    // gh knows the real head branch and title (`--fill`, `cd <worktree> && ...`); without it, the flags and the cwd.
    const view = ghPrView(url, '', cwd, 'headRefName,title');
    const flags = ghFlagEntries(command);
    const flag = (long, short) => flags.find((f) => f.flag === long || f.flag === short)?.value;
    candidates = refCandidates(
      view?.headRefName || flag('--head', '-H') || currentBranch(cwd),
      view?.title || flag('--title', '-t'),
    );
  }
  const { taskId, prSource, why } = await prTask(marker, actor, candidates);
  if (!taskId) return '';
  const n = prNumberFrom(url);
  const sent = await sendOrQueue(`/api/tasks/${encodeURIComponent(taskId)}/links`, {
    method: 'POST',
    body: prSource ? { prs: [url], prSource } : { prs: [url] },
    agentId: actor.agentId,
    sessionId: input.session_id,
  });
  if (sent.status === 'queued') return `${queuedText(`PR #${n} link`, sent.reason === 'behind')}${why}`;
  return `AWM: linked PR #${n} to ${taskLabel(taskId)}.${why}`;
}

/** True when the task (a TaskDetail) already has a note entry for this merge (`Merged PR #12`, `Merged PR #12 (abc1234)`). */
function hasMergeNote(detail, label) {
  const entries = detail && Array.isArray(detail.noteEntries) ? detail.noteEntries : [];
  return entries.some(
    (e) => e && typeof e.body === 'string' && (e.body === `Merged ${label}` || e.body.startsWith(`Merged ${label} (`)),
  );
}

/**
 * After a `gh pr merge` (not `--auto` / `--disable-auto`, which only (un)schedule one): `gh pr view` decides. Only a
 * `MERGED` PR is recorded: its URL and merge commit are linked and the merge is noted. gh prints its "Merged pull
 * request OWNER/REPO#12" line only to a terminal, so the tool output is at most a hint for the number. When gh
 * fails, a merge line in the output still gives the note (without SHA); otherwise nothing. Returns the context
 * line or ''.
 */
async function recordMergedPr(input, command, actor) {
  const target = ghPrMergeTarget(command);
  if (!target || target.auto) return '';
  const cwd = input.cwd || process.cwd();
  const marker = markerRef(command);
  const keyLinks = hookEnabled(cwd, 'keyLinks');
  if (!marker.ref && !actor.taskId && !keyLinks) return '';
  const output = allOutput(input);
  const outputNumber = /merged pull request/i.test(output) ? prNumberFrom(output) : '';
  // No argument: the number from the output, else the current branch's PR.
  const view = ghPrView(target.arg || outputNumber, target.repo, cwd, 'number,url,state,mergeCommit,headRefName,title');
  if (view ? view.state !== 'MERGED' : !outputNumber) return '';

  let candidates = [];
  if (!marker.ref && keyLinks) {
    // The current branch says something about this PR only without its head from gh, and not for a named PR.
    const local = !target.arg || !actor.taskId ? currentBranch(cwd) : '';
    candidates = refCandidates(view?.headRefName || local, view?.title);
  }
  const { taskId, prSource, why } = await prTask(marker, actor, candidates);
  if (!taskId) return '';

  const n = (view && Number.isInteger(view.number) && String(view.number)) || outputNumber;
  const url = (view && typeof view.url === 'string' && prUrlFrom(view.url)) || prUrlFrom(target.arg);
  const oid = view && view.mergeCommit && view.mergeCommit.oid;
  const sha = typeof oid === 'string' && /^[0-9a-f]{40}$/i.test(oid) ? oid.toLowerCase() : '';
  const label = n ? `PR #${n}` : 'PR';

  const base = `/api/tasks/${encodeURIComponent(taskId)}`;
  const opts = { method: 'POST', agentId: actor.agentId, sessionId: input.session_id };
  const meta = sha ? commitMetaOf(gitCommit(sha, input.cwd || process.cwd())) : undefined;
  const links = {
    ...(url ? { prs: [url] } : {}),
    ...(sha ? { commits: [sha] } : {}),
    ...(meta && meta.sha === sha ? { commitMeta: [meta] } : {}),
    ...(url && prSource ? { prSource } : {}),
  };
  // Reasons of the queued writes: all 'behind' -> "queued behind earlier writes", else "server unreachable".
  const queued = [];
  const track = (sent) => {
    if (sent.status === 'queued') queued.push(sent.reason);
  };
  let linked = null;
  if (url || sha) {
    try {
      const sent = await sendOrQueue(`${base}/links`, { ...opts, body: links });
      track(sent);
      if (sent.status === 'sent') linked = sent.result;
    } catch (err) {
      // A rejected link (409 cap, 400 on an older server) must not lose the merge note.
      if (!(err instanceof ApiError)) throw err;
      debug(`posttool-links: merge links rejected (${err.status}): ${err.message}`);
    }
  }
  // Already noted (gh pr merge re-run on a merged PR): the links are idempotent, the note is not.
  if (n && hasMergeNote(linked, label)) {
    return `AWM: ${label} was already recorded as merged on ${taskLabel(taskId)}.${why}`;
  }
  const note = `Merged ${label}${sha ? ` (${sha.slice(0, 7)})` : ''}`;
  track(await sendOrQueue(`${base}/notes`, { ...opts, body: { text: note } }));
  if (queued.length > 0) {
    const behind = queued.every((r) => r === 'behind');
    return `${queuedText(`the merge of ${label}`, behind)}${why}`;
  }
  return sha
    ? `AWM: linked merged ${label} and its merge commit ${sha.slice(0, 7)} to ${taskLabel(taskId)}.${why}`
    : `AWM: noted the merge of ${label} on ${taskLabel(taskId)}.${why}`;
}

await main(async (input) => {
  // Repo setting hooks.commitLinks: false turns off the whole hook (commit and PR links).
  if (!hookEnabled(input.cwd || process.cwd(), 'commitLinks')) return;
  const command = input.tool_input && input.tool_input.command;
  if (!input.session_id || typeof command !== 'string') return;
  // A failed command: only what may have happened before the failure (a commit, a merge on GitHub).
  const create = !failedCommand(input) && isGhPrCreate(command);
  const steps = [
    isGitCommit(command) && linkCommit,
    create && linkCreatedPr,
    isGhPrMerge(command) && recordMergedPr,
  ].filter(Boolean);
  if (steps.length === 0) return;
  const actor = sessionActor(input, loadState(input.session_id));
  const lines = [];
  for (const step of steps) {
    try {
      const line = await step(input, command, actor);
      if (line) lines.push(line);
    } catch (err) {
      // One failed step (404 task, 400) must not hide the others.
      debug(`posttool-links ${step.name} failed: ${err && err.message ? err.message : String(err)}`);
    }
  }
  if (lines.length === 0) return;
  const hookEventName = failedCommand(input) ? 'PostToolUseFailure' : 'PostToolUse';
  emit({ hookSpecificOutput: { hookEventName, additionalContext: lines.join('\n') } });
});
