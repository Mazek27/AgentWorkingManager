import type { WebhookEnvelope, WebhookFormat } from '@awm/shared';

/** Request body + content type + format-specific headers of one delivery. */
export interface RenderedBody {
  contentType: string;
  body: string;
  headers: Record<string, string>;
}

export const DISCORD_CONTENT_MAX = 2000;
export const NTFY_DETAIL_MAX = 500;
const SLACK_DETAIL_MAX = 3000;
export const SLACK_DIGEST_MAX = 8000;
export const NTFY_DIGEST_MAX = 3500;

const clip = (text: string, max: number) => (text.length > max ? `${text.slice(0, max - 1)}…` : text);

/**
 * Cuts `raw` (to `max` after `escapeText`) before escaping, so the cut never lands inside an escaped entity such as
 * `&amp;`; the escaped result is at most `max` characters.
 */
export function clipEscaped(raw: string, escapeText: (text: string) => string, max: number): string {
  let keep = Math.min(raw.length, max);
  for (;;) {
    const out = escapeText(clip(raw, keep));
    if (out.length <= max || keep <= 1) return out;
    keep -= Math.max(1, out.length - max);
  }
}

const str = (data: Record<string, unknown>, key: string): string | null =>
  typeof data[key] === 'string' ? (data[key] as string) : null;

/** Names of the mentions of a `comment.mentioned` payload (`@a, @b`). */
function mentionNames(d: Record<string, unknown>): string {
  const names = Array.isArray(d.mentions)
    ? d.mentions.flatMap((m: unknown) =>
        m && typeof (m as { name?: unknown }).name === 'string' ? [`@${(m as { name: string }).name}`] : [],
      )
    : [];
  return names.length ? names.join(', ') : 'someone';
}

