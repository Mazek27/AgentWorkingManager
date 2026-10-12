import { errorMessage, QUESTION_CONFLICT_TEXT } from '@/lib/common/errors';

/** Body of the dismiss confirmation. */
export const DISMISS_QUESTION_TEXT = 'Dismiss this question? The agent will see it as cancelled.';

/**
 * The answer to send: `value` trimmed, or null when there is nothing to send or an answer / dismissal is already
 * in flight (`busy`). Pure part of `useQuestionActions.send`.
 */
export function answerToSend(value: string, busy: boolean): string | null {
  const v = value.trim();
  return !v || busy ? null : v;
}

/** The error text of an answer / dismiss mutation: a 409 reads "Already answered or closed; refreshing.". */
export function questionErrorMessage(err: unknown): string {
  return errorMessage(err, { conflict: QUESTION_CONFLICT_TEXT });
}
