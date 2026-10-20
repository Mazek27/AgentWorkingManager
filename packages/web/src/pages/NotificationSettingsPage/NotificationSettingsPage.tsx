import { useMe, useNotificationSettings } from '@/api/queries';
import { Loading } from '@/components/common/Loading';
import { MutationError } from '@/components/common/MutationError';
import { PageHeader } from '@/components/common/PageHeader';
import { BrowserNotificationSettings } from '@/components/notifications/BrowserNotificationSettings';
import { EmailAddressCard } from '@/components/notifications/EmailAddressCard';
import { GlobalNotificationCard } from '@/components/notifications/GlobalNotificationCard';
import { ProjectOverridesCard } from '@/components/notifications/ProjectOverridesCard';

/**
 * `/settings/notifications` (CONTRACT "Watchers and notifications"): a signed-in user's notification grid, the projects
 * with an override, and this browser's desktop notifications. Anonymous sessions only get the browser section.
 */
export function NotificationSettingsPage() {
  const me = useMe();
  const signedIn = !!me.data?.user;
  const settings = useNotificationSettings();

  return (
    <div className="flex max-w-[860px] flex-col gap-4">
      <div className="pb-1">
        <PageHeader title="Notifications" subtitle="Choose what notifies you, and where." />
      </div>
      {me.isPending && <Loading />}
      {!me.isPending && !signedIn && (
        <p role="note" className="rounded-ctl border border-line bg-surface px-3 py-2 text-sm text-muted">
          Sign in as a user to choose notifications per kind. Without an account, only this browser&apos;s desktop
          notifications below apply.
        </p>
      )}
      {signedIn && settings.isPending && <Loading />}
      {signedIn && <MutationError error={settings.error} />}
      {signedIn && settings.data && (
        <>
          <GlobalNotificationCard settings={settings.data} />
          <ProjectOverridesCard settings={settings.data} />
        </>
      )}
      {!me.isPending && (
        <BrowserNotificationSettings
          showKinds={!signedIn}
          variant="card"
          intro={
            signedIn
              ? 'Desktop notifications, sound and Web Push on this device. Which events notify is chosen above.'
              : undefined
          }
        />
      )}
      {signedIn && <EmailAddressCard />}
    </div>
  );
}