/** One-line summary, e.g. `awm: claude-code task "Fix login" in_progress → done`. */
export function summaryLine(env: WebhookEnvelope): string {
  if (env.event === 'ping') return `${env.project.name}: AWM test message`;
  if (env.event === 'notification') return `${str(env.data, 'title') ?? 'AWM'}: ${str(env.data, 'body') ?? ''}`;
  if (env.event === 'project.digest') {
    const day = (key: string) => (str(env.data, key) ?? '').slice(0, 10);
    return `${env.project.name}: project digest ${day('since')} → ${day('until')}`;
  }
  const d = env.data;
  if (env.event === 'task.due_soon' || env.event === 'task.overdue') return `${env.project.name}: ${dueText(env, d)}`;
  const actor = env.agent?.name ?? 'UI';
  const task = env.task ? `task "${env.task.title}"` : '';
  const target = env.subtask ? `subtask "${env.subtask.title}"${env.task ? ` of "${env.task.title}"` : ''}` : task;
  const on = target ? ` ${target}` : '';
  let what: string;
  switch (env.event) {
    case 'task.status_changed':
    case 'subtask.status_changed':
      what = `${target} ${str(d, 'from') ?? '?'} → ${str(d, 'to') ?? '?'}`;
      break;
    case 'task.created':
    case 'subtask.created':
      what = `created${on}`;
      break;
    case 'task.deleted':
    case 'subtask.deleted':
      what = `deleted${on}`;
      break;
    case 'task.updated':
    case 'subtask.updated':
      what = `updated${on}`;
      break;
    case 'note.added':
      what = `added a note to${on}`;
      break;
    case 'document.attached': {
      const v = typeof d.version === 'number' ? ` (v${d.version})` : '';
      what = `attached document "${str(d, 'name') ?? '?'}"${v} to${on}`;
      break;
    }
    case 'document.deleted':
      what = `deleted document "${str(d, 'name') ?? '?'}" from${on}`;
      break;
    case 'criterion.added':
      what = `added criterion "${str(d, 'text') ?? '?'}" to${on}`;
      break;
    case 'criterion.updated': {
      const changed = Array.isArray(d.changed) ? d.changed : [];
      const verb = changed.includes('done') ? (d.done === true ? 'ticked' : 'unticked') : 'edited';
      what = `${verb} criterion "${str(d, 'text') ?? '?'}" on${on}`;
      break;
    }
    case 'criterion.removed':
      what = `removed criterion "${str(d, 'text') ?? '?'}" from${on}`;
      break;
    case 'question.asked':
      what = `asked a question on${on}`;
      break;
    case 'question.answered':
      what = `answered a question on${on}`;
      break;
    case 'question.cancelled':
      what = `cancelled a question on${on}`;
      break;
    case 'task.claimed':
      what = `claimed${on}`;
      break;
    case 'task.released':
      what = `released${on}`;
      break;
    case 'task.handoff':
      what = `handed off${on}`;
      break;
    case 'comment.added':
      what = `commented on${on}`;
      break;
    case 'comment.edited':
      what = `edited a comment on${on}`;
      break;
    case 'comment.deleted':
      what = `deleted a comment on${on}`;
      break;
    case 'comment.mentioned':
      what = `mentioned ${mentionNames(d)} in${on}`;
      break;
    case 'task.returned':
      what = `sent${on} back from review`;
      break;
    case 'task.orphaned':
      what = `left${on} orphaned`;
      break;
    case 'task.auto_resumed': {
      const a = typeof d.attempt === 'number' ? d.attempt : null;
      const m = typeof d.maxAttempts === 'number' ? d.maxAttempts : null;
      what = `auto-resumed${on}${a !== null && m !== null ? ` (attempt ${a} of ${m})` : ''}`;
      break;
    }
    case 'task.auto_resume_gave_up': {
      const n = typeof d.attempts === 'number' ? d.attempts : null;
      what = `gave up auto-resuming${on}${n === null ? '' : ` after ${n} attempt${n === 1 ? '' : 's'}`}`;
      break;
    }
    case 'task.archived':
      what = `archived${on}`;
      break;
    case 'task.unarchived':
      what = `unarchived${on}`;
      break;
    case 'task.relations_changed':
      what = relationsText(d, target);
      break;
    case 'task.gate_checked':
      what = gateCheckedText(d, on);
      break;
    case 'task.review_recorded':
      what = reviewRecordedText(d, on);
      break;
    case 'message.posted':
      what = str(d, 'toName') ? `messaged ${str(d, 'toName')}` : 'posted a message';
      break;
    case 'decision.proposed':
    case 'decision.accepted':
    case 'decision.rejected':
    case 'decision.updated': {
      const verb = {
        'decision.proposed': 'proposed',
        'decision.accepted': 'accepted',
        'decision.rejected': 'rejected',
        'decision.updated': 'updated',
      }[env.event];
      what = `${verb} decision ADR-${typeof d.number === 'number' ? d.number : '?'} "${str(d, 'title') ?? '?'}"`;
      break;
    }
    case 'decision.voted': {
      const ref = `decision ADR-${typeof d.number === 'number' ? d.number : '?'} "${str(d, 'title') ?? '?'}"`;
      what = d.vote === 'for' || d.vote === 'against' ? `voted ${d.vote} ${ref}` : `withdrew the vote on ${ref}`;
      break;
    }
    case 'decision.superseded':
      what = `superseded decision ADR-${typeof d.number === 'number' ? d.number : '?'} "${str(d, 'title') ?? '?'}" by ADR-${typeof d.byNumber === 'number' ? d.byNumber : '?'}`;
      break;
    case 'agent.registered':
      what = 'registered';
      break;
    case 'agent.stale':
      what = 'went stale';
      break;
    case 'agent.resumed':
      what = 'resumed';
      break;
    case 'agent.removed':
      what = 'was removed from the agent list';
      break;
    case 'agent.restored':
      what = 'was restored to the agent list';
      break;
    case 'agent.role_changed': {
      const to = str(d, 'to');
      what = to ? `set the role of ${str(d, 'name') ?? '?'} to ${to}` : `cleared the role of ${str(d, 'name') ?? '?'}`;
      break;
    }
    case 'agent.description_changed':
      what = `described ${str(d, 'name') ?? '?'}: ${str(d, 'to') ?? 'no description'}`;
      break;
    case 'agent.paused': {
      const reason = str(d, 'reason');
      what = `paused ${str(d, 'name') ?? '?'}${reason ? `: ${reason}` : ''}`;
      break;
    }
    case 'agent.unpaused':
      what = `resumed ${str(d, 'name') ?? '?'}`;
      break;
    case 'agent.stop_requested': {
      const reason = str(d, 'reason');
      what = `asked ${str(d, 'name') ?? '?'} to stop${reason ? `: ${reason}` : ''}`;
      break;
    }
    case 'agent.stop_cancelled':
      what = `cancelled the stop request of ${str(d, 'name') ?? '?'}`;
      break;
    case 'agent.stop_acknowledged':
      what = 'stopped';
      break;
    case 'project.restored': {
      const n = typeof d.changes === 'number' ? d.changes : null;
      what = `restored the board to ${str(d, 'at') ?? '?'}${n === null ? '' : ` (${n} change${n === 1 ? '' : 's'})`}`;
      break;
    }
    default:
      what = `${env.event}${on}`;
  }
  return `${env.project.name}: ${actor} ${what}`;
}

