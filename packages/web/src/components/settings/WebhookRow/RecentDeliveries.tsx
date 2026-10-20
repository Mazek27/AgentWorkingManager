import type { Webhook, WebhookDelivery } from '@awm/shared';
import { useWebhookDeliveries } from '@/api/queries';
import { MutationError } from '@/components/common/MutationError';
import { RelativeTime } from '@/components/common/RelativeTime';
import { Badge } from '@/components/ui/Badge';
import { Tip } from '@/components/ui/Tooltip';
import { deliveryOutcome } from '@/lib/projects/webhooks';
import { cn } from '@/lib/utils';

const RECENT = 3;

/** `200`, or the delivery status word (`failed`, `pending`) while there is no HTTP response. */
const resultText = (d: WebhookDelivery) => (d.responseStatus !== null ? String(d.responseStatus) : d.status);

/** A 5xx response, or a failure without any response (connection error): red text. */
const isServerFailure = (d: WebhookDelivery) =>
  d.responseStatus !== null ? d.responseStatus >= 500 : d.status === 'failed';

/**
 * The newest deliveries of a failing or server-disabled webhook as compact inline rows
 * (`#a1b2 · 200 · 2m ago`; red for 5xx): why it fails, without opening the full log.
 */
export function RecentDeliveries({ webhook, now }: { webhook: Webhook; now: number }) {
  const deliveries = useWebhookDeliveries(webhook.id, '');
  const rows = (deliveries.data ?? []).slice(0, RECENT);
  return (
    <div
      aria-label="Recent deliveries"
      role="group"
      className="mb-1.5 mt-1 flex flex-col gap-1 rounded-lg bg-bg px-3.5 py-1.5 text-xs"
    >
      {deliveries.isPending && <p className="text-muted">Loading...</p>}
      <MutationError error={deliveries.error} size="xs" />
      {deliveries.data && rows.length === 0 && <p className="text-muted">No deliveries kept.</p>}
      {rows.map((d) => (
        <div key={d.id} className="flex min-w-0 items-center gap-2">
          <Badge tone="neutral" ring mono>{`#${d.id.slice(0, 4)}`}</Badge>
          <Tip content={deliveryOutcome(d)}>
            <span
              className={cn(
                'flex min-w-0 items-baseline gap-1 font-mono',
                isServerFailure(d) ? 'text-red-text' : 'text-muted',
              )}
            >
              <span>{resultText(d)}</span>
              <span aria-hidden="true">·</span>
              <RelativeTime iso={d.lastAttemptAt ?? d.createdAt} now={now} format="short" />
            </span>
          </Tip>
        </div>
      ))}
    </div>
  );
}
