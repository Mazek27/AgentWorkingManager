import type { WebhookDelivery } from '@awm/shared';
import { localClockTime } from '@/lib/format';
import { DELIVERY_STATUS_TONES } from '@/lib/projects/webhooks';
import { RelativeTime } from '@/components/common/RelativeTime';
import { Badge } from '@/components/ui/Badge';
import { Button } from '@/components/ui/Button';
import { Tip } from '@/components/ui/Tooltip';
import { DeliveryEnvelope } from './DeliveryEnvelope';

function outcome(d: WebhookDelivery): string {
  const parts = [d.error, d.responseSnippet ? `"${d.responseSnippet.slice(0, 120)}"` : null].filter(Boolean);
  return parts.join(' · ');
}

/** One delivery of the log (click toggles the envelope row below it); Retry on failed ones. */
export function DeliveryRow({
  delivery: d,
  now,
  open,
  onToggle,
  canRetry,
  retrying,
  onRetry,
}: {
  delivery: WebhookDelivery;
  now: number;
  open: boolean;
  onToggle: () => void;
  /** False while the webhook is disabled (only a `ping` can be retried then). */
  canRetry: boolean;
  retrying: boolean;
  onRetry: () => void;
}) {
  return (
    <>
      <tr className="cursor-pointer border-t border-divider align-top hover:bg-bg" onClick={onToggle}>
        <td className="whitespace-nowrap py-1 pr-2">
          <RelativeTime iso={d.lastAttemptAt ?? d.createdAt} now={now} />
        </td>
        <td className="py-1 pr-2 font-mono">{d.event}</td>
        <td className="py-1 pr-2">
          <Badge tone={DELIVERY_STATUS_TONES[d.status]} semantic>
            {d.status}
          </Badge>
        </td>
        <td className="py-1 pr-2">{d.attempts}</td>
        <td className="py-1 pr-2">{d.responseStatus ?? '-'}</td>
        <td className="whitespace-nowrap py-1 pr-2">{d.durationMs !== null ? `${d.durationMs} ms` : '-'}</td>
        <td className="max-w-xs break-words py-1 pr-2">
          {outcome(d)}
          {d.status === 'pending' && d.nextAttemptAt && (
            <span className="text-muted">
              {outcome(d) ? ' · ' : ''}next try {localClockTime(d.nextAttemptAt)}
            </span>
          )}
        </td>
        <td className="py-1 text-right">
          {d.status === 'failed' && (
            // Default size: the old `px-2 py-0.5 text-xs` override never won against the button classes (WCR-5).
            <Tip content={canRetry ? 'Send again' : 'Enable the webhook to retry'} wrap>
              <Button
                disabled={retrying || !canRetry}
                onClick={(e) => {
                  e.stopPropagation();
                  onRetry();
                }}
              >
                Retry
              </Button>
            </Tip>
          )}
        </td>
      </tr>
      {open && (
        <tr>
          <td colSpan={8} className="pb-2">
            <DeliveryEnvelope id={d.id} />
          </td>
        </tr>
      )}
    </>
  );
}
