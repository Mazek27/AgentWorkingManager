import type { Question } from '@awm/shared';
import { describe, expect, it } from 'vitest';
import { renderStatic } from '@/test/renderStatic';
import { QuestionCard } from './QuestionCard';

const question: Question = {
  id: 'q1',
  projectId: 'p1',
  taskId: 't1',
  subtaskId: null,
  askedByAgentId: null,
  askedByName: 'claude-code-cc0d5a',
  question: 'Variant A or B?',
  options: ['A - mix chip', 'B - bar'],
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
  recommended: null,
  ifNoAnswer: null,
  provisional: null,
  topic: null,
  createdAt: new Date().toISOString(),
  updatedAt: new Date().toISOString(),
};

describe('QuestionCard', () => {
  it('renders the stripe, the meta line and neutral option buttons', () => {
    const html = renderStatic(<QuestionCard question={question} />);
    expect(html).toContain('w-[3px] bg-purple');
    expect(html).toContain('claude-code-cc0d5a');
    expect(html).toContain('asked ');
    expect(html).toContain('Variant A or B?');
    expect(html).toContain('A - mix chip');
    expect(html).toContain('B - bar');
    expect(html).toContain('bg-surface px-3 py-[7px] text-[13px]');
    expect(html).toContain('Or write your own answer');
    expect(html).toContain('Dismiss');
  });

  it('has no "waiting for your answer" heading', () => {
    expect(renderStatic(<QuestionCard question={question} />)).not.toContain('waiting for your answer');
  });

  it('kind chip after "asked": the stored kind wins, options fall back to decision, none without both', () => {
    const blocker = renderStatic(<QuestionCard question={{ ...question, kind: 'blocker' }} />);
    expect(blocker).toContain('Blocker');
    expect(blocker.indexOf('asked ')).toBeLessThan(blocker.indexOf('Blocker'));
    expect(renderStatic(<QuestionCard question={question} />)).toContain('Decision');
    const none = renderStatic(<QuestionCard question={{ ...question, options: null }} />);
    expect(none).not.toContain('Decision');
    expect(none).not.toContain('Blocker');
  });

  it('a provisional decision is answerable: recommended preselected, Confirm, no Dismiss', () => {
    const html = renderStatic(
      <QuestionCard
        question={{
          ...question,
          status: 'answered',
          answer: 'B - bar',
          recommended: 'B - bar',
          ifNoAnswer: 'I build B',
          provisional: 'pending',
        }}
      />,
    );
    expect(html).toContain('provisional decision');
    expect(html).toContain('If no answer: I build B');
    expect(html).toMatch(/aria-pressed="true"[^>]*><span[^>]*>B - bar/);
    expect(html).toContain('recommended');
    expect(html).toContain('>Confirm</button>');
    expect(html).not.toContain('Dismiss');
  });
});
