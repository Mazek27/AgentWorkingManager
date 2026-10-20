import { DIGEST_LIMITS, type ProjectDigest, STATUSES } from '@awm/shared';
// Circular with review-markdown (it uses mdEscape); both only call each other inside functions.
import { reviewFindingLine } from './review-markdown.js';

const STATUS_LABEL: Record<(typeof STATUSES)[number], string> = {
  todo: 'todo',
  in_progress: 'in progress',
  in_review: 'in review',
  blocked: 'blocked',
  done: 'done',
};

/** One line of text: whitespace collapsed (a title or note never breaks the list). */
const flat = (text: string) => text.replace(/\s+/g, ' ').trim();

/**
 * Backslash-escapes what would format or link user text in Markdown (`\ * _ ~ ` [ ] < >`): a title with `**` cannot
 * break the bold, `[x](url)` is no link, `<@123>` no mention. `slackMarkdown` undoes the escapes for Slack.
 */
export const mdEscape = (text: string) => text.replace(/[\\*_~`[\]<>]/g, '\\$&');

/** User text for one line of the report: whitespace collapsed, Markdown escaped. */
const oneLine = (text: string) => mdEscape(flat(text));

/** `2026-03-01 10:00` (UTC) from an ISO timestamp. */
const stamp = (iso: string) => `${iso.slice(0, 10)} ${iso.slice(11, 16)}`;

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;

function section<T>(
  lines: string[],
  title: string,
  s: { total: number; items: T[] },
  line: (item: T) => string,
  noun: string,
) {
  if (s.total === 0) return;
  lines.push('', `## ${title} (${s.total})`);
  for (const item of s.items) lines.push(`- ${line(item)}`);
  if (s.total > s.items.length) lines.push(`- … and ${s.total - s.items.length} more ${noun}`);
}

/** Markdown of a digest (pure; empty sections are left out). Cut at DIGEST_LIMITS.markdownMax with a note. */
export function renderDigestMarkdown(d: ProjectDigest): string {
  const lines: string[] = [`# ${oneLine(d.project.name)} digest`, `_${stamp(d.since)} to ${stamp(d.until)} UTC_`];
  // `in review` only while tasks are in review (a project without the review gate reads as before).
  const board = STATUSES.filter((st) => st !== 'in_review' || (d.statusCounts[st] ?? 0) > 0).map(
    (st) => `${STATUS_LABEL[st]} ${d.statusCounts[st] ?? 0}`,
  );
  lines.push('', `**Board now:** ${board.join(' · ')}`);
  if (d.costUsd != null)
    lines.push(
      '',
      `**Cost:** ~${d.costUsd < 1 ? `$${d.costUsd.toFixed(4)}` : `$${d.costUsd.toFixed(2)}`} (estimate from captured tokens)`,
    );

  if (d.activeSprint) {
    const a = d.activeSprint;
    const hours = (min: number) => `${Math.round((min / 60) * 10) / 10}h`;
    lines.push(
      '',
      `## Sprint ${oneLine(a.name)}`,
      `ends ${a.endDate} (${plural(a.daysLeft, 'day')} left): ${a.stats.done}/${a.stats.total} tasks, ${hours(a.stats.doneMinutes)} of ${hours(a.stats.estimatedMinutes)} estimated`,
    );
  }
  section(
    lines,
    'Closed',
    d.closed,
    (t) => {
      const by = [
        t.completedBy ? `by ${oneLine(t.completedBy)}` : null,
        t.commits > 0 ? plural(t.commits, 'commit') : null,
      ]
        .filter(Boolean)
        .join(', ');
      return `**${oneLine(t.title)}**${t.summary ? ` — ${oneLine(t.summary)}` : ''}${by ? ` (${by})` : ''}${t.remaining ? ` Left: ${oneLine(t.remaining)}` : ''}`;
    },
    'tasks',
  );
  section(lines, 'Opened', d.opened, (t) => `**${oneLine(t.title)}** (${STATUS_LABEL[t.status]})`, 'tasks');
  section(
    lines,
    'Blocked',
    d.blocked,
    (b) =>
      `**${oneLine(b.title)}**${b.subtaskId ? ` (step of ${oneLine(b.taskTitle)})` : ''}${b.reason ? ` — ${oneLine(b.reason)}` : ''}${b.agentName ? ` (${oneLine(b.agentName)})` : ''}`,
    'blocked items',
  );
  section(
    lines,
    'Open questions',
    d.questions,
    (q) =>
      `${oneLine(q.question)} — on **${oneLine(q.taskTitle)}**${q.askedBy ? `, asked by ${oneLine(q.askedBy)}` : ''}`,
    'questions',
  );
  section(
    lines,
    'In review',
    d.inReview,
    (t) =>
      `**${oneLine(t.title)}**${t.summary ? ` — ${oneLine(t.summary)}` : ''}${t.agentName ? ` (${oneLine(t.agentName)})` : ''}, waiting since ${stamp(t.waitingSince)}`,
    'tasks',
  );
  section(
    lines,
    'Orphaned',
    d.orphaned,
    (o) => `**${oneLine(o.title)}** — ${oneLine(o.agentName)} stopped responding ${stamp(o.staleSince)}`,
    'tasks',
  );
  section(
    lines,
    'Overdue',
    d.overdue,
    (o) =>
      `**${oneLine(o.title)}** — due ${o.dueDate} (${plural(o.daysOverdue, 'day')} overdue)${o.agentName ? ` (${oneLine(o.agentName)})` : ''}`,
    'tasks',
  );
  section(
    lines,
    'Agents',
    d.agents,
    (a) =>
      `**${oneLine(a.name)}** — ${plural(a.changes, 'change')}, ${plural(a.tasksClosed, 'task')} closed, ${plural(a.commits, 'commit')}`,
    'agents',
  );
  section(
    lines,
    'Sprints completed',
    d.completedSprints,
    (c) =>
      `**${oneLine(c.name)}** — ${c.stats.done}/${c.stats.total} tasks done${c.stats.carriedOver > 0 ? `, ${c.stats.carriedOver} carried over` : ''}`,
    'sprints',
  );
  if (d.review && d.review.total > 0) {
    // At most listMax findings in the digest; the full report is behind GET /api/projects/:id/review.
    const shown = d.review.findings.items.slice(0, DIGEST_LIMITS.listMax);
    section(lines, 'Board review', { total: d.review.total, items: shown }, reviewFindingLine, 'findings');
  }
  const sections = [
    d.completedSprints,
    d.closed,
    d.opened,
    d.blocked,
    d.questions,
    d.inReview,
    d.orphaned,
    d.overdue,
    d.agents,
    d.review ?? { total: 0 },
  ];
  if (!d.activeSprint && sections.every((s) => s.total === 0)) lines.push('', '_Nothing to report for this period._');

  const text = lines.join('\n');
  const max = DIGEST_LIMITS.markdownMax;
  if (text.length <= max) return text;
  const note = '\n\n_… cut, fetch the full digest from AWM._';
  return text.slice(0, max - note.length).trimEnd() + note;
}
