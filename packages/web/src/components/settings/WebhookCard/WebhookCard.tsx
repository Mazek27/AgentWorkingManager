import type { Webhook } from '@awm/shared';
import { useDeleteWebhook, useTestWebhook, useUpdateWebhook } from '@/api/queries';
import { useConfirm } from '@/hooks/useConfirm';
import { useDisclosure } from '@/hooks/useDisclosure';
import { useTick } from '@/hooks/useTick';
import { cn } from '@/lib/utils';
import { FORMAT_LABELS, WEBHOOK_STATUS_TONES, webhookMetaLine, webhookStatus, webhookStatusLabel } from '@/lib/projects/webhooks';
import { ConfirmDialog } from '@/components/common/ConfirmDialog';
import { MutationError } from '@/components/common/MutationError';
import { Badge } from '@/components/ui/Badge';
import { WarningIcon } from '@/components/common/BadgeIcons';
import { Button } from '@/components/ui/Button';
import { Tip } from '@/components/ui/Tooltip';
import { DeliveryLog } from '@/components/settings/DeliveryLog';
import { RecentDeliveries } from './RecentDeliveries';
import { TestResult } from './TestResult';

/**
 * One webhook of the Webhooks section (radius 10px sub-card; red border when the server disabled it): name ·
 * format tag · status chip, the Enabled checkbox (or Re-enable), the masked URL, the events / last-delivery
 * line, Send test · Deliveries · Edit · Delete, and the recent deliveries of a disabled webhook.
 */
export function WebhookCard({ projectId, webhook, onEdit }: { projectId: string; webhook: Webhook; onEdit: () => void }) {
  const status = webhookStatus(webhook);
  const log = useDisclosure();
  const confirmDelete = useConfirm();
  const update = useUpdateWebhook(projectId);
  const del = useDeleteWebhook(projectId);
  const test = useTestWebhook(projectId);
  const now = useTick(30_000);

  const extras = [
    webhook.hasSecret ? 'signed' : null,
    webhook.headerNames.length > 0 ? `headers: ${webhook.headerNames.join(', ')}` : null,
    webhook.consecutiveFailures > 0 && webhook.enabled ? `${webhook.consecutiveFailures} failed in a row` : null,
  ].filter(Boolean);

  return (
    <li className={cn('flex flex-col gap-2.5 rounded-board border bg-surface p-3.5', status === 'disabled' ? 'border-red-border' : 'border-line')}>
      <div className="flex flex-wrap items-center justify-between gap-2.5">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <h3 className="font-semibold">{webhook.name}</h3>
          <Badge tip={FORMAT_LABELS[webhook.format]}>{webhook.format}</Badge>
          {webhook.userId !== null && (
            <Badge tone="purple">{`Personal · ${webhook.userName ?? 'user'}`}</Badge>
          )}
          <Badge tone={WEBHOOK_STATUS_TONES[status]} dot={status === 'delivering' ? 'green' : status === 'disabled' ? 'red' : 'neutral'} semantic tip={webhook.disabledReason}>
            {webhookStatusLabel(webhook)}
          </Badge>
          {webhook.enabled && webhook.consecutiveFailures > 0 && (
            <Badge tone="amber" semantic icon={<WarningIcon />}>
              {`Failing ×${webhook.consecutiveFailures}`}
            </Badge>
          )}
        </div>
        {status === 'disabled' ? (
          <Tip content="Check the recent deliveries and fix the target first; re-enabling resets the failure counter" wrap>
            <Button variant="danger" disabled={update.isPending} onClick={() => update.mutate({ id: webhook.id, patch: { enabled: true } })}>
              {update.isPending ? 'Enabling...' : 'Re-enable'}
            </Button>
          </Tip>
        ) : (
          <Tip content="Enabled webhooks receive new events">
            <label className="inline-flex items-center gap-1.5 text-[13px]">
              <input
                type="checkbox"
                className="size-4"
                checked={webhook.enabled}
                disabled={update.isPending}
                onChange={(e) => update.mutate({ id: webhook.id, patch: { enabled: e.target.checked } })}
              />
              Enabled
            </label>
          </Tip>
        )}
      </div>
      <Tip content={`Host: ${webhook.urlHost}`}>
        <p className="break-all font-mono text-xs text-muted">{webhook.urlDisplay}</p>
      </Tip>
      <Tip content={webhook.events.join('\n')}>
        <p className="text-[13px] text-fg-body">
          {webhookMetaLine(webhook, now)}
          {extras.length > 0 && ` · ${extras.join(' · ')}`}
        </p>
      </Tip>
      <div className="flex flex-wrap gap-2">
        <Button disabled={test.isPending} onClick={() => test.mutate(webhook.id)}>
          {test.isPending ? 'Sending...' : 'Send test'}
        </Button>
        <Button aria-expanded={log.open} onClick={log.toggle}>
          {log.open ? 'Hide deliveries' : 'Deliveries'}
        </Button>
        <Button onClick={onEdit}>Edit</Button>
        <Button variant="danger" onClick={() => confirmDelete.ask()}>
          Delete
        </Button>
      </div>
      <TestResult result={test.data} error={test.error} />
      <MutationError error={update.error} size="13" />
      {status === 'disabled' && !log.open && <RecentDeliveries webhook={webhook} now={now} />}
      {log.open && <DeliveryLog projectId={projectId} webhook={webhook} />}
      <ConfirmDialog
        {...confirmDelete.dialogProps}
        title="Delete webhook?"
        confirmLabel="Delete"
        mutation={del}
        onConfirm={() => del.mutate(webhook.id, { onSuccess: confirmDelete.close })}
      >
        "{webhook.name}" stops receiving events and its delivery log is removed.
      </ConfirmDialog>
    </li>
  );
}
