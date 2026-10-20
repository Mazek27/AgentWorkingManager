import type { LeaseAgentRef, LeaseState } from '@awm/shared';
import { Link } from 'react-router';
import { useForceReleaseLease, useLeases, useMe } from '@/api/queries';
import { CardHeader } from '@/components/common/CardHeader';
import { ConfirmDialog } from '@/components/common/ConfirmDialog';
import { RelativeTime } from '@/components/common/RelativeTime';
import { Badge } from '@/components/ui/Badge';
import { Button } from '@/components/ui/Button';
import { cardVariants } from '@/components/ui/Card';
import { useConfirm } from '@/hooks/useConfirm';
import { useTick } from '@/hooks/useTick';
import { taskPath } from '@/lib/nav/hrefs';

function AgentName({ agent }: { agent: LeaseAgentRef | null }) {
  return (
    <>
      <span className="font-semibold">{agent?.name ?? 'unknown agent'}</span>
      {agent?.staleAt && (
        <Badge tone="amber" semantic>
          stale
        </Badge>
      )}
    </>
  );
}

function TaskKey({ projectId, taskId, taskKey }: { projectId: string; taskId: string | null; taskKey: string | null }) {
  if (!taskKey) return null;
  if (!taskId) return <span className="font-mono text-[11px] text-muted">{taskKey}</span>;
  return (
    <Link to={taskPath(projectId, taskId)} className="font-mono text-[11px] text-muted hover:underline">
      {taskKey}
    </Link>
  );
}

/**
 * Presentational panel: per lease name the holder (agent, task, since, expires in) and the FIFO queue. `onForceRelease`
 * set = the viewer may force-release (admin / local owner). Renders nothing without leases.
 */
export function LeaseList({
  leases,
  now,
  onForceRelease,
  className = '',
}: {
  leases: readonly LeaseState[];
  now: number;
  onForceRelease?: (lease: LeaseState) => void;
  className?: string;
}) {
  if (leases.length === 0) return null;
  return (
    <section aria-labelledby="lease-panel" className={`${cardVariants({ className: 'overflow-hidden' })} ${className}`}>
      <CardHeader as="h2" id="lease-panel" title="Leases" count={leases.length} />
      <ul className="divide-y divide-divider">
        {leases.map((lease) => (
          <li key={lease.name} className="flex flex-col gap-2 px-4 py-3 text-[13px]" data-lease={lease.name}>
            <div className="flex flex-wrap items-center gap-2">
              <span className="font-mono text-xs font-bold">{lease.name}</span>
              {lease.holder ? (
                <>
                  <span className="text-muted">held by</span>
                  <AgentName agent={lease.holder.agent} />
                  <TaskKey projectId={lease.projectId} taskId={lease.holder.taskId} taskKey={lease.holder.taskKey} />
                  <span className="text-muted">
                    since <RelativeTime iso={lease.holder.acquiredAt} now={now} format="short" />, expires{' '}
                    <RelativeTime iso={lease.holder.expiresAt} now={now} format="until" />
                  </span>
                </>
              ) : (
                <span className="text-muted">free</span>
              )}
              {onForceRelease && lease.holder && (
                <Button size="sm" variant="danger" className="ml-auto" onClick={() => onForceRelease(lease)}>
                  Force release
                </Button>
              )}
            </div>
            {lease.queue.length > 0 && (
              <ol className="flex flex-col gap-1 pl-3 text-xs" aria-label={`Queue for ${lease.name}`}>
                {lease.queue.map((w) => (
                  <li key={w.agentId} className="flex flex-wrap items-center gap-2">
                    <span className="font-mono text-muted">#{w.position}</span>
                    <AgentName agent={w.agent} />
                    <TaskKey projectId={lease.projectId} taskId={w.taskId} taskKey={w.taskKey} />
                    <span className="text-muted">
                      waiting <RelativeTime iso={w.enqueuedAt} now={now} format="short" />
                    </span>
                  </li>
                ))}
              </ol>
            )}
          </li>
        ))}
      </ul>
    </section>
  );
}

/** Live lease panel of a project (holder + queue per lease name); force release for users who can manage users. */
export function LeasePanel({ projectId, className }: { projectId: string; className?: string }) {
  const leases = useLeases(projectId);
  const me = useMe();
  const release = useForceReleaseLease(projectId);
  const confirm = useConfirm<LeaseState>();
  const now = useTick();
  const canRelease = me.data?.canManageUsers ?? false;
  return (
    <>
      <LeaseList
        leases={leases.data?.leases ?? []}
        now={now}
        {...(className ? { className } : {})}
        {...(canRelease ? { onForceRelease: (l: LeaseState) => confirm.ask(l) } : {})}
      />
      <ConfirmDialog
        {...confirm.dialogProps}
        title="Force release lease"
        confirmLabel="Force release"
        mutation={release}
        onConfirm={() => confirm.target && release.mutate(confirm.target.name, { onSuccess: confirm.close })}
      >
        {confirm.target?.holder?.agent?.name ?? 'The holder'} holds the lease{' '}
        <span className="font-mono">{confirm.target?.name}</span>. Releasing it now hands it to the next agent in the
        queue; the holder may still be working.
      </ConfirmDialog>
    </>
  );
}
