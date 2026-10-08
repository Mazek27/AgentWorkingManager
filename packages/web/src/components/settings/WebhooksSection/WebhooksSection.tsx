import type { Webhook } from '@awm/shared';
import { useWebhooks } from '@/api/queries';
import { EntityListSection } from '@/components/common/EntityListSection';
import { WebhookCard } from '@/components/settings/WebhookCard';
import { WebhookForm } from '@/components/settings/WebhookForm';

/**
 * "Webhooks" section of the Settings tab (CONTRACT "Webhooks"): one `WebhookCard` per webhook, "Add webhook"
 * and Edit open the `WebhookForm` dialog. The list refreshes live via `webhook.changed`.
 */
export function WebhooksSection({ projectId }: { projectId: string }) {
  const webhooks = useWebhooks(projectId);
  return (
    <EntityListSection<Webhook>
      id="webhooks"
      title="Webhooks"
      intro="POST selected activity (status changes, questions, notes...) to Slack, Discord, ntfy or any HTTP endpoint. Failed deliveries are retried 6 times with backoff; 10 failures in a row disable the webhook. URLs, secrets and header values are write-only."
      newLabel="Add webhook"
      newVariant="primary"
      query={webhooks}
      loadErrorTitle="Could not load webhooks"
      emptyText="No webhooks yet. Get a Slack, Discord or ntfy message when an agent finishes, gets blocked or asks you something."
      renderList={(items, edit) => (
        <ul className="flex flex-col gap-2.5">
          {items.map((w) => (
            <WebhookCard key={w.id} projectId={projectId} webhook={w} onEdit={() => edit(w)} />
          ))}
        </ul>
      )}
      dialog={{
        title: (target) => (target === 'new' ? 'Add webhook' : `Edit webhook "${target.name}"`),
        wide: true,
        render: (webhook, done) => <WebhookForm projectId={projectId} webhook={webhook ?? undefined} onDone={done} />,
      }}
    />
  );
}
