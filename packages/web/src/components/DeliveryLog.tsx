import { Fragment, useState } from 'react';
import { DELIVERY_STATUSES } from '@awm/shared';
import type { DeliveryStatus, Webhook, WebhookDelivery } from '@awm/shared';
import { useRetryDelivery, useWebhookDeliveries, useWebhookDelivery } from '../api/queries';
import { useTick } from '../hooks/useTick';
import { timeAgo } from '../lib/format';
import { DELIVERY_STATUS_CLASSES } from '../lib/webhooks';
import { btn, input, mutedText } from '../lib/ui';

export function DeliveryStatusChip({ status }: { status: DeliveryStatus }) {
  return <span className={`whitespace-nowrap rounded px-1.5 py-0.5 text-xs font-medium ${DELIVERY_STATUS_CLASSES[status]}`}>{status}</span>;
}

function Envelope({ id }: { id: string }) {
  const detail = useWebhookDelivery(id);
  if (detail.isPending) return <p className={`text-xs ${mutedText}`}>Loading...</p>;
  if (detail.error) return <p className="text-xs text-red-600 dark:text-red-400">{detail.error.message}</p>;
  return (
    <pre className="max-h-72 overflow-auto rounded bg-slate-100 p-2 text-xs dark:bg-zinc-950">{JSON.stringify(detail.data.envelope, null, 2)}</pre>
  );
}

function outcome(d: WebhookDelivery): string {
  const parts = [d.error, d.responseSnippet ? `"${d.responseSnippet.slice(0, 120)}"` : null].filter(Boolean);
  return parts.join(' · ');
}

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
        <p className={`text-xs ${mutedText}`}>Newest first, kept 7 days (max 200). Click a row for the payload.</p>
        <select
          className={`${input} w-auto`}
          aria-label="Filter deliveries by status"
          value={status}
          onChange={(e) => setStatus(e.target.value as DeliveryStatus | '')}
        >
          <option value="">All statuses</option>
          {DELIVERY_STATUSES.map((s) => (
            <option key={s} value={s}>
              {s}
            </option>
          ))}
        </select>
      </div>
      {retry.error && <p role="alert" className="text-sm text-red-600 dark:text-red-400">{retry.error.message}</p>}
      {deliveries.isPending && <p className={`text-sm ${mutedText}`}>Loading...</p>}
      {deliveries.error && <p className="text-sm text-red-600 dark:text-red-400">{deliveries.error.message}</p>}
      {deliveries.data && deliveries.data.length === 0 && <p className={`text-sm ${mutedText}`}>No deliveries{status ? ` with status ${status}` : ' yet'}.</p>}
      {deliveries.data && deliveries.data.length > 0 && (
        <div className="overflow-x-auto">
          <table className="w-full text-left text-xs">
            <thead className={mutedText}>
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
                <Fragment key={d.id}>
                  <tr
                    className="cursor-pointer border-t border-slate-100 align-top hover:bg-slate-50 dark:border-zinc-800 dark:hover:bg-zinc-800/50"
                    onClick={() => setOpenId(openId === d.id ? null : d.id)}
                  >
                    <td className="whitespace-nowrap py-1 pr-2" title={d.createdAt}>
                      {timeAgo(d.lastAttemptAt ?? d.createdAt, now)}
                    </td>
                    <td className="py-1 pr-2 font-mono">{d.event}</td>
                    <td className="py-1 pr-2">
                      <DeliveryStatusChip status={d.status} />
                    </td>
                    <td className="py-1 pr-2">{d.attempts}</td>
                    <td className="py-1 pr-2">{d.responseStatus ?? '-'}</td>
                    <td className="whitespace-nowrap py-1 pr-2">{d.durationMs !== null ? `${d.durationMs} ms` : '-'}</td>
                    <td className="max-w-xs break-words py-1 pr-2">
                      {outcome(d)}
                      {d.status === 'pending' && d.nextAttemptAt && (
                        <span className={mutedText}>
                          {outcome(d) ? ' · ' : ''}next try {new Date(d.nextAttemptAt).toLocaleTimeString()}
                        </span>
                      )}
                    </td>
                    <td className="py-1 text-right">
                      {d.status === 'failed' && (
                        <button
                          type="button"
                          className={`${btn} px-2 py-0.5 text-xs`}
                          disabled={retry.isPending || (!webhook.enabled && d.event !== 'ping')}
                          title={!webhook.enabled && d.event !== 'ping' ? 'Enable the webhook to retry' : 'Send again'}
                          onClick={(e) => {
                            e.stopPropagation();
                            retry.mutate({ id: d.id, webhookId: webhook.id });
                          }}
                        >
                          Retry
                        </button>
                      )}
                    </td>
                  </tr>
                  {openId === d.id && (
                    <tr>
                      <td colSpan={8} className="pb-2">
                        <Envelope id={d.id} />
                      </td>
                    </tr>
                  )}
                </Fragment>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
