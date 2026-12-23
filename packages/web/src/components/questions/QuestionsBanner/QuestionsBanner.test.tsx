import type { Question, TaskRef } from '@awm/shared';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { describe, expect, it } from 'vitest';
import { inboxQuestionHref } from '@/lib/nav/hrefs';
import { QuestionsBanner } from './QuestionsBanner';

const question = (id: string, createdAt: string, extra: Partial<Question> = {}): Question => ({
  id,
  projectId: 'p1',
  taskId: 't1',
  subtaskId: null,
  askedByAgentId: 'a1',
  askedByName: 'worktree-ui',
  question: 'Should unmapped labels be skipped or create a task without a template?',
  options: null,
  kind: null,
  status: 'open',
  answer: null,
  answeredByAgentId: null,
  toUserId: null,
  toUserName: null,
  answeredByUserId: null,
  answeredByUserName: null,
  answeredAt: null,
  cancelReason: null,
  recommended: null,
  ifNoAnswer: null,
  provisional: null,
  topic: null,
  createdAt,
  updatedAt: createdAt,
  ...extra,
});

const index = new Map<string, TaskRef>([
  ['t1', { id: 't1', title: 'GitHub import: map labels to templates', status: 'in_progress' }],
]);

const render = (questions: Question[], taskIndex?: Map<string, TaskRef>) =>
  renderToStaticMarkup(
    <MemoryRouter>
      <QuestionsBanner questions={questions} taskIndex={taskIndex} />
    </MemoryRouter>,
  );

describe('QuestionsBanner', () => {
  it('renders nothing without open questions', () => {
    expect(render([])).toBe('');
  });

  it('shows the count pill, who asks on which task, the question and the Inbox link for the newest question', () => {
    const older = question('q1', '2026-10-08T08:00:00.000Z', { askedByName: 'main', question: 'Older one?' });
    const newer = question('q2', '2026-10-08T09:00:00.000Z');
    const html = render([older, newer], index);
    expect(html).toContain('needs input 2');
    expect(html).toContain('2 questions waiting for you');
    expect(html).toContain('bg-purple');
    expect(html).toContain(`href="${inboxQuestionHref('q2')}"`);
    expect(html).toContain('Open inbox');
  });

  it('singular count, unknown asker and task fall back', () => {
    const html = render([question('q1', '2026-10-08T08:00:00.000Z', { askedByName: null, taskId: 'zz' })]);
    expect(html).toContain('1 question waiting for you');
    expect(html).toContain('needs input 1');
  });

  it('inboxQuestionHref deep-links the Inbox to the question', () => {
    expect(inboxQuestionHref('q 1')).toBe('/inbox?question=q%201');
  });
});
