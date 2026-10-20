import type { DeliveryStatus, Webhook } from '@awm/shared';
import { DELIVERY_STATUSES } from '@awm/shared';
import { useState } from 'react';
import { useRetryDelivery, useWebhookDeliveries } from '@/api/queries';
import { MutationError } from '@/components/common/MutationError';
import { Select, type SelectOption } from '@/components/ui/Select';
import { useTick } from '@/hooks/useTick';
import { DeliveryRow } from './DeliveryRow';

const STATUS_OPTIONS: ReadonlyArray<SelectOption<DeliveryStatus | ''>> = [
  { value: '', label: 'All statuses' },
  ...DELIVERY_STATUSES.map((s) => ({ value: s, label: s })),
];

/** Last 50 deliveries of a webhook (CONTRACT "Webhooks"): status filter, Retry on failed, envelope on click. */
export function DeliveryLog({ projectId, webhook }: { projectId: string; webhook: Webhook }) {
  const [status, setStatus] = useState<DeliveryStatus | ''>('');
  const [openId, setOpenId] = useState<string | null>(null);
  const deliveries = useWebhookDeliveries(webhook.id, status);
  const retry = useRetryDelivery(projectId);
  const now = useTick(30_000);

  return (
    <div className="mt-3 space-y-2">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-xs text-muted">Newest first, kept 7 days (max 200). Click a row for the payload.</p>
        {/* Full width as before: the old `w-auto` override never won against `w-full`. */}
        <Select
          aria-label="Filter deliveries by status"
          value={status}
          onValueChange={setStatus}
          options={STATUS_OPTIONS}
        />
      </div>
      <MutationError error={retry.error} />
      {deliveries.isPending && <p className="text-sm text-muted">Loading...</p>}
      <MutationError error={deliveries.error} />
      {deliveries.data && deliveries.data.length === 0 && (
        <p className="text-sm text-muted">No deliveries{status ? ` with status ${status}` : ' yet'}.</p>
      )}
      {deliveries.data && deliveries.data.length > 0 && (
        <div className="overflow-x-auto">
          <table className="w-full text-left text-xs">
            <thead className="text-muted">
              <tr>
                <th className="py-1 pr-2 font-medium">When</th>
                <th className="py-1 pr-2 font-medium">Event</th>
                <th className="py-1 pr-2 font-medium">Status</th>
                <th className="py-1 pr-2 font-medium">Tries</th>
                <th className="py-1 pr-2 font-medium">HTTP</th>
                <th className="py-1 pr-2 font-medium">Time</th>
                <th className="py-1 pr-2 font-medium">Result</th>
                <th className="py-1" />
              </tr>
            </thead>
            <tbody>
              {deliveries.data.map((d) => (
                <DeliveryRow
                  key={d.id}
                  delivery={d}
                  now={now}
                  open={openId === d.id}
                  onToggle={() => setOpenId(openId === d.id ? null : d.id)}
                  canRetry={webhook.enabled || d.event === 'ping'}
                  retrying={retry.isPending}
                  onRetry={() => retry.mutate({ id: d.id, webhookId: webhook.id })}
                />
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
