import type { Question, QuestionStatus, QuestionWithProject, WaitingItem } from '@awm/shared';
import { type QueryClient, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { apiFetch, jsonBody } from '@/api/client';
import { keys } from '@/api/keys';
import { type GrantFromAnswer, grantFromAnswer } from '@/api/queries/decisions';
import { invalidateQuestion } from '@/api/queries/invalidation';

/**
 * Query options of one project's question list (`GET /api/projects/:id/questions?status=`). Used by
 * `useProjectQuestions`.
 * `keys.questions(projectId)` is a prefix of the key, so the `question.changed` / `task.changed` invalidations
 * (see invalidate.ts) refresh every variant.
 */
export function projectQuestionsOptions(projectId: string, status?: QuestionStatus) {
  return {
    queryKey: status ? ([...keys.questions(projectId), status] as const) : keys.questions(projectId),
    queryFn: () => {
      const qs = status ? `?status=${encodeURIComponent(status)}` : '';
      return apiFetch<Question[]>(`/api/projects/${encodeURIComponent(projectId)}/questions${qs}`);
    },
  };
}

/** Questions of one project, newest first; refreshed on `question.changed` and `task.changed`. */
export function useProjectQuestions(projectId: string, status?: QuestionStatus) {
  return useQuery(projectQuestionsOptions(projectId, status));
}

export type { QuestionWithProject };

export interface QuestionsAcross {
  /** Every matching question across visible projects, newest first (`createdAt` desc); `[]` while loading. */
  data: QuestionWithProject[];
  isPending: boolean;
  error: Error | null;
}

const NO_QUESTIONS: QuestionWithProject[] = [];

/**
 * Cross-project question list (Inbox, Overview "Needs input", Agents "Waiting on you"): one request,
 * `GET /api/questions?status=` (server-side join with the project name, newest first, `answered` capped by the
 * server). Key `['questions-across', status]`; `question.changed` and `task.changed` invalidate it (see invalidate.ts).
 */
export function useQuestionsAcross(status: 'open' | 'answered' | 'provisional', enabled = true): QuestionsAcross {
  const q = useQuery({
    queryKey: keys.questionsAcross(status),
    enabled,
    queryFn: () => apiFetch<QuestionWithProject[]>(`/api/questions?status=${status}`),
  });
  return { data: q.data ?? NO_QUESTIONS, isPending: q.isPending, error: q.error };
}

const NOTHING_WAITING: WaitingItem[] = [];

/** `GET /api/waiting`: open questions and owner-action tasks across visible projects, oldest first; `[]` while loading. */
export function useWaiting() {
  const q = useQuery({ queryKey: keys.waiting(), queryFn: () => apiFetch<WaitingItem[]>('/api/waiting') });
  return { data: q.data ?? NOTHING_WAITING, isPending: q.isPending, error: q.error };
}

/** The answer; with `grant`, a standing grant is created once the answer was accepted (`grantFromAnswer`). */
export function answerQuestionOptions(qc: QueryClient) {
  return {
    mutationFn: ({ question, answer }: { question: Question; answer: string; grant?: GrantFromAnswer }) =>
      apiFetch<Question>(`/api/questions/${encodeURIComponent(question.id)}/answer`, {
        method: 'POST',
        ...jsonBody({ answer }),
      }),
    onSuccess: (_data: unknown, { question, grant }: { question: Question; grant?: GrantFromAnswer }) => {
      if (grant) void grantFromAnswer(qc, question.projectId, grant);
    },
    onSettled: (_data: unknown, _err: Error | null, vars: { question: Question }) =>
      invalidateQuestion(qc, vars.question),
  };
}

export function useAnswerQuestion() {
  return useMutation(answerQuestionOptions(useQueryClient()));
}

export function useCancelQuestion() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ question }: { question: Question }) =>
      apiFetch<Question>(`/api/questions/${encodeURIComponent(question.id)}/cancel`, {
        method: 'POST',
        ...jsonBody({}),
      }),
    onSettled: (_data, _err, vars) => invalidateQuestion(qc, vars.question),
  });
}
