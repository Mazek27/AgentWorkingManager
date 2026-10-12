import { useState } from 'react';
import type { Project, ProjectDigestSettings } from '@awm/shared';
import { useDigestSettings, useWebhooks } from '@/api/queries';
import { digestFormKey, digestOffNotice, shouldClearLastDigest } from '@/lib/activity/digest';
import { useDisclosure } from '@/hooks/useDisclosure';
import { Loading } from '@/components/common/Loading';
import { MutationError } from '@/components/common/MutationError';
import { SectionCard } from '@/components/common/SectionCard';
import { Button } from '@/components/ui/Button';
import { DigestModal } from '@/components/settings/DigestModal';
import { DigestForm } from './DigestForm';

/**
 * "Project digest" section of the Settings tab (CONTRACT "Project digest"): "Get digest" opens the on-demand report
 * (range, Markdown preview, Copy, Download); the form schedules it as a `project.digest` delivery to one of the
 * project's webhooks (cron + time zone + webhook; no schedule = off), with "Send now" for a test. When the schedule
 * disappears together with its webhook (deleting a webhook removes it), a notice says so.
 */
export function DigestSection({ project }: { project: Project }) {
  const settings = useDigestSettings(project.id);
  const webhooks = useWebhooks(project.id);
  const dialog = useDisclosure();
  const hooks = webhooks.data ?? [];
  // The last schedule this page saw: kept while it is gone with its webhook, dropped after a manual turn-off.
  const [last, setLast] = useState<ProjectDigestSettings | null>(null);
  if (settings.data && settings.data !== last) setLast(settings.data);
  else if (shouldClearLastDigest(last, settings.data, hooks, webhooks.isSuccess, webhooks.isFetching)) setLast(null);
  const notice = digestOffNotice(last, settings.data, hooks, webhooks.isSuccess);
  return (
    <SectionCard
      id="digest"
      title="Project digest"
      intro="A report of what was closed and opened, what is blocked, which questions are open, which tasks wait for review or are orphaned and what each agent did. Download it here or send it on a schedule through a webhook (Slack, Discord, ntfy or JSON)."
      action={<Button onClick={dialog.onOpen}>Get digest</Button>}
    >
      {settings.data && settings.data.nextRunAt === null && settings.data.consecutiveFailures > 0 && (
        <p role="status" className="rounded-ctl bg-amber-chip px-3 py-2 text-[13px] text-amber-text">
          The digest was turned off after {settings.data.consecutiveFailures} failed runs in a row
          {settings.data.lastError ? `: ${settings.data.lastError}` : ''}. Save the schedule again to turn it back on.
        </p>
      )}
      {notice && (
        <p role="status" className="rounded-ctl bg-amber-chip px-3 py-2 text-[13px] text-amber-text">
          {notice}
        </p>
      )}
      {settings.isPending ? (
        <Loading />
      ) : (
        // Remounted when the saved cron / zone / webhook change (also from another tab), not on run bookkeeping.
        <DigestForm key={digestFormKey(settings.data)} projectId={project.id} settings={settings.data ?? null} />
      )}
      <MutationError error={settings.error} />
      <DigestModal projectId={project.id} projectName={project.name} {...dialog.dialogProps} />
    </SectionCard>
  );
}