/** `task.due_soon` / `task.overdue` (system rows, no actor): `task "X" is due soon (due 2026-10-15)`. */
function dueText(env: WebhookEnvelope, d: Record<string, unknown>): string {
  const task = env.task ? `task "${env.task.title}"` : 'a task';
  const due = str(d, 'dueDate');
  const when = due ? ` (due ${due})` : '';
  if (env.event === 'task.due_soon') {
    const left = typeof d.daysLeft === 'number' ? d.daysLeft : null;
    const text = left === 0 ? 'due today' : left === 1 ? 'due tomorrow' : 'due soon';
    return `${task} is ${text}${when}`;
  }
  const n = typeof d.daysOverdue === 'number' ? d.daysOverdue : null;
  return `${task} is overdue${n === null ? '' : ` by ${n} day${n === 1 ? '' : 's'}`}${when}`;
}

/**
 * `task.review_recorded`: `review passed on task "A" at abc1234 (security, opus)` / `review failed (2 confirmed) on
 * task "A" at abc1234 (security, opus)`.
 */
function reviewRecordedText(d: Record<string, unknown>, on: string): string {
  const confirmed = typeof d.confirmed === 'number' ? d.confirmed : null;
  const result =
    d.verdict === 'fail' ? `review failed${confirmed !== null ? ` (${confirmed} confirmed)` : ''}` : 'review passed';
  const sha = str(d, 'sha');
  const how = [str(d, 'focus'), str(d, 'model')].filter(Boolean).join(', ');
  return `${result} on${on}${sha ? ` at ${sha}` : ''}${how ? ` (${how})` : ''}`;
}

/**
 * `task.gate_checked`: `gates passed on task "A" at abc1234 (push)` / `gates failed (size, test) on task "A" at abc1234
 * (push)`.
 */
function gateCheckedText(d: Record<string, unknown>, on: string): string {
  const failed = Array.isArray(d.failed) ? d.failed.filter((g): g is string => typeof g === 'string') : [];
  const result = d.ok === false ? `gates failed${failed.length > 0 ? ` (${failed.join(', ')})` : ''}` : 'gates passed';
  const sha = str(d, 'sha');
  const step = str(d, 'step');
  return `${result} on${on}${sha ? ` at ${sha}` : ''}${step ? ` (${step})` : ''}`;
}

/**
 * `task.relations_changed`: one change reads `marked task "A" as duplicate of "B"` / `related task "A" to "B"` /
 * `removed the relation between task "A" and "B"`; several read `changed the relations of task "A" (+2, -1)`.
 */
