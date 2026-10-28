import type { WebhookEnvelope } from '@awm/shared';
import { describe, expect, it } from 'vitest';
import {
  asciiHeader,
  clipEscaped,
  DISCORD_CONTENT_MAX,
  detailText,
  NTFY_DIGEST_MAX,
  renderBody,
  SLACK_DIGEST_MAX,
  slackEscape,
  slackMarkdown,
  summaryLine,
} from './format.js';

const env = (over: Partial<WebhookEnvelope> = {}): WebhookEnvelope => ({
  version: 1,
  event: 'task.status_changed',
  activityId: 'a1',
  occurredAt: '2026-10-08T12:00:00.000Z',
  project: { id: 'p1', name: 'awm' },
  task: { id: 't1', title: 'Fix login', status: 'done' },
  subtask: null,
  agent: { id: 'g1', name: 'claude-code' },
  data: { from: 'in_progress', to: 'done' },
  url: 'http://localhost:4000/projects/p1/tasks/t1',
  ...over,
});

describe('summaryLine', () => {
  it('describes status changes, subtasks, UI changes and pings', () => {
    expect(summaryLine(env())).toBe('awm: claude-code task "Fix login" in_progress → done');
    expect(summaryLine(env({ agent: null, event: 'note.added', data: { text: 'hi' } }))).toBe(
      'awm: UI added a note to task "Fix login"',
    );
    expect(
      summaryLine(
        env({
          event: 'subtask.status_changed',
          subtask: { id: 's1', title: 'Write tests', status: 'blocked' },
          data: { from: 'todo', to: 'blocked' },
        }),
      ),
    ).toBe('awm: claude-code subtask "Write tests" of "Fix login" todo → blocked');
    expect(summaryLine(env({ event: 'ping', task: null, agent: null, data: { message: 'AWM test' } }))).toBe(
      'awm: AWM test message',
    );
    expect(summaryLine(env({ event: 'document.attached', data: { name: 'spec.md', version: 2 } }))).toBe(
      'awm: claude-code attached document "spec.md" (v2) to task "Fix login"',
    );
    expect(
      summaryLine(
        env({
          event: 'document.deleted',
          subtask: { id: 's1', title: 'Write tests', status: 'todo' },
          data: { name: 'spec.md' },
        }),
      ),
    ).toBe('awm: claude-code deleted document "spec.md" from subtask "Write tests" of "Fix login"');
    expect(summaryLine(env({ event: 'links.changed' }))).toBe('awm: claude-code links.changed task "Fix login"');
  });

  it('describes the review gate: in_review and a task sent back', () => {
    expect(summaryLine(env({ data: { from: 'in_progress', to: 'in_review' } }))).toBe(
      'awm: claude-code task "Fix login" in_progress → in_review',
    );
    const returned = env({ agent: null, event: 'task.returned', data: { comment: 'Add tests', toAgentId: 'g1' } });
    expect(summaryLine(returned)).toBe('awm: UI sent task "Fix login" back from review');
    expect(renderBody('ntfy', returned).headers.Tags).toBe('leftwards_arrow_with_hook');
    expect(renderBody('ntfy', returned).body).toContain('Add tests');
    expect(renderBody('ntfy', env({ data: { from: 'in_progress', to: 'in_review' } })).headers.Tags).toBe('eyes');
  });
});

describe('auto-resume summaries', () => {
  it('describes auto_resumed and auto_resume_gave_up', () => {
    const a = env({ agent: null, event: 'task.auto_resumed', data: { attempt: 2, maxAttempts: 3 } });
    expect(summaryLine(a)).toBe('awm: UI auto-resumed task "Fix login" (attempt 2 of 3)');
    expect(renderBody('ntfy', a).headers.Tags).toBe('repeat');
    const g = env({ agent: null, event: 'task.auto_resume_gave_up', data: { attempts: 3, maxAttempts: 3 } });
    expect(summaryLine(g)).toBe('awm: UI gave up auto-resuming task "Fix login" after 3 attempts');
    expect(renderBody('ntfy', g).headers.Tags).toBe('warning');
  });
});

