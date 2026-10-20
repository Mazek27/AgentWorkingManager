import type { Project } from '@awm/shared';
import { useDigestNotice, useDigestSettings, useDismissDigestNotice, useServerFeatures } from '@/api/queries';
import { Loading } from '@/components/common/Loading';
import { MutationError } from '@/components/common/MutationError';
import { SectionCard } from '@/components/common/SectionCard';
import { DigestModal } from '@/components/settings/DigestModal';
import { DigestSummaryRow } from '@/components/settings/DigestSummaryRow';
import { Badge } from '@/components/ui/Badge';
import { Button } from '@/components/ui/Button';
import { useDisclosure } from '@/hooks/useDisclosure';
import { digestFormKey } from '@/lib/activity/digest';
import { DigestForm } from './DigestForm';

/**
 * "Project digest" section of the Settings tab (CONTRACT "Project digest"): "Get digest" opens the on-demand report
 * (range, Markdown preview, Copy, Download); the form schedules it as a `project.digest` delivery to one of the
 * project's webhooks (cron + time zone + webhook; no schedule = off), with "Send now" for a test. When the schedule
 * disappears together with its webhook (deleting a webhook removes it), a notice kept by the server says so until
 * it is dismissed or the schedule is saved again.
 */
export function DigestSection({ project, defaultEditing = false }: { project: Project; defaultEditing?: boolean }) {
  const settings = useDigestSettings(project.id);
  const noticeQuery = useDigestNotice(project.id);
  const dismiss = useDismissDigestNotice(project.id);
  const dialog = useDisclosure();
  const edit = useDisclosure(defaultEditing);
  const features = useServerFeatures();
  const notice = noticeQuery.data ?? null;
  return (
    <SectionCard
      id="digest"
      title={
        <>
          Project digest
          {settings.data != null && settings.data.nextRunAt !== null && (
            <Badge tone="green" semantic dot="green" className="ml-2.5 align-text-bottom">
              enabled
            </Badge>
          )}
        </>
      }
      intro="A report of what was closed and opened, what is blocked, which questions are open, which tasks wait for review, are orphaned or overdue and what each agent did. Download it here or send it on a schedule through a webhook (Slack, Discord, ntfy or JSON)."
      action={<Button onClick={dialog.onOpen}>Get digest</Button>}
    >
      {settings.data && settings.data.nextRunAt === null && settings.data.consecutiveFailures > 0 && (
        <p role="status" className="rounded-ctl bg-amber-chip px-3 py-2 text-[13px] text-amber-text">
          The digest was turned off after {settings.data.consecutiveFailures} failed runs in a row
          {settings.data.lastError ? `: ${settings.data.lastError}` : ''}. Save the schedule again to turn it back on.
        </p>
      )}
      {notice && settings.data === null && (
        <div
          role="status"
          className="flex items-center justify-between gap-3 rounded-ctl bg-amber-chip px-3 py-2 text-[13px] text-amber-text"
        >
          <p>The digest was turned off because its webhook &quot;{notice.webhookName}&quot; was deleted.</p>
          <Button onClick={() => dismiss.mutate()} disabled={dismiss.isPending}>
            Dismiss
          </Button>
        </div>
      )}
      {settings.isPending ? (
        <Loading />
      ) : (
        <>
          {settings.data && (
            <DigestSummaryRow
              projectId={project.id}
              settings={settings.data}
              editing={edit.open}
              onToggleEdit={edit.toggle}
            />
          )}
          {/* The cron form hides behind "Edit" once a schedule exists. Remounted when the saved cron / zone / webhook
              change (also from another tab), not on run bookkeeping. */}
          {(!settings.data || edit.open) && (
            <DigestForm key={digestFormKey(settings.data)} projectId={project.id} settings={settings.data ?? null} />
          )}
        </>
      )}
      {features.email && (
        <p className="text-xs text-muted">
          "Send now" also emails the users who opted in to the project digest (notification settings, email column).
        </p>
      )}
      <MutationError error={settings.error} />
      <DigestModal projectId={project.id} projectName={project.name} {...dialog.dialogProps} />
    </SectionCard>
  );
}
