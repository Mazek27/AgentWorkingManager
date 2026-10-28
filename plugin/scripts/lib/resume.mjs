// Pure logic of the /awm:awm-resume skill: which files to open, the next step, the newest task of the AWM session state
// and the Markdown digest. The only I/O is the read of the session-state folder in latestSessionTask. No side effects
// on import.
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { git } from '../../hooks/scripts/gates.mjs';

/** Caps of the digest: files opened / listed, commits shown, lines per commit, and the text lengths. */
export const LIMITS = {
  files: 15,
  filesListed: 50,
  commits: 10,
  commitLines: 40,
  taskNotes: 2000,
  noteEntries: 10,
  noteEntry: 600,
  subtaskNote: 400,
};

/** Files bigger than this are not opened. */
const MAX_FILE_BYTES = 256 * 1024;
const BINARY_EXT = new Set([
  'png',
  'jpg',
  'jpeg',
  'gif',
  'ico',
  'webp',
  'pdf',
  'zip',
  'gz',
  'tgz',
  'woff',
  'woff2',
  'ttf',
  'exe',
  'dll',
  'db',
  'sqlite',
]);
const LOCK_NAMES = new Set(['pnpm-lock.yaml', 'package-lock.json']);

/** `text` cut to `max` chars, ending in an ellipsis when it was cut. */
const clip = (text, max) => (text.length <= max ? text : `${text.slice(0, max - 1)}…`);
/** One line: whitespace runs collapsed. */
const oneLine = (text) => String(text).replace(/\s+/g, ' ').trim();

const liveSubtasks = (task) => (Array.isArray(task?.subtasks) ? task.subtasks : []).filter((s) => s && !s.deletedAt);

/** `\` -> `/`, leading `./` (repeated) removed. */
function normalizeFile(p) {
  let s = String(p).trim().replace(/\\/g, '/');
  while (s.startsWith('./')) s = s.slice(2);
  return s;
}

/**
 * Absolute (POSIX, drive letter, UNC), leaving the repository (a `..` segment), or carrying a `:` anywhere (an NTFS
 * alternate data stream such as `file.txt:stream`, or a device-style name; no real repository path has one).
 */
const outsideRepo = (p) => p.startsWith('/') || /^[A-Za-z]:/.test(p) || p.includes(':') || p.split('/').includes('..');

function skippedByName(p) {
  const base = p.slice(p.lastIndexOf('/') + 1).toLowerCase();
  if (LOCK_NAMES.has(base) || base.endsWith('.lock')) return true;
  const dot = base.lastIndexOf('.');
  return dot > 0 && BINARY_EXT.has(base.slice(dot + 1));
}

/**
 * The files to read to pick the task up again: `{ open, rest }`. Candidates in order: files of the in_progress
 * subtasks, the handoff's files, the task's files, the files of the other subtasks (board order). Normalized and
 * de-duplicated; absolute paths, binary and lock files, files that `exists(path)` does not report (it returns
 * `{ size }` or false) and files over 256 KiB are dropped. `open` = the first `limit`, `rest` = the others (at most 50).
 */
export function pickFilesToOpen(task, { exists, limit = LIMITS.files } = {}) {
  const subtasks = liveSubtasks(task);
  const filesOf = (s) => (Array.isArray(s?.files) ? s.files : []);
  const candidates = [
    ...subtasks.filter((s) => s.status === 'in_progress').flatMap(filesOf),
    ...(Array.isArray(task?.summary?.files) ? task.summary.files : []),
    ...(Array.isArray(task?.files) ? task.files : []),
    ...subtasks.filter((s) => s.status !== 'in_progress').flatMap(filesOf),
  ];
  const seen = new Set();
  const usable = [];
  for (const raw of candidates) {
    if (typeof raw !== 'string') continue;
    const p = normalizeFile(raw);
    // Case-insensitive (Windows and macOS paths): `Src/A.ts` and `src/a.ts` are one file; the first spelling wins.
    const key = p.toLowerCase();
    if (p === '' || seen.has(key)) continue;
    seen.add(key);
    if (outsideRepo(p) || skippedByName(p)) continue;
    const info = exists(p);
    if (!info) continue;
    if (typeof info.size === 'number' && info.size > MAX_FILE_BYTES) continue;
    usable.push(p);
  }
  return { open: usable.slice(0, limit), rest: usable.slice(limit, limit + LIMITS.filesListed) };
}

