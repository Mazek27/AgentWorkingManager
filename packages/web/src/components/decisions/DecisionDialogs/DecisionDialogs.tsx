import type { Decision } from '@awm/shared';
import { useState } from 'react';
import { useClearDecisionVote, useUpdateDecision, useVoteDecision } from '@/api/queries';
import { ConfirmDialog } from '@/components/common/ConfirmDialog';
import { DecisionForm, type DecisionFormTarget, decisionFormTitle } from '@/components/decisions/DecisionForm';
import type { DecisionRowActions } from '@/components/decisions/DecisionRow';
import { Dialog, DialogContent } from '@/components/ui/Dialog';
import { type Confirm, useConfirm } from '@/hooks/useConfirm';
import { acceptText, rejectText } from '@/lib/projects/decisions';

export interface Verdict {
  decision: Decision;
  status: 'accepted' | 'rejected';
}

export interface DecisionDialogsState {
  /** The open create / edit / supersede form, or null. */
  form: DecisionFormTarget | null;
  openForm: (target: DecisionFormTarget) => void;
  closeForm: () => void;
  /** The pending Accept / Reject confirmation. */
  verdict: Confirm<Verdict>;
  update: ReturnType<typeof useUpdateDecision>;
  /** Row actions of one decision (they open the dialogs). */
  actionsFor: (d: Decision) => DecisionRowActions;
}

/** State of the decision dialogs; render `<DecisionDialogs state={...} />` once next to the rows using `actionsFor`. */
export function useDecisionDialogs(): DecisionDialogsState {
  const [form, setForm] = useState<DecisionFormTarget | null>(null);
  const verdict = useConfirm<Verdict>();
  const update = useUpdateDecision();
  const vote = useVoteDecision();
  const clearVote = useClearDecisionVote();
  return {
    form,
    openForm: setForm,
    closeForm: () => setForm(null),
    verdict,
    update,
    actionsFor: (decision: Decision) => ({
      onAccept: () => verdict.ask({ decision, status: 'accepted' }),
      onReject: () => verdict.ask({ decision, status: 'rejected' }),
      onEdit: () => setForm({ mode: 'edit', decision }),
      onSupersede: () => setForm({ mode: 'supersede', decision }),
      onVote: (v) =>
        v === null
          ? clearVote.mutate({ id: decision.id, projectId: decision.projectId })
          : vote.mutate({ id: decision.id, projectId: decision.projectId, vote: v }),
    }),
  };
}

/**
 * The dialogs behind the decision rows: the Accept / Reject confirmation (a 409, e.g. the proposal was decided
 * meanwhile, stays in it) and the create / edit / supersede form (`DecisionForm`).
 */
export function DecisionDialogs({ projectId, state }: { projectId: string; state: DecisionDialogsState }) {
  const { form, verdict, update } = state;
  const target = verdict.target;
  const accepting = target?.status === 'accepted';
  return (
    <>
      <ConfirmDialog
        {...verdict.dialogProps}
        title={accepting ? 'Accept decision' : 'Reject decision'}
        confirmLabel={accepting ? 'Accept' : 'Reject'}
        pendingLabel={accepting ? 'Accepting...' : 'Rejecting...'}
        danger={!accepting}
        mutation={update}
        onConfirm={() => {
          if (target) {
            update.mutate(
              { id: target.decision.id, projectId, patch: { status: target.status } },
              { onSuccess: verdict.close },
            );
          }
        }}
      >
        {target ? (accepting ? acceptText(target.decision) : rejectText(target.decision)) : ''}
      </ConfirmDialog>
      <Dialog open={form !== null} onOpenChange={(open) => !open && state.closeForm()}>
        {form && (
          <DialogContent title={decisionFormTitle(form)} size="wide">
            <DecisionForm projectId={projectId} target={form} onDone={state.closeForm} />
          </DialogContent>
        )}
      </Dialog>
    </>
  );
}
