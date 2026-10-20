import type { ChangelogEntry, ProjectChangelog } from '@awm/shared';

/** `$0.0123` under $1, `$12.34` from $1. */
const usd = (n: number) => (n < 1 ? `$${n.toFixed(4)}` : `$${n.toFixed(2)}`);

/** Commit SHAs are shown abbreviated to this many hex chars. */
export const SHORT_SHA_LENGTH = 7;

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;

/** Escapes characters that would break the `**title**` emphasis. */
const escapeTitle = (title: string) => title.replace(/([\\*])/g, '\\$1');

/** A bound for the header: the date when it is a whole UTC day boundary, else the ISO time without millis. */
function formatBound(iso: string, end: boolean): string {
  if (!end && iso.endsWith('T00:00:00.000Z')) return iso.slice(0, 10);
  if (end && iso.endsWith('T23:59:59.999Z')) return iso.slice(0, 10);
  return iso.replace(/\.000Z$/, 'Z');
}

function rangeText(c: ProjectChangelog): string {
  const since = c.since ? formatBound(c.since, false) : null;
  const until = c.until ? formatBound(c.until, true) : null;
  if (since && until) return `Completed ${since} to ${until}`;
  if (since) return `Completed since ${since}`;
  if (until) return `Completed through ${until}`;
  return 'Completed (all time)';
}

/** Summary lines indented by 2 spaces (inside the list item); runs of blank lines collapse to one. */
function indentSummary(summary: string): string[] {
  const out: string[] = [];
  for (const raw of summary.replace(/\r\n?/g, '\n').split('\n')) {
    const line = raw.trimEnd();
    if (line === '') {
      if (out.length > 0 && out[out.length - 1] !== '') out.push('');
      continue;
    }
    out.push(`  ${line}`);
  }
  while (out.length > 0 && out[out.length - 1] === '') out.pop();
  return out;
}

function entryLines(e: ChangelogEntry): string[] {
  const due = e.dueDate ? ` _(due ${e.dueDate})_` : '';
  const lines = [`- **${escapeTitle(e.title)}**${due}${e.completedBy ? ` (${e.completedBy})` : ''}`];
  if (e.summary) lines.push(...indentSummary(e.summary));
  if (e.commits.length > 0) {
    lines.push(`  Commits: ${e.commits.map((sha) => `\`${sha.slice(0, SHORT_SHA_LENGTH)}\``).join(', ')}`);
  }
  if (e.costUsd != null) lines.push(`  _Cost: ~${usd(e.costUsd)}_`);
  if (e.openSubtasks > 0) lines.push(`  _(${plural(e.openSubtasks, 'subtask')} not done)_`);
  for (const s of e.subtasks ?? []) lines.push(`  - [x] ${s.title}`);
  return lines;
}

/**
 * Markdown changelog (CONTRACT "Changelog export"): grouped by completion day (UTC), newest first. Pure and
 * deterministic (no `generatedAt`), `\n` line endings, ends with a newline.
 */
export function renderChangelogMarkdown(c: ProjectChangelog): string {
  const cost = c.costUsd != null ? ` · ~${usd(c.costUsd)}` : '';
  const out = [`# Changelog: ${c.project.name}`, '', `_${rangeText(c)} · ${plural(c.total, 'task')}${cost}_`, ''];
  if (c.entries.length === 0) {
    out.push('_No completed tasks in this range._', '');
    return out.join('\n');
  }
  let day: string | null = null;
  for (const e of c.entries) {
    const d = e.completedAt.slice(0, 10);
    if (d !== day) {
      if (day !== null) out.push('');
      out.push(`## ${d}`, '');
      day = d;
    }
    out.push(...entryLines(e));
  }
  out.push('');
  return out.join('\n');
}
