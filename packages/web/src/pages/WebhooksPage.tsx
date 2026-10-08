import { useState } from 'react';
import { Link, useParams } from 'react-router';
import type { Webhook, WebhookDelivery } from '@awm/shared';
import { useDeleteWebhook, useProject, useTestWebhook, useUpdateWebhook, useWebhooks } from '../api/queries';
import { ConfirmDialog } from '../components/ConfirmDialog';
import { DeliveryLog, DeliveryStatusChip } from '../components/DeliveryLog';
import { EmptyState, Loading } from '../components/EmptyState';
import { Modal } from '../components/Modal';
import { WebhookForm } from '../components/WebhookForm';
import { useTick } from '../hooks/useTick';
import { timeAgo } from '../lib/format';
import { FORMAT_LABELS } from '../lib/webhooks';
import { btn, btnDanger, btnPrimary, card, mutedText } from '../lib/ui';

function testResultText(d: WebhookDelivery): string {
  if (d.status === 'success') return `Test delivered (HTTP ${d.responseStatus ?? '?'}, ${d.durationMs ?? 0} ms).`;
  if (d.status === 'failed') return `Test failed: ${d.error ?? 'unknown error'}${d.responseStatus ? ` (HTTP ${d.responseStatus})` : ''}.`;
  return 'Test queued; the result will appear in the delivery log.';
}

