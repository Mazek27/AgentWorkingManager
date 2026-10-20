import { useWebhookDelivery } from '@/api/queries';
import { MutationError } from '@/components/common/MutationError';

/** The JSON envelope of one delivery (expanded row of the log). */
export function DeliveryEnvelope({ id }: { id: string }) {
  const detail = useWebhookDelivery(id);
  if (detail.isPending) return <p className="text-xs text-muted">Loading...</p>;
  if (detail.error) return <MutationError error={detail.error} size="xs" />;
  return (
    <pre className="max-h-72 overflow-auto rounded-ctl bg-bg p-2 text-xs">
      {JSON.stringify(detail.data.envelope, null, 2)}
    </pre>
  );
}