function relationsText(d: Record<string, unknown>, target: string): string {
  const list = (key: string) =>
    Array.isArray(d[key])
      ? (d[key] as unknown[]).filter((c): c is Record<string, unknown> => !!c && typeof c === 'object')
      : [];
  const added = list('added');
  const removed = list('removed');
  const subject = target || 'a task';
  if (added.length + removed.length !== 1)
    return `changed the relations of ${subject} (+${added.length}, -${removed.length})`;
  const change = added[0] ?? removed[0]!;
  const other = `"${str(change, 'title') ?? '?'}"`;
  if (removed.length === 1) return `removed the relation between ${subject} and ${other}`;
  switch (change.relation) {
    case 'duplicates':
      return `marked ${subject} as duplicate of ${other}`;
    case 'duplicatedBy':
      return `marked ${other} as duplicate of ${subject}`;
    default:
      return `related ${subject} to ${other}`;
  }
}

/** `Tasks: "A", "B" and 3 more` of a `project.restored` envelope; null without affected tasks. */
function restoredDetail(d: Record<string, unknown>): string | null {
  const list = Array.isArray(d.affectedTasks) ? d.affectedTasks : [];
  const titles = list.flatMap((t) =>
    t && typeof t === 'object' && typeof (t as { title?: unknown }).title === 'string'
      ? [`"${(t as { title: string }).title}"`]
      : [],
  );
  if (titles.length === 0) return null;
  const total = typeof d.affectedTasksTotal === 'number' ? d.affectedTasksTotal : titles.length;
  const more = total - titles.length;
  return `Tasks: ${titles.join(', ')}${more > 0 ? ` and ${more} more` : ''}`;
}

/** Longer text worth showing under the summary (note, question, answer, message, handoff), else null. */
export function detailText(env: WebhookEnvelope): string | null {
  const d = env.data;
  switch (env.event) {
    case 'note.added':
    case 'message.posted':
      return str(d, 'text');
    case 'question.asked':
      return str(d, 'question');
    case 'question.answered':
      return str(d, 'answer');
    case 'task.handoff':
      return str(d, 'changed');
    case 'task.returned':
      return str(d, 'comment');
    case 'comment.added':
    case 'comment.edited':
    case 'comment.mentioned':
      return str(d, 'excerpt');
    case 'project.restored':
      return restoredDetail(d);
    default:
      return null;
  }
}

/** The Markdown report of a `project.digest` envelope ('' when absent). */
const digestMarkdown = (env: WebhookEnvelope) => str(env.data, 'markdown') ?? '';

/**
 * The digest's Markdown (`# ` headings, `**bold**`, `- ` bullets) as Slack mrkdwn (`*bold*`, `•`). Backslash escapes
 * (`\*`, `\_`, ...) protect user text from the conversions and are then dropped (Slack has no escapes).
 */
