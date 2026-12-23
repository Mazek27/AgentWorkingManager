import type { Question } from '@awm/shared';
import { useState } from 'react';
import { useAnswerQuestion, useCancelQuestion } from '@/api/queries';
import { useConfirm } from '@/hooks/useConfirm';
import { defaultGrantDate, grantValidUntil } from '@/lib/projects/grants';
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
  // "Always allow <topic> until <date>" (`GrantOption`), only for a question with a topic.
  const [always, setAlways] = useState(false);
  const [until, setUntil] = useState(() => defaultGrantDate());
  const granting = always && !!question.topic;
  /** A ticked grant without a future date: nothing is sent until it is fixed. */
  const grantInvalid = granting && grantValidUntil(until) === null;

  /** Sends `value` as the answer; returns false when nothing was sent (empty, or busy). */
  const send = (value: string, onSuccess?: () => void): boolean => {
    const text = answerToSend(value, busy);
    if (text === null) return false;
    const validUntil = granting ? grantValidUntil(until) : null;
    if (granting && !validUntil) return false;
    const grant =
      validUntil && question.topic ? { topic: question.topic, validUntil, questionId: question.id } : undefined;
    answer.mutate({ question, answer: text, grant }, { onSuccess });
    return true;
  };
  return { answer, cancel, busy, send, dismiss, always, setAlways, until, setUntil, grantInvalid };
}

export type QuestionActions = ReturnType<typeof useQuestionActions>;
