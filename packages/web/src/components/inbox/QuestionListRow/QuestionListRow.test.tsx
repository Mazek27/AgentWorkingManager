import { describe, expect, it } from 'vitest';
import type { QuestionWithProject } from '@/api/queries';
import { renderStatic } from '@/test/renderStatic';
import { QuestionListRow } from './QuestionListRow';

const NOW = Date.parse('2026-10-13T10:00:00.000Z');

const q = {
  id: 'q1',
  projectId: 'p1',
  projectName: 'AWM',
  taskId: 't1',
  subtaskId: null,
  askedByAgentId: 'a1',
  askedByName: 'worktree-ui',
  question: 'Skip unmapped labels?',
  options: null,
  kind: null,
  status: 'open',
  answer: null,
  toUserId: null,
  toUserName: null,
  answeredByAgentId: null,
  answeredByUserId: null,
  answeredByUserName: null,
  answeredAt: null,
  cancelReason: null,
  createdAt: '2026-10-13T09:56:00.000Z',
  updatedAt: '2026-10-13T09:56:00.000Z',
} as QuestionWithProject;

const render = (askerState: 'live' | 'idle' | 'stale' | null) =>
  renderStatic(
    <QuestionListRow
      question={q}
      href="/inbox?question=q1"
      selected={false}
      task={{ key: 'AWM-12', title: 'Import labels' }}
      askerState={askerState}
      now={NOW}
    />,
  );

describe('QuestionListRow', () => {
  it('puts the asker state dot before the name, no chips while the asker is live', () => {
    const html = render('live');
    expect(html.indexOf('aria-label="Live"')).toBeLessThan(html.indexOf('worktree-ui'));
    expect(html).not.toContain('agent idle');
    expect(html).not.toContain('agent stale');
  });

  it('line 1 says asked <age>; line 3 has the mono task key before the title and the project', () => {
    const html = render('live');
    expect(html).toContain('asked');
    expect(html).toMatch(/font-mono[^>]*>AWM-12<[\s\S]*Import labels/);
    expect(html).toContain('AWM');
    expect(html).toContain('text-[13.5px]');
  });

  it('idle asker: amber Alert chip with the pause icon', () => {
    const html = render('idle');
    expect(html).toMatch(/bg-amber-chip[^"]*font-semibold[^>]*><svg[\s\S]*?<\/svg>agent idle</);
    expect(html).not.toContain('answer may be moot');
  });

  it('stale asker: red Alert chip with the dashed-circle icon and the Meta "answer may be moot"', () => {
    const html = render('stale');
    expect(html).toMatch(/bg-red-bg[^"]*font-semibold[^>]*><svg[\s\S]*?<\/svg>agent stale</);
    expect(html).toContain('answer may be moot');
  });

  it('no dot and no chips without a known asker', () => {
    const html = render(null);
    expect(html).not.toContain('role="img"');
    expect(html).not.toContain('agent ');
  });

  it('kind chip on line 1 after the age; none for a question without kind and options', () => {
    const html = renderStatic(
      <QuestionListRow
        question={{ ...q, kind: 'approval' }}
        href="/inbox?question=q1"
        selected={false}
        task={null}
        askerState="live"
        now={NOW}
      />,
    );
    expect(html).toContain('Approval');
    expect(html.indexOf('asked')).toBeLessThan(html.indexOf('Approval'));
    expect(render('live')).not.toMatch(/Decision|Approval|Blocker|Info/);
  });
});