export function slackMarkdown(markdown: string): string {
  const kept: string[] = [];
  const hide = markdown.replace(/\\([\\*_~`[\]<>])/g, (_m, ch: string) => `${kept.push(ch) - 1}`);
  return hide
    .replace(/^#{1,6}\s+(.*)$/gm, '*$1*')
    .replace(/\*\*(.+?)\*\*/g, '*$1*')
    .replace(/^- /gm, '• ')
    .replace(/(\d+)/g, (_m, i: string) => kept[Number(i)]!);
}

/** Slack mrkdwn escaping (`&`, `<`, `>`). */
export const slackEscape = (text: string) => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/** Breaks `@everyone` / `@here` with a zero-width space (allowed_mentions already blocks the ping itself). */
export const neutraliseMentions = (text: string) => text.replace(/@(everyone|here)/gi, '@​$1');

/** Printable ASCII only (accents stripped, the rest `?`): HTTP header values must be ASCII for ntfy. */
export function asciiHeader(text: string, max = 200): string {
  const plain = text
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[^\x20-\x7e]/gu, '?');
  return clip(plain, max).replace(/…$/, '...');
}

function ntfyTags(env: WebhookEnvelope): string | null {
  if (env.event === 'ping' || env.event === 'notification') return 'bell';
  const to = str(env.data, 'to');
  if (env.event.endsWith('.status_changed')) {
    if (to === 'done') return 'white_check_mark';
    if (to === 'blocked') return 'warning';
    if (to === 'in_review') return 'eyes';
    return 'arrows_counterclockwise';
  }
  if (env.event === 'task.due_soon' || env.event === 'task.overdue') return 'alarm_clock';
  if (env.event === 'task.auto_resume_gave_up') return 'warning';
  if (env.event === 'task.auto_resumed') return 'repeat';
  if (env.event === 'task.returned') return 'leftwards_arrow_with_hook';
  if (env.event.startsWith('comment.')) return 'speech_balloon';
  if (env.event === 'task.gate_checked') return env.data.ok === false ? 'no_entry' : 'white_check_mark';
  if (env.event === 'task.review_recorded') return env.data.verdict === 'fail' ? 'no_entry' : 'white_check_mark';
  if (env.event === 'note.added' || env.event === 'task.handoff') return 'memo';
  if (env.event.startsWith('question.')) return 'question';
  return null;
}

/** Renders a stored envelope for the webhook's format (pure; runs at send time). */
export function renderBody(format: WebhookFormat, env: WebhookEnvelope): RenderedBody {
  if (env.event === 'project.digest') return renderDigest(format, env);
  const summary = summaryLine(env);
  const detail = detailText(env);
  switch (format) {
    case 'slack': {
      let text = slackEscape(summary);
      if (detail) text += `\n${slackEscape(clip(detail, SLACK_DETAIL_MAX)).replace(/^/gm, '> ')}`;
      if (env.url) text += `\n<${env.url}|${slackEscape(env.task?.title ?? 'Open in AWM')}>`;
      return { contentType: 'application/json', body: JSON.stringify({ text }), headers: {} };
    }
    case 'discord': {
      const link = env.url ? `\n<${env.url}>` : '';
      let content = summary;
      if (detail) content += `\n> ${detail.replace(/\n/g, '\n> ')}`;
      content = clip(neutraliseMentions(content), DISCORD_CONTENT_MAX - link.length) + link;
      return {
        contentType: 'application/json',
        body: JSON.stringify({ content, allowed_mentions: { parse: [] } }),
        headers: {},
      };
    }
    case 'ntfy': {
      const body = detail ? `${summary}\n\n${clip(detail, NTFY_DETAIL_MAX)}` : summary;
      const headers: Record<string, string> = { Title: asciiHeader(`AWM: ${env.project.name}`) };
      const tags = ntfyTags(env);
      if (tags) headers.Tags = tags;
      if (env.url) headers.Click = env.url;
      return { contentType: 'text/plain; charset=utf-8', body, headers };
    }
    case 'json':
      return { contentType: 'application/json', body: JSON.stringify(env), headers: {} };
  }
}

/** `project.digest`: the report itself as the message (cut to what the target accepts), not a one-line summary. */
function renderDigest(format: WebhookFormat, env: WebhookEnvelope): RenderedBody {
  const markdown = digestMarkdown(env);
  switch (format) {
    case 'slack': {
      let text = clipEscaped(slackMarkdown(markdown), slackEscape, SLACK_DIGEST_MAX);
      if (env.url) text += `\n<${env.url}|Open in AWM>`;
      return { contentType: 'application/json', body: JSON.stringify({ text }), headers: {} };
    }
    case 'discord': {
      const link = env.url ? `\n<${env.url}>` : '';
      const content = clip(neutraliseMentions(markdown), DISCORD_CONTENT_MAX - link.length) + link;
      return {
        contentType: 'application/json',
        body: JSON.stringify({ content, allowed_mentions: { parse: [] } }),
        headers: {},
      };
    }
    case 'ntfy': {
      const headers: Record<string, string> = {
        Title: asciiHeader(`AWM: ${env.project.name} digest`),
        Markdown: 'yes',
        Tags: 'bar_chart',
      };
      if (env.url) headers.Click = env.url;
      return { contentType: 'text/plain; charset=utf-8', body: clip(markdown, NTFY_DIGEST_MAX), headers };
    }
    case 'json':
      return { contentType: 'application/json', body: JSON.stringify(env), headers: {} };
  }
}
