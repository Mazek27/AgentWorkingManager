import type { Question } from '@awm/shared';
import { ConfirmDialog } from '@/components/common/ConfirmDialog';
import { DISMISS_QUESTION_TEXT, questionErrorMessage } from '@/components/questions/questionActions';
import type { QuestionActions } from '@/components/questions/useQuestionActions';

/** Confirmation (AlertDialog) before a question is dismissed; closes on success, stays open with the error otherwise. */
export function DismissQuestionDialog({
  question,
  actions,
  onResolved,
}: {
  question: Question;
  actions: QuestionActions;
  /** After the question was dismissed. */
  onResolved?: () => void;
}) {
  const { cancel, dismiss } = actions;
  return (
    <ConfirmDialog
      {...dismiss.dialogProps}
      title="Dismiss question"
      confirmLabel="Dismiss"
      pendingLabel="Dismissing..."
      mutation={cancel}
      error={cancel.error ? new Error(questionErrorMessage(cancel.error)) : null}
      onConfirm={() =>
        cancel.mutate(
          { question },
          {
            onSuccess: () => {
              dismiss.close();
              onResolved?.();
            },
          },
        )
      }
    >
      {DISMISS_QUESTION_TEXT}
    </ConfirmDialog>
  );
}