function WebhookRow({ projectId, webhook, onEdit }: { projectId: string; webhook: Webhook; onEdit: () => void }) {
  const [logOpen, setLogOpen] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const update = useUpdateWebhook(projectId);
  const del = useDeleteWebhook(projectId);
  const test = useTestWebhook(projectId);
  const now = useTick(30_000);
  const last = webhook.lastDelivery;

  return (
    <li className={`${card} p-3`}>
      {!webhook.enabled && webhook.disabledReason && (
        <div className="mb-3 flex flex-wrap items-center justify-between gap-2 rounded-md border border-red-300 bg-red-50 px-3 py-2 text-sm text-red-800 dark:border-red-900 dark:bg-red-950 dark:text-red-300">
          <span>Disabled: {webhook.disabledReason}. Check the delivery log, fix the target, then re-enable.</span>
          <button type="button" className={btn} disabled={update.isPending} onClick={() => update.mutate({ id: webhook.id, patch: { enabled: true } })}>
            Re-enable
          </button>
        </div>
      )}
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <h2 className="font-semibold">{webhook.name}</h2>
            <span className="rounded bg-slate-100 px-1.5 py-0.5 text-xs text-slate-700 dark:bg-zinc-800 dark:text-zinc-300" title={FORMAT_LABELS[webhook.format]}>
              {webhook.format}
            </span>
            {!webhook.enabled && !webhook.disabledReason && (
              <span className="rounded bg-slate-200 px-1.5 py-0.5 text-xs text-slate-600 dark:bg-zinc-700 dark:text-zinc-300">off</span>
            )}
          </div>
          <p className={`break-all font-mono text-xs ${mutedText}`}>{webhook.urlDisplay}</p>
          <p className={`text-xs ${mutedText}`} title={webhook.events.join('\n')}>
            {webhook.events.length} event{webhook.events.length === 1 ? '' : 's'}
            {webhook.toStatuses && ` · status to ${webhook.toStatuses.join(' / ')}`}
            {webhook.hasSecret && ' · signed'}
            {webhook.headerNames.length > 0 && ` · headers: ${webhook.headerNames.join(', ')}`}
            {webhook.consecutiveFailures > 0 && webhook.enabled && ` · ${webhook.consecutiveFailures} failed in a row`}
          </p>
          <p className="flex flex-wrap items-center gap-2 text-xs">
            <span className={mutedText}>Last delivery:</span>
            {last ? (
              <>
                <DeliveryStatusChip status={last.status} />
                {last.responseStatus !== null && <span>HTTP {last.responseStatus}</span>}
                <span className={mutedText}>{timeAgo(last.at, now)}</span>
              </>
            ) : (
              <span className={mutedText}>none yet</span>
            )}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <label className="inline-flex items-center gap-1.5 text-sm" title="Enabled webhooks receive new events">
            <input
              type="checkbox"
              checked={webhook.enabled}
              disabled={update.isPending}
              onChange={(e) => update.mutate({ id: webhook.id, patch: { enabled: e.target.checked } })}
            />
            Enabled
          </label>
          <button type="button" className={btn} disabled={test.isPending} onClick={() => test.mutate(webhook.id)}>
            {test.isPending ? 'Sending...' : 'Send test'}
          </button>
          <button type="button" className={btn} onClick={onEdit}>
            Edit
          </button>
          <button type="button" className={btn} aria-expanded={logOpen} onClick={() => setLogOpen((o) => !o)}>
            {logOpen ? 'Hide log' : 'Deliveries'}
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
      </div>
      {(test.data || test.error) && (
        <p
          role="status"
          className={`mt-2 text-sm ${test.error || test.data?.status === 'failed' ? 'text-red-600 dark:text-red-400' : 'text-emerald-700 dark:text-emerald-400'}`}
        >
          {test.error ? test.error.message : test.data ? testResultText(test.data) : ''}
        </p>
      )}
      {update.error && <p role="alert" className="mt-2 text-sm text-red-600 dark:text-red-400">{update.error.message}</p>}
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

/** Outgoing webhooks of a project (CONTRACT "Webhooks"): list, form, test, delivery log. */
export function WebhooksPage() {
  const { projectId = '' } = useParams();
  const project = useProject(projectId);
  const webhooks = useWebhooks(projectId);
  const [form, setForm] = useState<{ webhook?: Webhook } | null>(null);

  return (
    <div>
      <div className="mb-4 flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <Link to={`/projects/${projectId}`} className={`text-sm hover:underline ${mutedText}`}>
            ← {project.data?.name ?? 'Project'}
          </Link>
          <h1 className="text-xl font-semibold">Webhooks</h1>
          <p className={`max-w-2xl text-xs ${mutedText}`}>
            POST selected activity (status changes, questions, notes...) to Slack, Discord, ntfy or any HTTP endpoint. Failed deliveries are
            retried 6 times with backoff; 10 failed deliveries in a row disable the webhook. URLs, secrets and header values are write-only.
          </p>
        </div>
        <button type="button" className={btnPrimary} onClick={() => setForm({})}>
          Add webhook
        </button>
      </div>

      {webhooks.isPending && <Loading />}
      {webhooks.error && (
        <EmptyState title="Could not load webhooks" description={webhooks.error.message}>
          <Link to={`/projects/${projectId}`} className={btn}>
            Back to the project
          </Link>
        </EmptyState>
      )}
      {webhooks.data && webhooks.data.length === 0 && (
        <EmptyState title="No webhooks yet" description="Get a Slack, Discord or ntfy message when an agent finishes, gets blocked or asks you something.">
          <button type="button" className={btnPrimary} onClick={() => setForm({})}>
            Add webhook
          </button>
        </EmptyState>
      )}
      {webhooks.data && webhooks.data.length > 0 && (
        <ul className="space-y-3">
          {webhooks.data.map((w) => (
            <WebhookRow key={w.id} projectId={projectId} webhook={w} onEdit={() => setForm({ webhook: w })} />
          ))}
        </ul>
      )}

      <Modal open={form !== null} onClose={() => setForm(null)} title={form?.webhook ? `Edit webhook "${form.webhook.name}"` : 'Add webhook'} wide>
        {form !== null && <WebhookForm key={form.webhook?.id ?? 'new'} projectId={projectId} {...(form.webhook ? { webhook: form.webhook } : {})} onDone={() => setForm(null)} />}
      </Modal>
    </div>
  );
}
