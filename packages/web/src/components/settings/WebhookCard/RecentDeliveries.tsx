import type { DeliveryStatus, Webhook } from '@awm/shared';
import { useWebhookDeliveries } from '@/api/queries';
import { deliveryOutcome } from '@/lib/projects/webhooks';
import { MutationError } from '@/components/common/MutationError';
import { RelativeTime } from '@/components/common/RelativeTime';
import { Eyebrow } from '@/components/ui/Eyebrow';
import { Tip } from '@/components/ui/Tooltip';

const STATUS_TEXT: Record<DeliveryStatus, { label: string; className: string }> = {
  failed: { label: 'Failed', className: 'font-semibold text-red-text' },
  success: { label: 'Delivered', className: 'text-green-text' },
  pending: { label: 'Pending', className: 'text-amber-text' },
  sending: { label: 'Sending', className: 'text-accent-text' },
};

const RECENT = 3;

/** The newest deliveries of a server-disabled webhook: why it was disabled, without opening the full log. */
export function RecentDeliveries({ webhook, now }: { webhook: Webhook; now: number }) {
  const deliveries = useWebhookDeliveries(webhook.id, '');
  const rows = (deliveries.data ?? []).slice(0, RECENT);
  return (
    <div className="flex flex-col gap-1.5 border-t border-divider pt-2.5 text-[13px]">
      <Eyebrow>Recent deliveries</Eyebrow>
      {deliveries.isPending && <p className="text-xs text-muted">Loading...</p>}
      <MutationError error={deliveries.error} size="xs" />
      {deliveries.data && rows.length === 0 && <p className="text-xs text-muted">No deliveries kept.</p>}
      {rows.length > 0 && (
        <div className="overflow-x-auto">
          <div className="grid min-w-[420px] grid-cols-[70px_150px_minmax(0,1fr)_80px] gap-x-3 gap-y-1.5">
            {rows.map((d) => (
              <div key={d.id} className="contents">
                <span className={STATUS_TEXT[d.status].className}>{STATUS_TEXT[d.status].label}</span>
                <Tip content={d.event}>
                  <span className="truncate font-mono text-xs leading-[1.5]">{d.event}</span>
                </Tip>
                <Tip content={deliveryOutcome(d)}>
                  <span className="truncate text-muted">{deliveryOutcome(d)}</span>
                </Tip>
                <RelativeTime iso={d.lastAttemptAt ?? d.createdAt} now={now} className="text-right text-muted" />
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}
