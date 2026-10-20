import type { Webhook } from '@awm/shared';
import { useDeleteWebhook, useTestWebhook, useUpdateWebhook } from '@/api/queries';
import { WarningIcon } from '@/components/common/BadgeIcons';
import { ConfirmDialog } from '@/components/common/ConfirmDialog';
import { MutationError } from '@/components/common/MutationError';
import { DeliveryLog } from '@/components/settings/DeliveryLog';
import { Badge } from '@/components/ui/Badge';
import { Button } from '@/components/ui/Button';
import { Tip } from '@/components/ui/Tooltip';
import { useConfirm } from '@/hooks/useConfirm';
import { useDisclosure } from '@/hooks/useDisclosure';
import { useTick } from '@/hooks/useTick';
import {
  FORMAT_LABELS,
  WEBHOOK_STATUS_TONES,
  webhookMetaLine,
  webhookStatus,
  webhookStatusLabel,
} from '@/lib/projects/webhooks';
import { RecentDeliveries } from './RecentDeliveries';
import { TestResult } from './TestResult';

/**
 * One webhook of the Webhooks section as a hairline list row: name · masked URL (truncated) · Personal chip ·
 * status chip · "Details" expand control. A failing or server-disabled webhook shows its newest deliveries inline
 * under the row. Expanded: the events / last-delivery line, the Enabled checkbox (or Re-enable), Send test ·
 * Deliveries · Edit · Delete and the test result.
 */
export function WebhookRow({
  projectId,
  webhook,
  onEdit,
  defaultExpanded = false,
}: {
  projectId: string;
  webhook: Webhook;
  onEdit: () => void;
  /** Start with the actions open. */
  defaultExpanded?: boolean;
}) {
  const status = webhookStatus(webhook);
  const details = useDisclosure(defaultExpanded);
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
  const unhealthy = status === 'failing' || status === 'disabled';

  return (
    <li className="border-b border-divider py-2.5 text-[13px] last:border-b-0">
      <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1.5">
        <div className="flex min-w-0 flex-1 basis-60 items-baseline gap-2.5">
          <h3 className="shrink-0 font-bold">{webhook.name}</h3>
          <Tip content={`${FORMAT_LABELS[webhook.format]} · host: ${webhook.urlHost}`}>
            <span className="min-w-0 truncate font-mono text-xs text-muted">{webhook.urlDisplay}</span>
          </Tip>
        </div>
        {webhook.userId !== null && <Badge tone="purple">{`Personal · ${webhook.userName ?? 'user'}`}</Badge>}
        {status === 'failing' ? (
          <Badge tone="amber" semantic icon={<WarningIcon />}>
            {webhookStatusLabel(webhook)}
          </Badge>
        ) : (
          <Badge
            tone={WEBHOOK_STATUS_TONES[status]}
            dot={status === 'delivering' ? 'green' : status === 'disabled' ? 'red' : 'neutral'}
            semantic
            tip={webhook.disabledReason}
          >
            {webhookStatusLabel(webhook)}
          </Badge>
        )}
        <Button variant="subtle" aria-expanded={details.open} onClick={details.toggle}>
          {details.open ? 'Hide' : 'Details'}
        </Button>
      </div>
      {unhealthy && !log.open && <RecentDeliveries webhook={webhook} now={now} />}
      {details.open && (
        <div className="mt-2 flex flex-col gap-2.5">
          <Tip content={webhook.events.join('\n')}>
            <p className="text-fg-body">
              {webhookMetaLine(webhook, now)}
              {extras.length > 0 && ` · ${extras.join(' · ')}`}
            </p>
          </Tip>
          <div className="flex flex-wrap items-center gap-2">
            {status === 'disabled' ? (
              <Tip
                content="Check the recent deliveries and fix the target first; re-enabling resets the failure counter"
                wrap
              >
                <Button
                  variant="danger"
                  disabled={update.isPending}
                  onClick={() => update.mutate({ id: webhook.id, patch: { enabled: true } })}
                >
                  {update.isPending ? 'Enabling...' : 'Re-enable'}
                </Button>
              </Tip>
            ) : (
              <Tip content="Enabled webhooks receive new events">
                <label className="inline-flex items-center gap-1.5">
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
          {log.open && <DeliveryLog projectId={projectId} webhook={webhook} />}
        </div>
      )}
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
