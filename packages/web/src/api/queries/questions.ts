import { useMutation, useQueries, useQuery, useQueryClient } from '@tanstack/react-query';
import { useCallback, useMemo } from 'react';
import type { Question, QuestionStatus } from '@awm/shared';
import { apiFetch, jsonBody } from '@/api/client';
import { keys } from '@/api/keys';
import { invalidateQuestion } from '@/api/queries/invalidation';
import { useProjects } from '@/api/queries/projects';
import { sortQuestions } from '@/lib/inbox/inbox';

/**
 * Query options of one project's question list (`GET /api/projects/:id/questions?status=`). Shared by
 * `useProjectQuestions` and the cross-project fan-out `useQuestionsAcross`, so both read the same cache entry.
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

/** A question joined with the name of its project (the `Question` payload has no task title; use `useTask`). */
export type QuestionWithProject = Question & { projectName: string };

export interface QuestionsAcross {
  /** Every matching question across projects, newest first (`createdAt` desc); `[]` while loading. */
  data: QuestionWithProject[];
  /** True until the project list and every per-project list have data. */
  isPending: boolean;
  /** The first error (project list or any per-project list), else null. */
  error: Error | null;
}

const NO_QUESTIONS: Question[] = [];

/**
 * Cross-project question list (Inbox, Overview "Needs input", Agents "Waiting on you") without a backend
 * endpoint: a `useQueries` fan-out of `projectQuestionsOptions(projectId, status)` over `useProjects()`.
 * For `open` only projects with `openQuestions > 0` are fetched (the count comes with the project list), for
 * `answered` every project. Each question gets `projectName` from the project list.
 *
 * SSE: the per-project keys are `['questions', projectId, status]`, so `question.changed` and `task.changed`
 * (which invalidate `['questions', projectId]`) refresh the fan-out; both also invalidate `['projects']`, which
 * updates `openQuestions` and therefore which projects are fetched. No new query keys.
 */
export function useQuestionsAcross(status: 'open' | 'answered'): QuestionsAcross {
  const projects = useProjects();
  const targets = useMemo(
    () => (projects.data ?? []).filter((p) => status === 'answered' || p.openQuestions > 0),
    [projects.data, status],
  );
  const combine = useCallback(
    (results: Array<{ data?: Question[]; isPending: boolean; error: Error | null }>) => {
      const nameById = new Map(targets.map((p) => [p.id, p.name]));
      const data = sortQuestions(results.flatMap((r) => r.data ?? NO_QUESTIONS)).map((q) => ({
        ...q,
        projectName: nameById.get(q.projectId) ?? '',
      }));
      return {
        data,
        isPending: results.some((r) => r.isPending),
        error: results.find((r) => r.error)?.error ?? null,
      };
    },
    [targets],
  );
  const fanOut = useQueries({ queries: targets.map((p) => projectQuestionsOptions(p.id, status)), combine });
  return {
    data: fanOut.data,
    isPending: projects.isPending || fanOut.isPending,
    error: projects.error ?? fanOut.error,
  };
}

export function useAnswerQuestion() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ question, answer }: { question: Question; answer: string }) =>
      apiFetch<Question>(`/api/questions/${encodeURIComponent(question.id)}/answer`, {
        method: 'POST',
        ...jsonBody({ answer }),
      }),
    onSettled: (_data, _err, vars) => invalidateQuestion(qc, vars.question),
  });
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
