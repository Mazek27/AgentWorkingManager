import type { Question } from '@awm/shared';
import { type MutationState, QueryClient } from '@tanstack/react-query';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { answerQuestionOptions, GRANT_FROM_ANSWER_KEY } from '@/api/queries';
import { GrantFailures } from '@/components/questions/GrantFailures';
import { QuestionCard } from '@/components/questions/QuestionCard';
import { renderStatic } from '@/test/renderStatic';

const question = {
  id: 'q1',
  projectId: 'p1',
  taskId: 't1',
  question: 'Spend more?',
  status: 'open',
  topic: 'run-budget',
  createdAt: new Date().toISOString(),
} as Question;
const grant = { topic: 'run-budget', validUntil: '2099-01-01T00:00:00.000Z', questionId: 'q1' };

afterEach(() => vi.unstubAllGlobals());

async function answer(grantStatus: number) {
  const fetch = vi.fn(async (url: string, _init?: RequestInit) =>
    url.endsWith('/grants')
      ? new Response(JSON.stringify({ error: 'only the owner may grant' }), { status: grantStatus })
      : new Response('{}', { status: 200 }),
  );
  vi.stubGlobal('fetch', fetch);
  const qc = new QueryClient();
  await qc.getMutationCache().build(qc, answerQuestionOptions(qc)).execute({ question, answer: 'yes', grant });
  const pending = () =>
    qc
      .getMutationCache()
      .findAll({ mutationKey: GRANT_FROM_ANSWER_KEY })
      .map((m) => m.state as MutationState);
  await vi.waitFor(() => expect(pending().some((s) => s.status === 'pending')).toBe(false));
  return { qc, urls: fetch.mock.calls.map(([url]) => url), pending };
}

describe('answering with a grant', () => {
  it('offers the labelled control only for a question with a topic', () => {
    const html = renderStatic(<QuestionCard question={question} />);
    expect(html).toContain('Always allow run-budget');
    expect(html).toContain('for="question-q1-grant-until"');
    expect(renderStatic(<QuestionCard question={{ ...question, topic: null }} />)).not.toContain('Always allow');
  });

  it('answers first, then creates the grant', async () => {
    const { urls, pending } = await answer(201);
    expect(urls).toEqual(['/api/questions/q1/answer', '/api/projects/p1/grants']);
    expect(pending()).toEqual([]);
  });

  it('keeps a failed grant to show it outside the form', async () => {
    const { qc } = await answer(403);
    const html = renderStatic(<GrantFailures />, { queryClient: qc });
    expect(html).toContain('the grant for &quot;run-budget&quot; was not created');
    expect(html).toContain('only the owner may grant');
    qc.clear();
  });
});