describe('comment summaries', () => {
  it('describes comments and mentions', () => {
    const added = env({ event: 'comment.added', data: { excerpt: 'Looks good' } });
    expect(summaryLine(added)).toBe('awm: claude-code commented on task "Fix login"');
    expect(renderBody('ntfy', added).headers.Tags).toBe('speech_balloon');
    expect(renderBody('ntfy', added).body).toContain('Looks good');
    const mentioned = env({
      event: 'comment.mentioned',
      data: { excerpt: 'hi', mentions: [{ kind: 'user', id: 'u', name: 'Ola' }] },
    });
    expect(summaryLine(mentioned)).toBe('awm: claude-code mentioned @Ola in task "Fix login"');
    expect(summaryLine(env({ event: 'comment.edited' }))).toBe('awm: claude-code edited a comment on task "Fix login"');
    expect(summaryLine(env({ event: 'comment.deleted' }))).toBe(
      'awm: claude-code deleted a comment on task "Fix login"',
    );
  });
});

describe('summaryLine (task.gate_checked)', () => {
  it('names the result, the failed gates, the sha and the step; ntfy tags', () => {
    const failed = env({
      event: 'task.gate_checked',
      data: { ok: false, step: 'push', sha: 'abc1234', base: 'origin/main', failed: ['size', 'test'] },
    });
    expect(summaryLine(failed)).toBe(
      'awm: claude-code gates failed (size, test) on task "Fix login" at abc1234 (push)',
    );
    expect(renderBody('ntfy', failed).headers.Tags).toBe('no_entry');
    const passed = env({
      event: 'task.gate_checked',
      data: { ok: true, step: 'manual', sha: 'abc1234', base: 'origin/main', failed: [] },
    });
    expect(summaryLine(passed)).toBe('awm: claude-code gates passed on task "Fix login" at abc1234 (manual)');
    expect(renderBody('ntfy', passed).headers.Tags).toBe('white_check_mark');
    expect(summaryLine(env({ event: 'task.gate_checked', data: { ok: false } }))).toBe(
      'awm: claude-code gates failed on task "Fix login"',
    );
  });
});

describe('summaryLine (task.review_recorded)', () => {
  it('names the verdict, the confirmed count, the sha, focus and model; ntfy tags', () => {
    const failed = env({
      event: 'task.review_recorded',
      data: { verdict: 'fail', sha: 'abc1234', focus: 'security', model: 'opus', confirmed: 2, filed: 2 },
    });
    expect(summaryLine(failed)).toBe(
      'awm: claude-code review failed (2 confirmed) on task "Fix login" at abc1234 (security, opus)',
    );
    expect(renderBody('ntfy', failed).headers.Tags).toBe('no_entry');
    const passed = env({
      event: 'task.review_recorded',
      data: { verdict: 'pass', sha: 'abc1234', focus: 'any', model: 'sonnet', confirmed: 0, filed: 0 },
    });
    expect(summaryLine(passed)).toBe('awm: claude-code review passed on task "Fix login" at abc1234 (any, sonnet)');
    expect(renderBody('ntfy', passed).headers.Tags).toBe('white_check_mark');
  });
});

describe('due notifications', () => {
  const due = (event: 'task.due_soon' | 'task.overdue', data: Record<string, unknown>) =>
    env({ event, agent: null, data });
  it('summarises without an actor and tags ntfy with alarm_clock', () => {
    expect(summaryLine(due('task.due_soon', { dueDate: '2026-10-15', daysLeft: 2 }))).toBe(
      'awm: task "Fix login" is due soon (due 2026-10-15)',
    );
    expect(summaryLine(due('task.due_soon', { dueDate: '2026-10-13', daysLeft: 0 }))).toBe(
      'awm: task "Fix login" is due today (due 2026-10-13)',
    );
    expect(summaryLine(due('task.due_soon', { dueDate: '2026-10-14', daysLeft: 1 }))).toBe(
      'awm: task "Fix login" is due tomorrow (due 2026-10-14)',
    );
    expect(summaryLine(due('task.overdue', { dueDate: '2026-10-10', daysOverdue: 3 }))).toBe(
      'awm: task "Fix login" is overdue by 3 days (due 2026-10-10)',
    );
    expect(summaryLine(due('task.overdue', { dueDate: '2026-10-12', daysOverdue: 1 }))).toBe(
      'awm: task "Fix login" is overdue by 1 day (due 2026-10-12)',
    );
    expect(renderBody('ntfy', due('task.overdue', { dueDate: '2026-10-10', daysOverdue: 3 })).headers.Tags).toBe(
      'alarm_clock',
    );
  });
});

