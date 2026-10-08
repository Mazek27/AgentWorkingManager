import { useState } from 'react';
import type { Webhook, WebhookDelivery } from '@awm/shared';
import { useDeleteWebhook, useTestWebhook, useUpdateWebhook } from '@/api/queries';
import { useTick } from '@/hooks/useTick';
import { btn, btnDanger, mutedText } from '@/lib/ui';
import { FORMAT_LABELS, WEBHOOK_STATUS_TONES, webhookMetaLine, webhookStatus, webhookStatusLabel } from '@/lib/webhooks';
import { ConfirmDialog } from '@/components/common/ConfirmDialog';
import { DeliveryLog } from '@/components/settings/DeliveryLog';
import { Chip } from '@/components/ui/Chip';
import { RecentDeliveries } from './RecentDeliveries';

function testResultText(d: WebhookDelivery): string {
  if (d.status === 'success') return `Test delivered (HTTP ${d.responseStatus ?? '?'}, ${d.durationMs ?? 0} ms).`;
  if (d.status === 'failed') return `Test failed: ${d.error ?? 'unknown error'}${d.responseStatus ? ` (HTTP ${d.responseStatus})` : ''}.`;
  return 'Test queued; the result will appear in the delivery log.';
}

/**
 * One webhook of the Webhooks section (radius 10px sub-card; red border when the server disabled it): name ·
 * format tag · status chip, the Enabled checkbox (or Re-enable), the masked URL, the events / last-delivery
 * line, Send test · Deliveries · Edit · Delete, and the recent deliveries of a disabled webhook.
 */
export function WebhookCard({ projectId, webhook, onEdit }: { projectId: string; webhook: Webhook; onEdit: () => void }) {
  const status = webhookStatus(webhook);
  const [logOpen, setLogOpen] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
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
    <li className={`flex flex-col gap-2.5 rounded-board border bg-surface p-3.5 ${status === 'disabled' ? 'border-red-border' : 'border-line'}`}>
      <div className="flex flex-wrap items-center justify-between gap-2.5">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <h3 className="font-semibold">{webhook.name}</h3>
          <span className="rounded-key bg-chip px-1.5 py-px text-xs text-fg-body" title={FORMAT_LABELS[webhook.format]}>
            {webhook.format}
          </span>
          <Chip tone={WEBHOOK_STATUS_TONES[status]} semantic title={webhook.disabledReason ?? undefined}>
            {webhookStatusLabel(webhook)}
          </Chip>
        </div>
        {status === 'disabled' ? (
          <button
            type="button"
            className={btnDanger}
            disabled={update.isPending}
            title="Check the recent deliveries and fix the target first; re-enabling resets the failure counter"
            onClick={() => update.mutate({ id: webhook.id, patch: { enabled: true } })}
          >
            {update.isPending ? 'Enabling...' : 'Re-enable'}
          </button>
        ) : (
          <label className="inline-flex items-center gap-1.5 text-[13px]" title="Enabled webhooks receive new events">
            <input
              type="checkbox"
              className="size-4"
              checked={webhook.enabled}
              disabled={update.isPending}
              onChange={(e) => update.mutate({ id: webhook.id, patch: { enabled: e.target.checked } })}
            />
            Enabled
          </label>
        )}
      </div>
      <p className={`break-all font-mono text-xs ${mutedText}`} title={`Host: ${webhook.urlHost}`}>
        {webhook.urlDisplay}
      </p>
      <p className="text-[13px] text-fg-body" title={webhook.events.join('\n')}>
        {webhookMetaLine(webhook, now)}
        {extras.length > 0 && ` · ${extras.join(' · ')}`}
      </p>
      <div className="flex flex-wrap gap-2">
        <button type="button" className={btn} disabled={test.isPending} onClick={() => test.mutate(webhook.id)}>
          {test.isPending ? 'Sending...' : 'Send test'}
        </button>
        <button type="button" className={btn} aria-expanded={logOpen} onClick={() => setLogOpen((o) => !o)}>
          {logOpen ? 'Hide deliveries' : 'Deliveries'}
        </button>
        <button type="button" className={btn} onClick={onEdit}>
          Edit
        </button>
        <button
          type="button"
          className={btnDanger}
          onClick={() => {
            del.reset();
            setConfirmDelete(true);
          }}
        >
          Delete
        </button>
      </div>
      {(test.data || test.error) && (
        <p role="status" className={`text-[13px] ${test.error || test.data?.status === 'failed' ? 'text-red-text' : 'text-green-text'}`}>
          {test.error ? test.error.message : test.data ? testResultText(test.data) : ''}
        </p>
      )}
      {update.error && (
        <p role="alert" className="text-[13px] text-red-text">
          {update.error.message}
        </p>
      )}
      {status === 'disabled' && !logOpen && <RecentDeliveries webhook={webhook} now={now} />}
      {logOpen && <DeliveryLog projectId={projectId} webhook={webhook} />}
      <ConfirmDialog
        open={confirmDelete}
        title="Delete webhook?"
        confirmLabel="Delete"
        pending={del.isPending}
        error={del.error}
        onCancel={() => setConfirmDelete(false)}
        onConfirm={() => del.mutate(webhook.id, { onSuccess: () => setConfirmDelete(false) })}
      >
        "{webhook.name}" stops receiving events and its delivery log is removed.
      </ConfirmDialog>
    </li>
  );
}
