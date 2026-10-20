import type { Webhook } from '@awm/shared';
import { useWebhooks } from '@/api/queries';
import { EntityListSection } from '@/components/common/EntityListSection';
import { WebhookForm } from '@/components/settings/WebhookForm';
import { WebhookRow } from '@/components/settings/WebhookRow';
import { countLabel } from '@/lib/format';

/**
 * "Webhooks" section of the Settings tab (CONTRACT "Webhooks"): a hairline list, one `WebhookRow` per webhook
 * (the count sits in the heading); "Add webhook" and Edit open the `WebhookForm` dialog. The list refreshes live
 * via `webhook.changed`.
 */
export function WebhooksSection({ projectId }: { projectId: string }) {
  const webhooks = useWebhooks(projectId);
  const count = webhooks.data?.length;
  return (
    <EntityListSection<Webhook>
      id="webhooks"
      title={
        <>
          Webhooks
          {count !== undefined && (
            <span className="ml-2.5 font-mono text-xs font-normal text-muted">{countLabel(count, 'hook')}</span>
          )}
        </>
      }
      newLabel="Add webhook"
      newVariant="primary"
      query={webhooks}
      loadErrorTitle="Could not load webhooks"
      emptyText="No webhooks yet. Get a Slack, Discord or ntfy message when an agent finishes, gets blocked or asks you something."
      renderList={(items, edit) => (
        <ul className="flex flex-col">
          {items.map((w) => (
            <WebhookRow key={w.id} projectId={projectId} webhook={w} onEdit={() => edit(w)} />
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
