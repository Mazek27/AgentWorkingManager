import { useState } from 'react';
import type { Webhook } from '@awm/shared';
import { useWebhooks } from '@/api/queries';
import { btnPrimary, mutedText } from '@/lib/ui';
import { EmptyState } from '@/components/common/EmptyState';
import { Loading } from '@/components/common/Loading';
import { Modal } from '@/components/ui/Modal';
import { WebhookForm } from '@/components/settings/WebhookForm';
import { SettingsSection } from '@/components/common/SectionCard';
import { WebhookCard } from '@/components/settings/WebhookCard';

/**
 * "Webhooks" section of the Settings tab (CONTRACT "Webhooks"): one `WebhookCard` per webhook, "Add webhook"
 * and Edit open the `WebhookForm` modal. The list refreshes live via `webhook.changed`.
 */
export function WebhooksSection({ projectId }: { projectId: string }) {
  const webhooks = useWebhooks(projectId);
  const [form, setForm] = useState<{ webhook?: Webhook } | null>(null);

  return (
    <SettingsSection
      id="webhooks"
      title="Webhooks"
      action={
        <button type="button" className={btnPrimary} onClick={() => setForm({})}>
          Add webhook
        </button>
      }
      intro="POST selected activity (status changes, questions, notes...) to Slack, Discord, ntfy or any HTTP endpoint. Failed deliveries are retried 6 times with backoff; 10 failures in a row disable the webhook. URLs, secrets and header values are write-only."
    >
      {webhooks.isPending && <Loading />}
      {webhooks.error && <EmptyState title="Could not load webhooks" description={webhooks.error.message} />}
      {webhooks.data && webhooks.data.length === 0 && (
        <p className={`text-sm ${mutedText}`}>
          No webhooks yet. Get a Slack, Discord or ntfy message when an agent finishes, gets blocked or asks you something.
        </p>
      )}
      {webhooks.data && webhooks.data.length > 0 && (
        <ul className="flex flex-col gap-2.5">
          {webhooks.data.map((w) => (
            <WebhookCard key={w.id} projectId={projectId} webhook={w} onEdit={() => setForm({ webhook: w })} />
          ))}
        </ul>
      )}
      <Modal open={form !== null} onClose={() => setForm(null)} title={form?.webhook ? `Edit webhook "${form.webhook.name}"` : 'Add webhook'} wide>
        {form !== null && (
          <WebhookForm key={form.webhook?.id ?? 'new'} projectId={projectId} {...(form.webhook ? { webhook: form.webhook } : {})} onDone={() => setForm(null)} />
        )}
      </Modal>
    </SettingsSection>
  );
}
