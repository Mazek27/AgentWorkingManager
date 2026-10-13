import { useState } from 'react';
import { Link } from 'react-router';
import type { MyNotificationSettings, NotificationSettings } from '@awm/shared';
import { useMe, useProjects } from '@/api/queries';
import { useDeleteProjectOverride, useNotificationSettings, useSaveNotificationSettings } from '@/api/queries';
import { Loading } from '@/components/common/Loading';
import { MutationError } from '@/components/common/MutationError';
import { PageHeader } from '@/components/common/PageHeader';
import { SectionCard } from '@/components/common/SectionCard';
import { BrowserNotificationSettings } from '@/components/notifications/BrowserNotificationSettings';
import { EmailAddressCard } from '@/components/notifications/EmailAddressCard';
import { NotificationGrid, useChannelAvailability } from '@/components/notifications/NotificationGrid';
import { Badge } from '@/components/ui/Badge';
import { Button } from '@/components/ui/Button';
import { sameSettings } from '@/lib/notifications/grid';
import { projectTabHref } from '@/lib/nav/nav';

/** The global grid: edits a draft, Save writes it, Reset puts the built-in defaults into the draft. */
function GlobalGrid({ settings }: { settings: MyNotificationSettings }) {
  const save = useSaveNotificationSettings();
  const channels = useChannelAvailability(settings);
  const [draft, setDraft] = useState<NotificationSettings>(settings.global);
  const dirty = !sameSettings(draft, settings.global);
  return (
    <SectionCard
      id="global"
      title="What notifies me"
      intro="Per event: which tasks (the ones you watch, or all) and which channels. Applies to every project unless a project overrides it."
    >
      <NotificationGrid mode="global" value={draft} defaults={settings.defaults} onChange={setDraft} channels={channels} pending={save.isPending} />
      <MutationError error={save.error} />
      <div className="flex flex-wrap items-center gap-2">
        <Button variant="primary" disabled={!dirty || save.isPending} onClick={() => save.mutate(draft)}>
          {save.isPending ? 'Saving…' : 'Save'}
        </Button>
        <Button disabled={save.isPending || sameSettings(draft, settings.defaults)} onClick={() => setDraft(settings.defaults)}>
          Reset to defaults
        </Button>
        {save.isSuccess && !dirty && <span className="text-xs text-muted">Saved.</span>}
      </div>
    </SectionCard>
  );
}

/** Projects with an override of their own: name, muted badge, link to the project's Settings, Remove. */
function ProjectOverrides({ settings }: { settings: MyNotificationSettings }) {
  const projects = useProjects();
  const remove = useDeleteProjectOverride();
  const name = (id: string) => projects.data?.find((p) => p.id === id)?.name ?? id;
  return (
    <SectionCard id="projects" title="Project overrides" intro="Set in a project's Settings, under Notifications. A project can also be muted.">
      {settings.projects.length === 0 ? (
        <p className="text-sm text-muted">No project overrides.</p>
      ) : (
        <ul className="flex flex-col gap-2">
          {settings.projects.map(({ projectId, override }) => (
            <li key={projectId} className="flex flex-wrap items-center justify-between gap-2 rounded-ctl border border-line px-3 py-2">
              <span className="flex min-w-0 items-center gap-2">
                <Link to={`${projectTabHref(projectId, 'settings')}#notifications`} className="truncate text-sm font-medium hover:underline">
                  {name(projectId)}
                </Link>
                {override.muted && (
                  <Badge tone="amber" semantic>
                    Muted
                  </Badge>
                )}
              </span>
              <Button variant="link" className="text-xs" disabled={remove.isPending} onClick={() => remove.mutate(projectId)}>
                Remove override
              </Button>
            </li>
          ))}
        </ul>
      )}
      <MutationError error={remove.error} />
    </SectionCard>
  );
}

/**
 * `/settings/notifications` (CONTRACT "Watchers and notifications"): a signed-in user's notification grid, the projects
 * with an override, and this browser's desktop notifications. Anonymous sessions only get the browser section.
 */
export function NotificationSettingsPage() {
  const me = useMe();
  const signedIn = !!me.data?.user;
  const settings = useNotificationSettings();

  return (
    <div className="flex max-w-[860px] flex-col gap-5">
      <PageHeader title="Notifications" subtitle="Choose what notifies you, and where." />
      {me.isPending && <Loading />}
      {!me.isPending && !signedIn && (
        <p role="note" className="rounded-ctl border border-line bg-surface px-3 py-2 text-sm text-muted">
          Sign in as a user to choose notifications per kind. Without an account, only this browser&apos;s desktop notifications below apply.
        </p>
      )}
      {signedIn && settings.isPending && <Loading />}
      {signedIn && <MutationError error={settings.error} />}
      {signedIn && <EmailAddressCard />}
      {signedIn && settings.data && (
        <>
          <GlobalGrid settings={settings.data} />
          <ProjectOverrides settings={settings.data} />
        </>
      )}
      {!me.isPending && (
        <SectionCard
          id="browser"
          title="This browser"
          intro={signedIn ? 'Desktop notifications, sound and Web Push on this device. Which events notify is chosen above.' : undefined}
        >
          <BrowserNotificationSettings showKinds={!signedIn} />
        </SectionCard>
      )}
    </div>
  );
}
