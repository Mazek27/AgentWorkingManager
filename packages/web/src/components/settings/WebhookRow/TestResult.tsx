import type { WebhookDelivery } from '@awm/shared';
import { cn } from '@/lib/utils';

function testResultText(d: WebhookDelivery): string {
  if (d.status === 'success') return `Test delivered (HTTP ${d.responseStatus ?? '?'}, ${d.durationMs ?? 0} ms).`;
  if (d.status === 'failed')
    return `Test failed: ${d.error ?? 'unknown error'}${d.responseStatus ? ` (HTTP ${d.responseStatus})` : ''}.`;
  return 'Test queued; the result will appear in the delivery log.';
}

/** Outcome line of "Send test" (green when delivered, red when failed or the request errored). */
export function TestResult({ result, error }: { result: WebhookDelivery | undefined; error: Error | null }) {
  if (!result && !error) return null;
  return (
    <p
      role="status"
      className={cn('text-[13px]', error || result?.status === 'failed' ? 'text-red-text' : 'text-green-text')}
    >
      {error ? error.message : result ? testResultText(result) : ''}
    </p>
  );
}
