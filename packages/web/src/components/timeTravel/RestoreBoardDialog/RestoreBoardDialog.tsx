import type { RestoreBoardResult, TimeTravelBoard } from '@awm/shared';
import { useRestoreBoard } from '@/api/queries';
import { ConfirmDialog } from '@/components/common/ConfirmDialog';
import { absoluteTime, countLabel } from '@/lib/format';
import { RestorePlanSummary } from './RestorePlanSummary';

/**
 * Confirmation of a board restore (CONTRACT "Time travel"). `plan` is the preview the user opened the dialog on, so
 * the count shown is the count confirmed: its token goes to the server, and a board that changed since answers 409
 * (shown inline; close and review the refreshed board).
 */
export function RestoreBoardDialog({
  projectId,
  at,
  plan,
  open,
  onOpenChange,
  onRestored,
}: {
  projectId: string;
  at: string;
  plan: TimeTravelBoard['restore'];
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onRestored: (result: RestoreBoardResult) => void;
}) {
  const restore = useRestoreBoard(projectId);
  return (
    <ConfirmDialog
      open={open}
      onOpenChange={onOpenChange}
      title={`Restore the board to ${absoluteTime(at)}?`}
      confirmLabel={`Restore ${countLabel(plan.changes, 'change')}`}
      pendingLabel="Backing up and restoring..."
      mutation={restore}
      onConfirm={() =>
        restore.mutate(
          { at, token: plan.token },
          {
            onSuccess: (result) => {
              onOpenChange(false);
              onRestored(result);
            },
          },
        )
      }
    >
      <RestorePlanSummary plan={plan} />
    </ConfirmDialog>
  );
}
