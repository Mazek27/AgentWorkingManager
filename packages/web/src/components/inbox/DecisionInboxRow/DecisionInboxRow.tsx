import { type Decision, decisionLabel } from '@awm/shared';
import { Link } from 'react-router';
import { useUpdateDecision } from '@/api/queries';
import { CheckIcon, QuestionIcon } from '@/components/common/BadgeIcons';
import { ConfirmDialog } from '@/components/common/ConfirmDialog';
import { RelativeTime } from '@/components/common/RelativeTime';
import { FoldRow } from '@/components/inbox/FoldRow';
import { Badge } from '@/components/ui/Badge';
import { Button } from '@/components/ui/Button';
import { selectedRowClass } from '@/components/ui/Card';
import { useConfirm } from '@/hooks/useConfirm';
import { useFoldAway } from '@/hooks/useFoldAway';
import { FOLD_DELAY_MS } from '@/lib/inbox/quickAnswers';
import { acceptText, rejectText } from '@/lib/projects/decisions';
import { cn } from '@/lib/utils';

export type DecisionVerdict = 'accepted' | 'rejected';

/**
 * One pending ADR proposal in the Inbox "Decisions" tab: `ADR-n` chip, title (a `?decision=` deep link), proposer
 * and age, project name, Accept / Reject (each behind a confirmation). After the verdict the buttons turn into a
 * check + "Accepted" / "Rejected" (`role="status"`), and after ~1.1 s the row folds away.
 */
export function DecisionInboxRow({
  decision: d,
  projectName,
  href,
  selected,
  now,
  verdictLabel = null,
  onVerdict,
  onFold,
  onGone,
}: {
  decision: Decision;
  projectName: string;
  href: string;
  selected: boolean;
  now: number;
  /** Set by the page once the verdict was accepted (it holds the row while the list refetches). */
  verdictLabel?: string | null;
  onVerdict?: (decision: Decision, status: DecisionVerdict) => void;
  onFold?: () => void;
  onGone?: () => void;
}) {
  const update = useUpdateDecision();
  const verdict = useConfirm<DecisionVerdict>();
  const { gone, reduced } = useFoldAway(verdictLabel !== null, FOLD_DELAY_MS, onFold, onGone);
  const status = verdict.target;
  const accepting = status === 'accepted';
  return (
    <FoldRow gone={gone} reduced={reduced} className="border-t border-line last:border-b">
      <div className={cn('hover:bg-surface', selected && ['bg-surface', selectedRowClass])}>
        <Link
          to={href}
          replace
          aria-current={selected ? 'true' : undefined}
          className="flex flex-col gap-1 px-5 pb-2 pt-3.5"
        >
          <span className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted">
            <Badge tone="neutral" mono ring>
              {decisionLabel(d.number)}
            </Badge>
            <span className="min-w-0 truncate font-bold text-fg">{d.agentName ?? d.userName ?? 'You'}</span>
            <span className="shrink-0">
              proposed <RelativeTime iso={d.createdAt} now={now} format="compact" />
            </span>
            <Badge tone="amber" semantic icon={<QuestionIcon />}>
              needs verdict
            </Badge>
          </span>
          <span className="break-words text-[13.5px] font-semibold">{d.title}</span>
          <span className="flex min-w-0 items-center gap-2 text-xs text-fg-body">
            {d.taskTitle && <span className="min-w-0 truncate">{d.taskTitle}</span>}
            <span className="max-w-[40%] shrink-0 truncate text-muted">{projectName}</span>
          </span>
        </Link>
        <div className="flex flex-wrap items-center gap-2 px-5 pb-3.5">
          {verdictLabel ? (
            <span role="status" className="inline-flex items-center gap-1.5 text-[13px] font-semibold text-green-text">
              <CheckIcon />
              {verdictLabel}
            </span>
          ) : (
            <>
              <Button size="xs" variant="primary" onClick={() => verdict.ask('accepted')}>
                Accept
              </Button>
              <Button size="xs" variant="danger" onClick={() => verdict.ask('rejected')}>
                Reject
              </Button>
            </>
          )}
        </div>
      </div>
      <ConfirmDialog
        {...verdict.dialogProps}
        title={accepting ? 'Accept decision' : 'Reject decision'}
        confirmLabel={accepting ? 'Accept' : 'Reject'}
        pendingLabel={accepting ? 'Accepting...' : 'Rejecting...'}
        danger={!accepting}
        mutation={update}
        onConfirm={() => {
          if (!status) return;
          update.mutate(
            { id: d.id, projectId: d.projectId, patch: { status } },
            {
              onSuccess: () => {
                verdict.close();
                onVerdict?.(d, status);
              },
            },
          );
        }}
      >
        {accepting ? acceptText(d) : rejectText(d)}
      </ConfirmDialog>
    </FoldRow>
  );
}