/** The subtask to work on next: the first in_progress, else the first todo, else null (deleted subtasks are skipped). */
export function nextStep(subtasks) {
  const live = (Array.isArray(subtasks) ? subtasks : []).filter((s) => s && !s.deletedAt);
  return live.find((s) => s.status === 'in_progress') ?? live.find((s) => s.status === 'todo') ?? null;
}

/**
 * The newest session in the state folder `dir` (`*.json` written by capture-state) that has a task and belongs to
 * `projectName` (case-insensitive): `{ taskId, taskTitle, updatedAt, agentName }`, else null. Unreadable or
 * malformed files and sessions without a valid `updatedAt` are ignored.
 */
export function latestSessionTask(dir, projectName) {
  let names;
  try {
    names = readdirSync(dir);
  } catch {
    return null;
  }
  const wanted = String(projectName ?? '').toLowerCase();
  let best = null;
  let bestMs = -Infinity;
  for (const name of names) {
    if (!name.endsWith('.json')) continue;
    let s;
    try {
      s = JSON.parse(readFileSync(join(dir, name), 'utf8'));
    } catch {
      continue;
    }
    if (!s || typeof s !== 'object' || Array.isArray(s)) continue;
    if (typeof s.taskId !== 'string' || s.taskId === '') continue;
    if (typeof s.projectName !== 'string' || s.projectName.toLowerCase() !== wanted) continue;
    const ms = typeof s.updatedAt === 'string' ? Date.parse(s.updatedAt) : NaN;
    if (!Number.isFinite(ms) || ms <= bestMs) continue;
    bestMs = ms;
    best = {
      taskId: s.taskId,
      taskTitle: typeof s.taskTitle === 'string' ? s.taskTitle : null,
      updatedAt: s.updatedAt,
      agentName: typeof s.agentName === 'string' ? s.agentName : null,
    };
  }
  return best;
}

const MARK = { done: 'x', in_progress: '~', blocked: '!', todo: ' ' };

function handoffSection(summary) {
  if (!summary) return [];
  const lines = [];
  if (summary.changed) lines.push(`- changed: ${summary.changed}`);
  if (summary.remaining) lines.push(`- remaining: ${summary.remaining}`);
  if (Array.isArray(summary.files) && summary.files.length > 0) lines.push(`- files: ${summary.files.join(', ')}`);
  if (lines.length === 0) return [];
  const by = [summary.agentName, summary.createdAt].filter(Boolean).join(', ');
  if (by) lines.push(`- written by: ${by}`);
  return ['## Handoff', ...lines];
}

function subtasksSection(task) {
  const subtasks = liveSubtasks(task);
  if (subtasks.length === 0) return [];
  const done = subtasks.filter((s) => s.status === 'done').length;
  const lines = [`## Subtasks (${done}/${subtasks.length})`];
  for (const s of subtasks) {
    const note =
      typeof s.notes === 'string' && s.notes.trim() !== '' ? ` — ${clip(oneLine(s.notes), LIMITS.subtaskNote)}` : '';
    lines.push(`- [${MARK[s.status] ?? ' '}] ${oneLine(s.title)} #${s.id}${note}`);
  }
  const next = nextStep(subtasks);
  if (next) lines.push(`Next step: '${oneLine(next.title)}' #${next.id}`);
  return lines;
}

