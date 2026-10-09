import { describe, expect, it } from 'vitest';
import type { WebhookEnvelope } from '@awm/shared';
import { DISCORD_CONTENT_MAX, asciiHeader, renderBody, summaryLine } from './format.js';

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
    expect(summaryLine(env({ agent: null, event: 'note.added', data: { text: 'hi' } }))).toBe('awm: UI added a note to task "Fix login"');
    expect(
      summaryLine(env({ event: 'subtask.status_changed', subtask: { id: 's1', title: 'Write tests', status: 'blocked' }, data: { from: 'todo', to: 'blocked' } })),
    ).toBe('awm: claude-code subtask "Write tests" of "Fix login" todo → blocked');
    expect(summaryLine(env({ event: 'ping', task: null, agent: null, data: { message: 'AWM test' } }))).toBe('awm: AWM test message');
    expect(summaryLine(env({ event: 'document.attached', data: { name: 'spec.md', version: 2 } }))).toBe(
      'awm: claude-code attached document "spec.md" (v2) to task "Fix login"',
    );
    expect(
      summaryLine(env({ event: 'document.deleted', subtask: { id: 's1', title: 'Write tests', status: 'todo' }, data: { name: 'spec.md' } })),
    ).toBe('awm: claude-code deleted document "spec.md" from subtask "Write tests" of "Fix login"');
    expect(summaryLine(env({ event: 'links.changed' }))).toBe('awm: claude-code links.changed task "Fix login"');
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
    expect(d('decision.superseded', { byNumber: 5 })).toBe('awm: claude-code superseded decision ADR-3 "Use SQLite" by ADR-5');
  });

  it('falls back to ? for missing numbers and titles', () => {
    expect(summaryLine(env({ event: 'decision.accepted', task: null, data: {} }))).toBe('awm: claude-code accepted decision ADR-? "?"');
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
    const { text } = JSON.parse(renderBody('slack', env({ event: 'note.added', data: { text: 'line 1\nline 2' } })).body) as { text: string };
    expect(text).toContain('\n> line 1\n> line 2');
  });

  it('discord sets allowed_mentions, neutralises @everyone and truncates to 2000', () => {
    const r = renderBody('discord', env({ task: { id: 't1', title: '@everyone look', status: 'done' }, event: 'note.added', data: { text: 'x'.repeat(5000) } }));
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
    expect(r.headers).toEqual({ Title: 'AWM: Zazo?c ?', Tags: 'white_check_mark', Click: 'http://localhost:4000/projects/p1/tasks/t1' });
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
