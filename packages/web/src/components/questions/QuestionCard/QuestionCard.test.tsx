import { describe, expect, it } from 'vitest';
import type { Question } from '@awm/shared';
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
  status: 'open',
  answer: null,
  toUserId: null,
  toUserName: null,
  answeredByAgentId: null,
  answeredByUserId: null,
  answeredByUserName: null,
  answeredAt: null,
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
});
