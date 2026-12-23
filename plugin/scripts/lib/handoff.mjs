// Builds the data the awm-handoff skill turns into a task summary. Pure: no I/O, no side effects on import.

/** Copy of SUMMARY_MAX_FILES in @awm/shared (keep in sync): `summary.files` takes at most this many paths. */
const FILES_MAX = 50;
const COMMITS_MAX = 50;
const UNCOMMITTED_MAX = 50;
const HINT_COMMITS = 10;
const HINT_MAX_CHARS = 500;
const NOTE_MAX_CHARS = 160;
const FRICTION_MAX = 3;
const OPEN_STATUSES = new Set(['todo', 'in_progress', 'blocked']);

/** `text` cut to `max` chars, ending in an ellipsis when it was cut. */
/** The array when it has entries, else null (so `??` falls through an empty list). */
const nonEmpty = (list) => (Array.isArray(list) && list.length > 0 ? list : null);

const clip = (text, max) => (text.length <= max ? text : `${text.slice(0, max - 1)}…`);

/** First non-empty line of a subtask's notes, trimmed and clipped; '' when there are none. */
function firstLine(notes) {
  if (typeof notes !== 'string') return '';
  const line = notes
    .split(/\r?\n/)
    .map((l) => l.trim())
    .find((l) => l !== '');
  return line ? clip(line, NOTE_MAX_CHARS) : '';
}

/** Open (todo, in_progress, blocked) subtasks in board order (by position; the API order for ties). */
function openSubtasks(task) {
  const subtasks = Array.isArray(task.subtasks) ? task.subtasks : [];
  return subtasks
    .map((s, index) => ({ s, index }))
    .filter(({ s }) => OPEN_STATUSES.has(s.status) && !s.deletedAt)
    .sort((a, b) => (Number(a.s.position) || 0) - (Number(b.s.position) || 0) || a.index - b.index)
    .map(({ s }) => ({ id: s.id, title: s.title, status: s.status, note: firstLine(s.notes) }));
}

/**
 * Friction lines proposed from the agent's traced tool calls (`GET /api/agents/:id/tool-calls`): the calls that
 * failed since `since` (the claim; null = all buffered), grouped by tool and summary, most frequent first.
 */
export function frictionFromCalls(calls, since = null) {
  const from = since ? Date.parse(since) : 0;
  const counts = new Map();
  for (const c of Array.isArray(calls) ? calls : []) {
    if (c.status !== 'error' || !(Date.parse(c.at) >= from)) continue;
    const name = c.summary ? `${c.tool} (${c.summary})` : c.tool;
    counts.set(name, (counts.get(name) ?? 0) + 1);
  }
  return [...counts]
    .sort((a, b) => b[1] - a[1])
    .slice(0, FRICTION_MAX)
    .map(([name, n]) => `${name} failed ${n}x`);
}

/**
 * The handoff draft for a task. `diff` is the result of git.diffFiles, `commits` of git.commitsSince, `base` of
 * git.resolveBase, `claimedAt` of git.claimTime, `uncommitted` of git.uncommittedFiles (capped at 50, the rest is
 * counted in `uncommittedTruncated`), `projectDod` the project's `definitionOfDone` (used when the task has none),
 * `unpushed` of git.unpushedCommits (null = unknown, e.g. no remote; capped at 50). `dodRequired` = the Definition
 * of Done is non-empty: the skill must not set the task done without `dodConfirmed`.
 * `draft.changed` stays empty: the skill writes it; `changedHint` is raw material.
 */
export function buildHandoffDraft({
  task,
  base,
  claimedAt,
  diff,
  commits,
  uncommitted,
  projectDod,
  unpushed = null,
  toolCalls = [],
}) {
  const allCommits = Array.isArray(commits) ? commits : [];
  const paths = [...new Set([...diff.files.map((f) => f.path), ...(diff.untracked ?? [])])].sort();
  const files = paths.slice(0, FILES_MAX);
  const allUncommitted = Array.isArray(uncommitted) ? uncommitted : [];
  const open = openSubtasks(task);
  const openCriteria = (Array.isArray(task.criteria) ? task.criteria : []).filter((c) => !c.done).map((c) => c.text);
  const dod = nonEmpty(task.definitionOfDone) ?? nonEmpty(projectDod) ?? [];
  const remaining = open.map((s) => `- ${s.title} (${s.status})${s.note ? `: ${s.note}` : ''}`).join('\n');
  const changedHint = clip(
    allCommits
      .slice(0, HINT_COMMITS)
      .map((c) => c.subject)
      .join('; '),
    HINT_MAX_CHARS,
  );
  return {
    taskId: task.id,
    title: task.title,
    status: task.status,
    claimedAt,
    base: { ref: base.ref, sha: base.sha, source: base.source },
    commits: allCommits.slice(0, COMMITS_MAX),
    diff: { files: diff.files.length, insertions: diff.insertions, deletions: diff.deletions },
    files,
    filesTruncated: paths.length - files.length,
    uncommitted: allUncommitted.slice(0, UNCOMMITTED_MAX),
    uncommittedTruncated: Math.max(0, allUncommitted.length - UNCOMMITTED_MAX),
    openSubtasks: open,
    openCriteria,
    dod,
    dodRequired: dod.length > 0,
    unpushed: Array.isArray(unpushed) ? unpushed.slice(0, COMMITS_MAX) : null,
    draft: {
      changed: '',
      changedHint,
      files,
      remaining,
      // Nothing to derive them from: the skill fills them in.
      followUps: [],
      ownerActions: [],
      notVerified: [],
      friction: frictionFromCalls(toolCalls, claimedAt),
    },
  };
}
