import type { MyNotificationSettings, NotificationSettings } from '@awm/shared';
import { useState } from 'react';
import { useSaveNotificationSettings } from '@/api/queries';
import { MutationError } from '@/components/common/MutationError';
import { SectionCard } from '@/components/common/SectionCard';
import { NotificationGrid, useChannelAvailability } from '@/components/notifications/NotificationGrid';
import { Badge } from '@/components/ui/Badge';
import { Button } from '@/components/ui/Button';
import { useNotificationPrefs } from '@/hooks/useNotifications';
import { usePushSupport } from '@/hooks/usePush';
import { sameSettings } from '@/lib/notifications/grid';

/** "Everywhere": the global grid. Edits a draft, Save writes it, Reset puts the built-in defaults into the draft. */
export function GlobalNotificationCard({ settings }: { settings: MyNotificationSettings }) {
  const save = useSaveNotificationSettings();
  const channels = useChannelAvailability(settings);
  const [draft, setDraft] = useState<NotificationSettings>(settings.global);
  const pushSupport = usePushSupport();
  const [prefs] = useNotificationPrefs();
  const pushOn = pushSupport === 'ready' && prefs.push;
  const dirty = !sameSettings(draft, settings.global);
  return (
    <SectionCard
      id="global"
      title="Everywhere"
      intro="Per event: which tasks (the ones you watch, or all) and which channels. Applies to every project unless a project overrides it."
      action={
        pushOn ? (
          <Badge tone="green" semantic dot="green">
            Web Push: enabled
          </Badge>
        ) : (
          <Badge tone="neutral" semantic dot="neutral">
            Web Push: off
          </Badge>
        )
      }
    >
      <NotificationGrid
        mode="global"
        value={draft}
        defaults={settings.defaults}
        onChange={setDraft}
        channels={channels}
        pending={save.isPending}
      />
      <MutationError error={save.error} />
      <div className="flex flex-wrap items-center justify-end gap-2">
        {save.isSuccess && !dirty && <span className="text-xs text-muted">Saved.</span>}
        <Button
          disabled={save.isPending || sameSettings(draft, settings.defaults)}
          onClick={() => setDraft(settings.defaults)}
        >
          Reset to defaults
        </Button>
        <Button variant="primary" disabled={!dirty || save.isPending} onClick={() => save.mutate(draft)}>
          {save.isPending ? 'Saving…' : 'Save'}
        </Button>
      </div>
    </SectionCard>
  );
}
