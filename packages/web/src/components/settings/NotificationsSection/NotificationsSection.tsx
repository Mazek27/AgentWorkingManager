import type { MyNotificationSettings, NotificationSettings } from '@awm/shared';
import { useState } from 'react';
import { Link } from 'react-router';
import { useDeleteProjectOverride, useMe, useNotificationSettings, useSaveProjectOverride } from '@/api/queries';
import { Loading } from '@/components/common/Loading';
import { MutationError } from '@/components/common/MutationError';
import { SectionCard } from '@/components/common/SectionCard';
import { NotificationGrid, useChannelAvailability } from '@/components/notifications/NotificationGrid';
import { Button } from '@/components/ui/Button';
import { Switch } from '@/components/ui/Switch';
import { sameSettings } from '@/lib/notifications/grid';

function OverrideForm({ projectId, settings }: { projectId: string; settings: MyNotificationSettings }) {
  const save = useSaveProjectOverride();
  const remove = useDeleteProjectOverride();
  const channels = useChannelAvailability(settings, projectId);
  const saved = settings.projects.find((p) => p.projectId === projectId)?.override;
  const [draft, setDraft] = useState<NotificationSettings>({ kinds: saved?.kinds ?? {} });
  const [muted, setMuted] = useState(saved?.muted ?? false);
  const dirty = !sameSettings(draft, { kinds: saved?.kinds ?? {} }) || muted !== (saved?.muted ?? false);
  const pending = save.isPending || remove.isPending;
  return (
    <>
      <div className="flex items-center justify-between gap-4 border-b border-divider py-2.5">
        <div className="min-w-0">
          <div id="mute-project-label" className="text-[13px] font-semibold">
            Mute this project
          </div>
          <p id="mute-project-caption" className="text-xs text-muted">
            Nothing from this project notifies you, whatever the events below say.
          </p>
        </div>
        <Switch
          checked={muted}
          disabled={pending}
          onCheckedChange={setMuted}
          aria-labelledby="mute-project-label"
          aria-describedby="mute-project-caption"
        />
      </div>
      <NotificationGrid
        mode="override"
        value={draft}
        defaults={settings.defaults}
        global={settings.global}
        onChange={setDraft}
        channels={channels}
        pending={pending}
      />
      <MutationError error={save.error ?? remove.error} />
      <div className="flex flex-wrap items-center gap-2">
        <Button
          variant="primary"
          disabled={!dirty || pending}
          onClick={() => save.mutate({ projectId, override: { kinds: draft.kinds, muted } })}
        >
          {save.isPending ? 'Saving…' : 'Save override'}
        </Button>
        {saved && (
          <Button
            disabled={pending}
            onClick={() =>
              remove.mutate(projectId, {
                onSuccess: () => {
                  setDraft({ kinds: {} });
                  setMuted(false);
                },
              })
            }
          >
            Remove override
          </Button>
        )}
      </div>
    </>
  );
}

/**
 * Project Settings, `#notifications`: this user's override of their notification settings for the project (a muted
 * switch and the grid in override mode; a row left on "Inherit" follows the global settings). Signed-in users only.
 */
export function NotificationsSection({ projectId }: { projectId: string }) {
  const me = useMe();
  const signedIn = !!me.data?.user;
  const settings = useNotificationSettings();
  return (
    <SectionCard
      id="notifications"
      title="Notifications"
      intro={
        <>
          Your own notification settings for this project; they are not shared with other users. Everything else follows
          your{' '}
          <Link to="/settings/notifications" className="underline">
            global settings
          </Link>
          .
        </>
      }
    >
      {!me.isPending && !signedIn && (
        <p role="note" className="text-sm text-muted">
          Sign in as a user to set notifications for this project.
        </p>
      )}
      {signedIn && settings.isPending && <Loading />}
      {signedIn && <MutationError error={settings.error} />}
      {signedIn && settings.data && <OverrideForm key={projectId} projectId={projectId} settings={settings.data} />}
    </SectionCard>
  );
}
