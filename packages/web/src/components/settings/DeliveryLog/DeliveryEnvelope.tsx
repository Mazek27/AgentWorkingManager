import { useWebhookDelivery } from '@/api/queries';
import { mutedText } from '@/lib/ui';

export function DeliveryEnvelope({ id }: { id: string }) {
  const detail = useWebhookDelivery(id);
  if (detail.isPending) return <p className={`text-xs ${mutedText}`}>Loading...</p>;
  if (detail.error) return <p className="text-xs text-red-text">{detail.error.message}</p>;
  return (
    <pre className="max-h-72 overflow-auto rounded-ctl bg-bg p-2 text-xs">{JSON.stringify(detail.data.envelope, null, 2)}</pre>
  );
}
