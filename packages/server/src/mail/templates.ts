import { DIGEST_LIMITS, type ProjectDigest } from '@awm/shared';
import { renderDigestMarkdown } from '../services/digest-markdown.js';
import { REVIEW_KIND_LABEL } from '../services/review-markdown.js';

export interface MailContext {
  /** Base URL of the board, no trailing slash. */
  publicUrl: string;
}

export interface NotificationMailItem {
  title: string;
  body: string;
  /** In-app path like `/tasks/abc`. */
  url: string;
  kind: string;
  reason: string;
  projectName: string | null;
  actorName: string | null;
  createdAt?: string;
}

export const MAIL_ITEM_CAP = 20;
const SUBJECT_MAX = 200;

const ESC: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
export const escapeHtml = (s: string) => s.replace(/[&<>"']/g, (c) => ESC[c]!);
const e = escapeHtml;

const base = (ctx: MailContext) => ctx.publicUrl.replace(/\/+$/, '');
/** A subject as every template writes it: one line (whitespace runs collapsed), trimmed, at most 200 characters. */
export const subjectLine = (s: string) => s.replace(/\s+/g, ' ').trim().slice(0, SUBJECT_MAX);
const absLink = (ctx: MailContext, path: string): string | null =>
  path.startsWith('/') && !path.startsWith('//') ? base(ctx) + path : null;
const settingsUrl = (ctx: MailContext) => `${base(ctx)}/settings/notifications`;

const FONT = 'font-family:-apple-system,Segoe UI,Helvetica,Arial,sans-serif';

function shell(ctx: MailContext, heading: string, inner: string): string {
  return (
    `<!doctype html><html><body style="margin:0;padding:0;background:#f4f4f5;${FONT};color:#18181b">` +
    `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f4f4f5"><tr><td align="center" style="padding:24px 12px">` +
    `<table role="presentation" width="600" cellpadding="0" cellspacing="0" style="max-width:600px;width:100%;background:#ffffff;border:1px solid #e4e4e7;border-radius:8px">` +
    `<tr><td style="padding:20px 24px;border-bottom:1px solid #e4e4e7;font-size:18px;font-weight:600">${e(heading)}</td></tr>` +
    `<tr><td style="padding:16px 24px;font-size:14px;line-height:1.5">${inner}</td></tr>` +
    `<tr><td style="padding:16px 24px;border-top:1px solid #e4e4e7;font-size:12px;color:#71717a">` +
    `<a href="${e(settingsUrl(ctx))}" style="color:#71717a">Manage notifications</a></td></tr>` +
    `</table></td></tr></table></body></html>`
  );
}

const footerText = (ctx: MailContext) => `\n--\nManage notifications: ${settingsUrl(ctx)}`;

export function renderNotificationMail(
  items: NotificationMailItem[],
  ctx: MailContext,
): { subject: string; text: string; html: string } {
  const shown = items.slice(0, MAIL_ITEM_CAP);
  const more = items.length - shown.length;
  const subject =
    items.length === 1 ? subjectLine(`AWM: ${items[0]!.title}`) : subjectLine(`AWM: ${items.length} updates`);

  const textParts = shown.map((it) => {
    const link = absLink(ctx, it.url);
    const meta = [it.projectName, it.actorName].filter(Boolean).join(' · ');
    return [it.title, it.body, meta, link].filter((x): x is string => !!x).join('\n');
  });
  if (more > 0) textParts.push(`+${more} more`);
  const text = textParts.join('\n\n') + '\n' + footerText(ctx);

  const rows = shown
    .map((it) => {
      const link = absLink(ctx, it.url);
      const title = link
        ? `<a href="${e(link)}" style="color:#2563eb;text-decoration:none;font-weight:600">${e(it.title)}</a>`
        : `<span style="font-weight:600">${e(it.title)}</span>`;
      const meta = [it.projectName, it.actorName].filter(Boolean).join(' · ');
      return (
        `<tr><td style="padding:10px 0;border-bottom:1px solid #f4f4f5">${title}` +
        (it.body ? `<div style="color:#3f3f46">${e(it.body)}</div>` : '') +
        (meta ? `<div style="font-size:12px;color:#71717a">${e(meta)}</div>` : '') +
        `</td></tr>`
      );
    })
    .join('');
  const moreRow = more > 0 ? `<tr><td style="padding:10px 0;color:#71717a">+${more} more</td></tr>` : '';
  const heading = items.length === 1 ? items[0]!.title : `${items.length} updates`;
  const html = shell(
    ctx,
    heading,
    `<table role="presentation" width="100%" cellpadding="0" cellspacing="0">${rows}${moreRow}</table>`,
  );
  return { subject, text, html };
}

const STATUS_LABEL: Record<string, string> = {
  todo: 'todo',
  in_progress: 'in progress',
  in_review: 'in review',
  blocked: 'blocked',
  done: 'done',
};
const stamp = (iso: string) => `${iso.slice(0, 10)} ${iso.slice(11, 16)}`;
const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;
const b = (s: string) => `<strong>${e(s)}</strong>`;

function htmlSection<T>(
  title: string,
  s: { total: number; items: T[] },
  line: (item: T) => string,
  noun: string,
): string {
  if (s.total === 0) return '';
  const lis = s.items.map((i) => `<li style="margin:0 0 6px">${line(i)}</li>`).join('');
  const more =
    s.total > s.items.length
      ? `<li style="margin:0 0 6px;color:#71717a">… and ${s.total - s.items.length} more ${noun}</li>`
      : '';
  return `<h3 style="margin:16px 0 6px;font-size:15px">${e(title)} (${s.total})</h3><ul style="margin:0;padding-left:20px">${lis}${more}</ul>`;
}

export function renderDigestMail(d: ProjectDigest, ctx: MailContext): { subject: string; text: string; html: string } {
  const subject = subjectLine(`AWM: ${d.project.name} digest`);
  const text = renderDigestMarkdown(d) + '\n' + footerText(ctx);
  const count = (st: string) => (d.statusCounts as Record<string, number | undefined>)[st] ?? 0;
  const board = Object.keys(STATUS_LABEL)
    .filter((st) => st !== 'in_review' || count(st) > 0)
    .map((st) => `${STATUS_LABEL[st]} ${count(st)}`)
    .join(' · ');
  let inner = `<div style="color:#71717a;font-size:12px">${e(stamp(d.since))} to ${e(stamp(d.until))} UTC</div>`;
  inner += `<p style="margin:12px 0">${b('Board now:')} ${e(board)}</p>`;
  if (d.activeSprint) {
    const a = d.activeSprint;
    const hours = (min: number) => `${Math.round((min / 60) * 10) / 10}h`;
    inner += `<h3 style="margin:16px 0 6px;font-size:15px">Sprint ${e(a.name)}</h3><div>ends ${e(a.endDate)} (${plural(a.daysLeft, 'day')} left): ${a.stats.done}/${a.stats.total} tasks, ${hours(a.stats.doneMinutes)} of ${hours(a.stats.estimatedMinutes)} estimated</div>`;
  }
  inner += htmlSection(
    'Closed',
    d.closed,
    (t) => {
      const by = [t.completedBy ? `by ${t.completedBy}` : null, t.commits > 0 ? plural(t.commits, 'commit') : null]
        .filter(Boolean)
        .join(', ');
      return `${b(t.title)}${t.summary ? ` — ${e(t.summary)}` : ''}${by ? ` (${e(by)})` : ''}${t.remaining ? ` Left: ${e(t.remaining)}` : ''}`;
    },
    'tasks',
  );
  inner += htmlSection('Opened', d.opened, (t) => `${b(t.title)} (${e(STATUS_LABEL[t.status] ?? t.status)})`, 'tasks');
  inner += htmlSection(
    'Blocked',
    d.blocked,
    (x) =>
      `${b(x.title)}${x.subtaskId ? ` (step of ${e(x.taskTitle)})` : ''}${x.reason ? ` — ${e(x.reason)}` : ''}${x.agentName ? ` (${e(x.agentName)})` : ''}`,
    'blocked items',
  );
  inner += htmlSection(
    'Open questions',
    d.questions,
    (q) => `${e(q.question)} — on ${b(q.taskTitle)}${q.askedBy ? `, asked by ${e(q.askedBy)}` : ''}`,
    'questions',
  );
  inner += htmlSection(
    'In review',
    d.inReview,
    (t) =>
      `${b(t.title)}${t.summary ? ` — ${e(t.summary)}` : ''}${t.agentName ? ` (${e(t.agentName)})` : ''}, waiting since ${e(stamp(t.waitingSince))}`,
    'tasks',
  );
  inner += htmlSection(
    'Orphaned',
    d.orphaned,
    (o) => `${b(o.title)} — ${e(o.agentName)} stopped responding ${e(stamp(o.staleSince))}`,
    'tasks',
  );
  inner += htmlSection(
    'Overdue',
    d.overdue,
    (o) =>
      `${b(o.title)} — due ${e(o.dueDate)} (${plural(o.daysOverdue, 'day')} overdue)${o.agentName ? ` (${e(o.agentName)})` : ''}`,
    'tasks',
  );
  inner += htmlSection(
    'Agents',
    d.agents,
    (a) =>
      `${b(a.name)} — ${plural(a.changes, 'change')}, ${plural(a.tasksClosed, 'task')} closed, ${plural(a.commits, 'commit')}`,
    'agents',
  );
  inner += htmlSection(
    'Sprints completed',
    d.completedSprints,
    (c) =>
      `${b(c.name)} — ${c.stats.done}/${c.stats.total} tasks done${c.stats.carriedOver > 0 ? `, ${c.stats.carriedOver} carried over` : ''}`,
    'sprints',
  );
  if (d.review && d.review.total > 0) {
    // Like the markdown digest: at most listMax findings, the full report is behind GET /api/projects/:id/review.
    const shown = d.review.findings.items.slice(0, DIGEST_LIMITS.listMax);
    inner += htmlSection(
      'Board review',
      { total: d.review.total, items: shown },
      (f) =>
        `${b(f.title)} (${e(REVIEW_KIND_LABEL[f.kind])}${f.ageDays !== undefined ? `, ${f.ageDays} d` : ''}): ${e(f.detail)}`,
      'findings',
    );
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
  ];
  if (!d.activeSprint && !(d.review && d.review.total > 0) && sections.every((s) => s.total === 0))
    inner += `<p style="color:#71717a"><em>Nothing to report for this period.</em></p>`;
  return { subject, text, html: shell(ctx, `${d.project.name} digest`, inner) };
}

export function renderTestMail(ctx: MailContext, toEmail: string): { subject: string; text: string; html: string } {
  const line = `This is a test mail from AWM (${base(ctx)}). Email notifications for ${toEmail} are working.`;
  return {
    subject: 'AWM: test mail',
    text: line + '\n' + footerText(ctx),
    html: shell(ctx, 'Test mail', `<p style="margin:0">${e(line)}</p>`),
  };
}

/** Payload of a `message` row: a mail its producer rendered (`services.mail.enqueueMessage`), sent as-is. */
export interface MessageMail {
  subject: string;
  text: string;
  html: string;
}

/** A `message` row's mail from its payload, unchanged; throws when the payload is not a {subject, text, html} object. */
export function renderMessageMail(payload: unknown): { subject: string; text: string; html: string } {
  const p = payload as Partial<MessageMail> | null;
  if (!p || typeof p.subject !== 'string' || typeof p.text !== 'string' || typeof p.html !== 'string') {
    throw new Error('message payload needs subject, text and html');
  }
  return { subject: p.subject, text: p.text, html: p.html };
}
