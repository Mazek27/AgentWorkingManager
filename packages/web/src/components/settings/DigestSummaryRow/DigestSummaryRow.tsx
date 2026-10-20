import type { ProjectDigestSettings } from '@awm/shared';
import { useSendDigest } from '@/api/queries';
import { MutationError } from '@/components/common/MutationError';
import { Badge } from '@/components/ui/Badge';
import { Button } from '@/components/ui/Button';
import { describeCron } from '@/lib/projects/schedules';

/**
 * One wrapping row of the saved digest: schedule (plain words), the recipients (webhook and e-mail users), "Edit" (opens the cron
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
  const recipients = settings.recipients ?? [
    { kind: 'webhook' as const, id: settings.webhookId, name: settings.webhookName },
  ];
  return (
    <div className="flex flex-col gap-2" aria-label="Digest summary" role="group">
      <div className="flex flex-wrap items-center gap-3">
        <span className="text-xs text-muted">Schedule</span>
        <span className="text-[13px] text-fg">{describeCron(settings.cron)}</span>
        <span className="text-xs text-muted">Recipients</span>
        <ul aria-label="Digest recipients" className="m-0 flex list-none flex-wrap items-center gap-1.5 p-0">
          {recipients.map((r) => (
            <li key={`${r.kind}:${r.id}`}>
              <Badge tip={r.kind === 'webhook' ? 'Webhook' : 'Email'}>{r.name}</Badge>
            </li>
          ))}
        </ul>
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