describe('notification deliveries (personal webhooks)', () => {
  const n = env({
    event: 'notification',
    agent: null,
    data: {
      kind: 'blocked',
      title: 'Task blocked',
      body: 'Fix login\nby claude',
      reason: 'watching',
      recipient: { id: 'u1', name: 'Ola' },
    },
  });
  it('render as title: body with the link; ntfy rings a bell', () => {
    expect(summaryLine(n)).toBe('Task blocked: Fix login\nby claude');
    expect(JSON.parse(renderBody('slack', n).body).text).toContain('Task blocked: Fix login');
    expect(JSON.parse(renderBody('discord', n).body).content).toContain('Task blocked: Fix login');
    expect(renderBody('ntfy', n).headers.Tags).toBe('bell');
    expect(JSON.parse(renderBody('json', n).body)).toMatchObject({
      event: 'notification',
      data: { reason: 'watching' },
    });
  });
});

describe('project.restored', () => {
  const restored = (data: Record<string, unknown>) => env({ event: 'project.restored', task: null, agent: null, data });
  it('summaryLine names the moment and the change count; detailText lists the affected tasks', () => {
    const e = restored({
      at: '2026-10-08T10:00:00.000Z',
      changes: 5,
      tasks: 3,
      subtasks: 2,
      affectedTasks: [
        { id: 't1', title: 'A' },
        { id: 't2', title: 'B' },
      ],
      affectedTasksTotal: 4,
    });
    expect(summaryLine(e)).toBe('awm: UI restored the board to 2026-10-08T10:00:00.000Z (5 changes)');
    expect(detailText(e)).toBe('Tasks: "A", "B" and 2 more');
    expect(summaryLine(restored({ at: '2026-10-08T10:00:00.000Z', changes: 1 }))).toBe(
      'awm: UI restored the board to 2026-10-08T10:00:00.000Z (1 change)',
    );
    // Legacy rows (before the summary): no detail, no count.
    expect(detailText(restored({ at: 'x' }))).toBeNull();
    expect(summaryLine(restored({}))).toBe('awm: UI restored the board to ?');
  });
});

describe('summaryLine (task.relations_changed)', () => {
  const rel = (data: Record<string, unknown>) => summaryLine(env({ event: 'task.relations_changed', data }));
  const change = (relation: string) => ({ taskId: 't2', title: 'Login bug', relation });

  it('names a single change and counts several', () => {
    expect(rel({ added: [change('duplicates')], removed: [] })).toBe(
      'awm: claude-code marked task "Fix login" as duplicate of "Login bug"',
    );
    expect(rel({ added: [change('duplicatedBy')], removed: [] })).toBe(
      'awm: claude-code marked "Login bug" as duplicate of task "Fix login"',
    );
    expect(rel({ added: [change('relates')], removed: [] })).toBe(
      'awm: claude-code related task "Fix login" to "Login bug"',
    );
    expect(rel({ added: [], removed: [change('relates')] })).toBe(
      'awm: claude-code removed the relation between task "Fix login" and "Login bug"',
    );
    expect(rel({ added: [change('relates'), change('relates')], removed: [change('relates')] })).toBe(
      'awm: claude-code changed the relations of task "Fix login" (+2, -1)',
    );
    expect(rel({})).toBe('awm: claude-code changed the relations of task "Fix login" (+0, -0)');
  });
});