function notesSection(task) {
  const lines = [];
  if (typeof task.notes === 'string' && task.notes.trim() !== '') lines.push(clip(task.notes.trim(), LIMITS.taskNotes));
  const entries = Array.isArray(task.noteEntries) ? task.noteEntries : [];
  if (entries.length > 0) {
    const shown = entries.slice(-LIMITS.noteEntries);
    if (lines.length > 0) lines.push('');
    const total = Number.isInteger(task.noteEntriesTotal) ? task.noteEntriesTotal : entries.length;
    lines.push(`Note entries (newest ${shown.length} of ${total}, oldest first):`);
    for (const e of shown) {
      const body = clip(String(e.body ?? '').trim(), LIMITS.noteEntry).replace(/\r?\n/g, '\n  ');
      const scope = e.subtaskId ? ` on subtask #${e.subtaskId}` : '';
      lines.push(`- ${e.agentName ?? 'human'}${scope} (${e.createdAt ?? '?'}): ${body}`);
    }
  }
  return lines.length > 0 ? ['## Notes', ...lines] : [];
}

function questionsSection(task) {
  const lines = [];
  for (const q of Array.isArray(task.questions) ? task.questions : []) {
    const text = clip(oneLine(q.question ?? ''), LIMITS.noteEntry);
    if (q.status === 'answered') lines.push(`- answered: ${text} → ${clip(oneLine(q.answer ?? ''), LIMITS.noteEntry)}`);
    else if (q.status === 'open') lines.push(`- open: ${text}`);
  }
  return lines.length > 0 ? ['## Questions', ...lines] : [];
}

