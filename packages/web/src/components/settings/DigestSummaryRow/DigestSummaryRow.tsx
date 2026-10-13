import type { ProjectDigestSettings } from '@awm/shared';
import { useSendDigest } from '@/api/queries';
import { describeCron } from '@/lib/projects/schedules';
import { MutationError } from '@/components/common/MutationError';
import { Button } from '@/components/ui/Button';

/**
 * One wrapping row of the saved digest: schedule (plain words), the webhook that receives it, "Edit" (opens the cron
 * form) and "Send test" (queues a digest of the last 7 days to that webhook).
 */
export function DigestSummaryRow({
  projectId,
  settings,
  editing,
  onToggleEdit,
}: {
  projectId: string;
  settings: ProjectDigestSettings;
  editing: boolean;
  onToggleEdit(): void;
}) {
  const send = useSendDigest(projectId);
  return (
    <div className="flex flex-col gap-2" aria-label="Digest summary" role="group">
      <div className="flex flex-wrap items-center gap-3">
        <span className="text-xs text-muted">Schedule</span>
        <span className="text-[13px] text-fg">{describeCron(settings.cron)}</span>
        <span className="text-xs text-muted">Webhook</span>
        <span className="text-[13px] text-fg">{settings.webhookName}</span>
        <span className="flex-1" />
        {send.isSuccess && <span className="text-xs text-muted">Queued; see the webhook&apos;s delivery log.</span>}
        <Button size="xs" aria-expanded={editing} onClick={onToggleEdit}>
          {editing ? 'Close' : 'Edit'}
        </Button>
        <Button size="xs" disabled={send.isPending} onClick={() => send.mutate({ webhookId: settings.webhookId })}>
          {send.isPending ? 'Sending...' : 'Send test'}
        </Button>
      </div>
      <MutationError error={send.error} />
    </div>
  );
}