describe('summaryLine (decisions)', () => {
  const d = (event: WebhookEnvelope['event'], data: Record<string, unknown>) =>
    summaryLine(env({ event, task: null, data: { number: 3, title: 'Use SQLite', ...data } }));

  it('describes proposed, accepted, rejected, updated and superseded decisions', () => {
    expect(d('decision.proposed', {})).toBe('awm: claude-code proposed decision ADR-3 "Use SQLite"');
    expect(d('decision.accepted', {})).toBe('awm: claude-code accepted decision ADR-3 "Use SQLite"');
    expect(d('decision.rejected', {})).toBe('awm: claude-code rejected decision ADR-3 "Use SQLite"');
    expect(d('decision.updated', {})).toBe('awm: claude-code updated decision ADR-3 "Use SQLite"');
    expect(d('decision.voted', { vote: 'for' })).toBe('awm: claude-code voted for decision ADR-3 "Use SQLite"');
    expect(d('decision.voted', { vote: 'against' })).toBe('awm: claude-code voted against decision ADR-3 "Use SQLite"');
    expect(d('decision.voted', { vote: null })).toBe(
      'awm: claude-code withdrew the vote on decision ADR-3 "Use SQLite"',
    );
    expect(d('decision.superseded', { byNumber: 5 })).toBe(
      'awm: claude-code superseded decision ADR-3 "Use SQLite" by ADR-5',
    );
  });

  it('falls back to ? for missing numbers and titles', () => {
    expect(summaryLine(env({ event: 'decision.accepted', task: null, data: {} }))).toBe(
      'awm: claude-code accepted decision ADR-? "?"',
    );
    expect(summaryLine(env({ event: 'decision.superseded', task: null, data: { number: 1, title: 'x' } }))).toBe(
      'awm: claude-code superseded decision ADR-1 "x" by ADR-?',
    );
  });
});

describe('renderBody', () => {
  it('json equals the envelope', () => {
    const e = env();
    const r = renderBody('json', e);
    expect(r.contentType).toBe('application/json');
    expect(JSON.parse(r.body)).toEqual(e);
    expect(r.headers).toEqual({});
  });

  it('slack escapes <>& and links the task', () => {
    const r = renderBody('slack', env({ task: { id: 't1', title: 'a <b> & c', status: 'done' } }));
    const { text } = JSON.parse(r.body) as { text: string };
    expect(text).toContain('task "a &lt;b&gt; &amp; c" in_progress → done');
    expect(text).toContain('<http://localhost:4000/projects/p1/tasks/t1|a &lt;b&gt; &amp; c>');
    expect(text).not.toContain('<b>');
  });

  it('slack quotes the note text', () => {
    const { text } = JSON.parse(
      renderBody('slack', env({ event: 'note.added', data: { text: 'line 1\nline 2' } })).body,
    ) as { text: string };
    expect(text).toContain('\n> line 1\n> line 2');
  });

  it('discord sets allowed_mentions, neutralises @everyone and truncates to 2000', () => {
    const r = renderBody(
      'discord',
      env({
        task: { id: 't1', title: '@everyone look', status: 'done' },
        event: 'note.added',
        data: { text: 'x'.repeat(5000) },
      }),
    );
    const body = JSON.parse(r.body) as { content: string; allowed_mentions: unknown };
    expect(body.allowed_mentions).toEqual({ parse: [] });
    expect(body.content).not.toMatch(/@everyone/);
    expect(body.content).toContain('@​everyone');
    expect(body.content.length).toBeLessThanOrEqual(DISCORD_CONTENT_MAX);
    expect(body.content.endsWith('<http://localhost:4000/projects/p1/tasks/t1>')).toBe(true);
  });

  it('ntfy sends text/plain with an ASCII Title, Tags and Click', () => {
    const r = renderBody('ntfy', env({ project: { id: 'p1', name: 'Zażółć 🚀' } }));
    expect(r.contentType).toBe('text/plain; charset=utf-8');
    expect(r.headers).toEqual({
      Title: 'AWM: Zazo?c ?',
      Tags: 'white_check_mark',
      Click: 'http://localhost:4000/projects/p1/tasks/t1',
    });
    expect(r.body).toBe('Zażółć 🚀: claude-code task "Fix login" in_progress → done');
    expect(renderBody('ntfy', env({ data: { from: 'todo', to: 'blocked' } })).headers.Tags).toBe('warning');
    const note = renderBody('ntfy', env({ event: 'note.added', url: null, data: { text: 'y'.repeat(900) } }));
    expect(note.headers).toEqual({ Title: 'AWM: awm', Tags: 'memo' });
    expect(note.body.split('\n\n')[1]).toHaveLength(500);
  });

  it('asciiHeader keeps printable ASCII only', () => {
    expect(asciiHeader('Café\r\nX')).toBe('Cafe??X');
    expect(asciiHeader('a'.repeat(300))).toHaveLength(202);
  });
});