function commitsSection(d) {
  const commits = Array.isArray(d.commits) ? d.commits : [];
  const total = Number.isInteger(d.commitsTotal) ? d.commitsTotal : commits.length;
  if (total === 0 && commits.length === 0) return [];
  const lines = [`## Commits (${total})`];
  if (commits.length < total) lines.push(`Showing the newest ${commits.length} of ${total}.`);
  for (const c of commits) {
    if (typeof c.text !== 'string') {
      lines.push(`- ${String(c.sha).slice(0, 12)} (not in this clone)`);
      continue;
    }
    const all = c.text.replace(/\s+$/, '').split(/\r?\n/);
    const shown = all.slice(0, LIMITS.commitLines);
    if (all.length > shown.length) shown.push('…');
    // a fence longer than any backtick run in the output, so the output cannot close it
    const longest = Math.max(0, ...(shown.join('\n').match(/`+/g) ?? []).map((r) => r.length));
    const fence = '`'.repeat(Math.max(3, longest + 1));
    lines.push(fence, ...shown, fence);
  }
  return lines;
}

/** The digest `d` (`{ task, files: { open, rest }, commits: [{ sha, text|null }], commitsTotal, picked }`) as Markdown. */
export function renderResume(d) {
  const task = d.task;
  const holder = task.assignedAgent
    ? `${task.assignedAgent.name} (${task.assignedAgent.staleAt || task.orphaned ? 'stale' : 'live'})`
    : 'unassigned';
  const out = [`# Resume #${task.id} '${oneLine(task.title)}' [${task.status}]`];
  if (d.picked)
    out.push(
      `Picked from session state (last updated ${d.picked.updatedAt}; agent ${d.picked.agentName ?? 'unknown'}): confirm with the user.`,
    );
  out.push(`Holder: ${holder}`);
  out.push(...handoffSection(task.summary));
  out.push(...subtasksSection(task));
  out.push(...notesSection(task));
  out.push(...questionsSection(task));
  const open = d.files?.open ?? [];
  const rest = d.files?.rest ?? [];
  if (open.length > 0) out.push(`## Files to open (${open.length})`, ...open.map((f) => `- ${f}`));
  if (rest.length > 0) out.push(`## Other linked files (${rest.length})`, ...rest.map((f) => `- ${f}`));
  out.push(...commitsSection(d));
  return out.join('\n');
}

// ---- Recovery: orphaned tasks and worktrees with uncommitted work (after a usage limit / login interruption) ----

/** A worktree counts as "dirty" from this many changed files (`git status --porcelain` lines), on any branch. */
export const DIRTY_THRESHOLD = 20;
/** At most this many worktrees are inspected / listed (each costs one git call). */
export const MAX_WORKTREES = 8;

/** `git worktree list --porcelain` output -> `[{ path, branch|null }]` (bare and prunable entries are skipped). */
export function parseWorktrees(porcelain) {
  const out = [];
  for (const block of String(porcelain ?? '').split(/\r?\n\r?\n/)) {
    let path = null;
    let branch = null;
    let skip = false;
    for (const line of block.split(/\r?\n/)) {
      if (line.startsWith('worktree ')) path = line.slice(9);
      else if (line.startsWith('branch ')) branch = line.slice(7).replace(/^refs\/heads\//, '');
      else if (line === 'bare' || line.startsWith('prunable')) skip = true;
    }
    if (path && !skip) out.push({ path, branch });
  }
  return out;
}

/** The project's orphaned tasks (`orphaned: true`, in_progress): `[{ id, title, agentName }]`. */
export function orphanedTasks(tasks) {
  return (Array.isArray(tasks) ? tasks : [])
    .filter((t) => t && t.orphaned === true && t.status === 'in_progress')
    .map((t) => ({ id: t.id, title: oneLine(t.title ?? ''), agentName: t.assignedAgent?.name ?? null }));
}

/**
 * The worktrees to report, from `worktrees` (`[{ path, branch, dirty }]`, `dirty` = changed file count or null when
 * unknown). Rule: dirty >= DIRTY_THRESHOLD, or dirty > 0 while no in_progress task of `tasks` is named by the branch
 * (its id appears in the branch name, as in `feat/<taskId>`): such work belongs to nobody on the board.
 */
export function dirtyWorktrees(worktrees, tasks) {
  const active = (Array.isArray(tasks) ? tasks : []).filter((t) => t && t.status === 'in_progress' && t.id);
  return (Array.isArray(worktrees) ? worktrees : []).filter((w) => {
    if (!Number.isInteger(w.dirty) || w.dirty <= 0) return false;
    if (w.dirty >= DIRTY_THRESHOLD) return true;
    return !(w.branch && active.some((t) => w.branch.includes(t.id)));
  });
}

/** Worktrees of the repository at `cwd` with their changed-file counts (git failures: that entry / the list is skipped). */
export function inspectWorktrees(cwd, { max = MAX_WORKTREES, timeoutMs = 4000 } = {}) {
  let list;
  try {
    list = parseWorktrees(git(['worktree', 'list', '--porcelain'], { cwd, timeoutMs }));
  } catch {
    return [];
  }
  return list.slice(0, max).map((w) => {
    try {
      const out = git(['status', '--porcelain'], { cwd: w.path, timeoutMs });
      return { ...w, dirty: out.split(/\r?\n/).filter((l) => l !== '').length };
    } catch {
      return { ...w, dirty: null };
    }
  });
}

/** `{ orphaned, worktrees }` for the project's `tasks` and the repository at `cwd` (never throws). */
export function buildRecovery(tasks, cwd, inspect = inspectWorktrees) {
  let worktrees = [];
  try {
    worktrees = dirtyWorktrees(inspect(cwd), tasks);
  } catch {
    worktrees = [];
  }
  return { orphaned: orphanedTasks(tasks), worktrees };
}

/** `## Recovery` Markdown with one suggested action per line; '' when there is nothing to recover. */
export function renderRecovery(rec) {
  const orphaned = rec?.orphaned ?? [];
  const worktrees = rec?.worktrees ?? [];
  if (orphaned.length === 0 && worktrees.length === 0) return '';
  const out = ['## Recovery'];
  for (const t of orphaned) {
    const who = t.agentName ? ` (stale agent ${t.agentName})` : '';
    out.push(
      `- orphaned task #${t.id} '${t.title}'${who}: claim_task #${t.id} to re-claim (or release_task with a note)`,
    );
  }
  for (const w of worktrees) {
    out.push(
      `- worktree ${w.path} [${w.branch ?? 'detached'}]: ${w.dirty} uncommitted file(s): commit the work (WIP commit on its branch) before anything else, then link it`,
    );
  }
  return out.join('\n');
}
