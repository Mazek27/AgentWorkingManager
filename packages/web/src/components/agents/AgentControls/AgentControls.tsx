import type { Agent } from '@awm/shared';
import { useId, useState } from 'react';
import { useCancelStop, usePauseAgent, useStopAgent } from '@/api/queries';
import { PauseIcon, StopIcon } from '@/components/common/BadgeIcons';
import { ConfirmDialog } from '@/components/common/ConfirmDialog';
import { MutationError } from '@/components/common/MutationError';
import { Button } from '@/components/ui/Button';
import { Input } from '@/components/ui/Input';
import { Label } from '@/components/ui/Label';
import { Tip } from '@/components/ui/Tooltip';
import { cn } from '@/lib/utils';

export type ControlledAgent = Pick<
  Agent,
  'id' | 'name' | 'removedAt' | 'pausedAt' | 'pauseReason' | 'pausedBy' | 'stopRequestedAt' | 'stopReason'
>;

const REASON_MAX = 500;

const SUBAGENTS_NOTE = 'Subagents it started have their own agents and are not affected.';

/**
 * Pause / Resume / Stop / Cancel stop for one agent (CONTRACT "Agent pause and stop"): Pause and Stop ask in a
 * ConfirmDialog with an optional reason; Resume and Cancel stop act at once. Pause is disabled while a stop is
 * pending. Nothing for a removed agent. `compact`: the small buttons of the task page's assignee row.
 */
export function AgentControls({
  agent,
  compact = false,
  className,
}: {
  agent: ControlledAgent;
  compact?: boolean;
  className?: string;
}) {
  const pause = usePauseAgent();
  const stop = useStopAgent();
  const cancel = useCancelStop();
  const [dialog, setDialog] = useState<'pause' | 'stop' | null>(null);
  const [reason, setReason] = useState('');
  const reasonId = useId();
  if (agent.removedAt) return null;

  const paused = agent.pausedAt !== null;
  const stopping = agent.stopRequestedAt !== null;
  const size = compact ? 'xs' : 'sm';
  const busy = pause.isPending || stop.isPending || cancel.isPending;
  const ask = (kind: 'pause' | 'stop') => {
    setReason('');
    setDialog(kind);
  };
  const close = () => setDialog(null);
  const reasonField = (
    <span className="mt-3 block">
      <Label htmlFor={reasonId}>Reason (optional, shown to the agent)</Label>
      <Input id={reasonId} value={reason} maxLength={REASON_MAX} onChange={(e) => setReason(e.target.value)} />
    </span>
  );

  return (
    <span className={cn('inline-flex flex-wrap items-center gap-1.5', className)}>
      {paused ? (
        <Tip content={`Let ${agent.name} work again`}>
          <Button size={size} disabled={busy} onClick={() => pause.mutate({ id: agent.id, paused: false })}>
            Resume
          </Button>
        </Tip>
      ) : (
        <Tip content={stopping ? 'A stop is pending' : `Stop ${agent.name} from starting new work until you resume it`}>
          <Button size={size} disabled={busy || stopping} onClick={() => ask('pause')}>
            <PauseIcon />
            Pause
          </Button>
        </Tip>
      )}
      {stopping ? (
        <Tip content="Withdraw the stop request">
          <Button size={size} disabled={busy} onClick={() => cancel.mutate({ id: agent.id })}>
            Cancel stop
          </Button>
        </Tip>
      ) : (
        <Tip content={`Ask ${agent.name} to release its task and end its turn`}>
          <Button size={size} variant="danger" disabled={busy} onClick={() => ask('stop')}>
            <StopIcon />
            Stop
          </Button>
        </Tip>
      )}
      {dialog === null && (
        <MutationError
          error={pause.error ?? cancel.error ?? stop.error}
          size="xs"
          prefix="Could not change the agent: "
        />
      )}
      <ConfirmDialog
        open={dialog === 'pause'}
        onOpenChange={(open) => !open && close()}
        title={`Pause ${agent.name}?`}
        confirmLabel="Pause"
        pendingLabel="Pausing…"
        danger={false}
        mutation={pause}
        onConfirm={() => pause.mutate({ id: agent.id, paused: true, reason }, { onSuccess: close })}
      >
        It finishes its current tool call, then does nothing until you resume it; it cannot claim tasks meanwhile.{' '}
        {SUBAGENTS_NOTE}
        {reasonField}
      </ConfirmDialog>
      <ConfirmDialog
        open={dialog === 'stop'}
        onOpenChange={(open) => !open && close()}
        title={`Stop ${agent.name}?`}
        confirmLabel="Stop"
        pendingLabel="Stopping…"
        mutation={stop}
        onConfirm={() => stop.mutate({ id: agent.id, reason }, { onSuccess: close })}
      >
        It records its state, releases its task with a note and ends its turn. The board cannot kill a running process:
        the stop takes effect at its next tool call. {SUBAGENTS_NOTE}
        {reasonField}
      </ConfirmDialog>
    </span>
  );
}