describe('project.digest', () => {
  const markdown =
    '# demo digest\n_2026-10-01 00:00 to 2026-10-08 00:00 UTC_\n\n**Board now:** todo 1\n\n## Closed (1)\n- **Ship <it>** — done & dusted @everyone';
  const digest = (over: Partial<WebhookEnvelope> = {}): WebhookEnvelope =>
    env({
      event: 'project.digest',
      activityId: null,
      task: null,
      agent: null,
      url: 'http://localhost:4000/projects/p1',
      data: { since: '2026-10-01T00:00:00.000Z', until: '2026-10-08T00:00:00.000Z', markdown },
      ...over,
    });

  it('summaryLine names the window', () => {
    expect(summaryLine(digest())).toBe('awm: project digest 2026-10-01 → 2026-10-08');
  });

  it('slackMarkdown keeps escaped user text out of the conversions and drops the backslashes', () => {
    expect(slackMarkdown('- **a \\*\\* b \\[x\\]** c')).toBe('• *a ** b [x]* c');
    expect(slackMarkdown('- **\\*\\*one** and **two**')).toBe('• ***one* and *two*');
  });

  it('slack clipping never splits an escaped entity', () => {
    // 3 chars of "&" escape to 5 each: any cut inside "&amp;" would leave a broken entity.
    for (const len of [7990, 7991, 7992, 7993, 7994, 7995]) {
      const markdown = `${'a'.repeat(len)}${'&'.repeat(40)}${'<'.repeat(40)}`;
      const { text } = JSON.parse(renderBody('slack', digest({ data: { markdown } })).body) as { text: string };
      const body = text.split('\n<')[0]!;
      expect(body.length).toBeLessThanOrEqual(SLACK_DIGEST_MAX);
      expect(body.replace(/&(amp|lt|gt);/g, '')).not.toMatch(/&/);
      expect(clipEscaped(markdown, slackEscape, SLACK_DIGEST_MAX).replace(/&(amp|lt|gt);/g, '')).not.toMatch(/&/);
    }
  });

  it('slackMarkdown turns headings and bold into mrkdwn and bullets into dots', () => {
    expect(slackMarkdown('## Closed (1)\n- **A** b')).toBe('*Closed (1)*\n• *A* b');
  });

  it('slack: the report as mrkdwn, escaped, with a link, cut at the limit', () => {
    const { text } = JSON.parse(renderBody('slack', digest()).body) as { text: string };
    expect(text).toContain('*demo digest*');
    expect(text).toContain('• *Ship &lt;it&gt;* — done &amp; dusted');
    expect(text.endsWith('\n<http://localhost:4000/projects/p1|Open in AWM>')).toBe(true);
    const long = JSON.parse(renderBody('slack', digest({ data: { markdown: 'x'.repeat(20_000) } })).body) as {
      text: string;
    };
    expect(long.text.length).toBeLessThanOrEqual(SLACK_DIGEST_MAX + 60);
  });

  it('discord: allowed_mentions off, @everyone neutralised, at most 2000 chars with the link', () => {
    const body = JSON.parse(renderBody('discord', digest()).body) as { content: string; allowed_mentions: unknown };
    expect(body.allowed_mentions).toEqual({ parse: [] });
    expect(body.content).not.toMatch(/@everyone/);
    const long = JSON.parse(renderBody('discord', digest({ data: { markdown: 'y'.repeat(9000) } })).body) as {
      content: string;
    };
    expect(long.content.length).toBeLessThanOrEqual(DISCORD_CONTENT_MAX);
    expect(long.content.endsWith('<http://localhost:4000/projects/p1>')).toBe(true);
  });

  it('ntfy and json', () => {
    const n = renderBody('ntfy', digest({ data: { markdown: 'z'.repeat(9000) } }));
    expect(n.headers).toMatchObject({
      Title: 'AWM: awm digest',
      Markdown: 'yes',
      Click: 'http://localhost:4000/projects/p1',
    });
    expect(n.body).toHaveLength(NTFY_DIGEST_MAX);
    const e = digest();
    expect(JSON.parse(renderBody('json', e).body)).toEqual(e);
  });
});
