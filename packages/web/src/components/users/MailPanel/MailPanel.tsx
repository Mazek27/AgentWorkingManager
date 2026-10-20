import type { MailDelivery, MailDeliveryStatus } from '@awm/shared';
import { useState } from 'react';
import { useMailDeliveries, useMailStatus, useRetryMailDelivery } from '@/api/queries';
import { MutationError } from '@/components/common/MutationError';
import { RelativeTime } from '@/components/common/RelativeTime';
import { SectionCard } from '@/components/common/SectionCard';
import { Badge } from '@/components/ui/Badge';
import { Button } from '@/components/ui/Button';
import type { BadgeTone } from '@/lib/common/tones';

const STATUS_TONE: Record<MailDeliveryStatus, BadgeTone> = { pending: 'neutral', sent: 'green', failed: 'red' };

/** Admin-only outbox view in a collapsible section (closed by default): SMTP status line and the recent deliveries, with Retry on failed rows. */
export function MailPanel({ now, defaultOpen = false }: { now: number; defaultOpen?: boolean }) {
  const [open, setOpen] = useState(defaultOpen);
  const status = useMailStatus();
  const deliveries = useMailDeliveries();
  const retry = useRetryMailDelivery();
  const s = status.data;
  const rows: MailDelivery[] = deliveries.data?.deliveries ?? [];
  return (
    <SectionCard
      title="Email"
      action={
        <Button size="xs" aria-expanded={open} aria-controls="mail-panel-body" onClick={() => setOpen((v) => !v)}>
          {open ? 'Hide' : 'Show'}
        </Button>
      }
    >
      {open && (
        <div id="mail-panel-body" className="flex flex-col gap-3">
          {s &&
            (s.enabled ? (
              <p className="text-sm text-muted">
                Email on: {s.host}:{s.port}, from {s.from}, {s.pending} pending, {s.failedLast24h} failed in 24 h
              </p>
            ) : (
              <p className="text-sm text-muted">Email is off: set AWM_SMTP_URL</p>
            ))}
          <MutationError
            error={status.error ?? deliveries.error ?? retry.error}
            conflict="Only a failed delivery can be retried."
          />
          {rows.length > 0 && (
            <ul aria-label="Recent deliveries" className="flex flex-col">
              {rows.map((d) => (
                <li
                  key={d.id}
                  className="flex flex-wrap items-center gap-x-3 gap-y-1 border-t border-line py-2 text-sm first:border-t-0"
                >
                  <span className="flex min-w-0 basis-full flex-col sm:basis-auto sm:flex-1">
                    <span className="truncate">{d.subject}</span>
                    {/* A `message` to an address that is not a user has no user name: the address only. */}
                    <span className="truncate text-xs text-muted">
                      {d.userName ? `${d.userName} · ${d.toEmail}` : d.toEmail}
                    </span>
                  </span>
                  <Badge>{d.kind}</Badge>
                  <Badge tone={STATUS_TONE[d.status]} semantic tip={d.error}>
                    {d.status}
                  </Badge>
                  <span className="text-xs text-muted">
                    <RelativeTime iso={d.sentAt ?? d.createdAt} now={now} />
                  </span>
                  {d.status === 'failed' && (
                    <Button size="xs" disabled={retry.isPending} onClick={() => retry.mutate(d.id)}>
                      Retry
                    </Button>
                  )}
                </li>
              ))}
            </ul>
          )}
          {s?.enabled && deliveries.data && rows.length === 0 && (
            <p className="text-sm text-muted">No mail sent yet.</p>
          )}
        </div>
      )}
    </SectionCard>
  );
}
