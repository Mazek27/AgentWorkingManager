import { useState } from 'react';
import type { DeliveryStatus, Webhook, WebhookDelivery } from '@awm/shared';
import { useDeleteWebhook, useTestWebhook, useUpdateWebhook, useWebhookDeliveries } from '../../api/queries';
import { useTick } from '../../hooks/useTick';
import { timeAgo } from '../../lib/format';
import { btn, btnDanger, mutedText } from '../../lib/ui';
import { FORMAT_LABELS, WEBHOOK_STATUS_TONES, deliveryOutcome, webhookMetaLine, webhookStatus, webhookStatusLabel } from '../../lib/webhooks';
import { ConfirmDialog } from '../ConfirmDialog';
import { DeliveryLog } from '../DeliveryLog';
import { Chip, Eyebrow } from '../ui';

function testResultText(d: WebhookDelivery): string {
  if (d.status === 'success') return `Test delivered (HTTP ${d.responseStatus ?? '?'}, ${d.durationMs ?? 0} ms).`;
  if (d.status === 'failed') return `Test failed: ${d.error ?? 'unknown error'}${d.responseStatus ? ` (HTTP ${d.responseStatus})` : ''}.`;
  return 'Test queued; the result will appear in the delivery log.';
}

const STATUS_TEXT: Record<DeliveryStatus, { label: string; className: string }> = {
  failed: { label: 'Failed', className: 'font-semibold text-red-text' },
  success: { label: 'Delivered', className: 'text-green-text' },
  pending: { label: 'Pending', className: 'text-amber-text' },
  sending: { label: 'Sending', className: 'text-accent-text' },
};

const RECENT = 3;

/** The newest deliveries of a server-disabled webhook: why it was disabled, without opening the full log. */
function RecentDeliveries({ webhook, now }: { webhook: Webhook; now: number }) {
  const deliveries = useWebhookDeliveries(webhook.id, '');
  const rows = (deliveries.data ?? []).slice(0, RECENT);
  return (
    <div className="flex flex-col gap-1.5 border-t border-divider pt-2.5 text-[13px]">
      <Eyebrow>Recent deliveries</Eyebrow>
      {deliveries.isPending && <p className={`text-xs ${mutedText}`}>Loading...</p>}
      {deliveries.error && <p className="text-xs text-red-text">{deliveries.error.message}</p>}
      {deliveries.data && rows.length === 0 && <p className={`text-xs ${mutedText}`}>No deliveries kept.</p>}
      {rows.length > 0 && (
        <div className="overflow-x-auto">
          <div className="grid min-w-[420px] grid-cols-[70px_150px_minmax(0,1fr)_80px] gap-x-3 gap-y-1.5">
            {rows.map((d) => (
              <div key={d.id} className="contents">
                <span className={STATUS_TEXT[d.status].className}>{STATUS_TEXT[d.status].label}</span>
                <span className="truncate font-mono text-xs leading-[1.5]" title={d.event}>
                  {d.event}
                </span>
                <span className={`truncate ${mutedText}`} title={deliveryOutcome(d)}>
                  {deliveryOutcome(d)}
                </span>
                <span className={`text-right ${mutedText}`} title={d.lastAttemptAt ?? d.createdAt}>
                  {timeAgo(d.lastAttemptAt ?? d.createdAt, now)}
                </span>
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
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
