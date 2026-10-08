import type { Question } from '@awm/shared';
import { useAnswerQuestion, useCancelQuestion } from '@/api/queries';
import { useConfirm } from '@/hooks/useConfirm';
import { answerToSend } from './questionActions';

/**
 * Answer / dismiss state shared by the task-page `QuestionCard` and the Inbox `QuestionDetail`: the two mutations,
 * `busy` gating, `send` (trims, ignores empty or while busy) and the dismiss confirmation (`dismiss.ask()` opens it;
 * render `DismissQuestionDialog` with these actions).
 */
export function useQuestionActions(question: Question) {
  const answer = useAnswerQuestion();
  const cancel = useCancelQuestion();
  const dismiss = useConfirm();
  const busy = answer.isPending || cancel.isPending;

  /** Sends `value` as the answer; returns false when nothing was sent (empty, or busy). */
  const send = (value: string, onSuccess?: () => void): boolean => {
    const text = answerToSend(value, busy);
    if (text === null) return false;
    answer.mutate({ question, answer: text }, { onSuccess });
    return true;
  };
  return { answer, cancel, busy, send, dismiss };
}

export type QuestionActions = ReturnType<typeof useQuestionActions>;
