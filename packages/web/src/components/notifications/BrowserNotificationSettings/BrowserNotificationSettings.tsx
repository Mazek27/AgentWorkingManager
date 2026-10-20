import { type ReactNode, useState } from 'react';
import { useNavigate } from 'react-router';
import { SectionCard } from '@/components/common/SectionCard';
import { BrowserStateChip } from '@/components/notifications/BrowserStateChip';
import { Button } from '@/components/ui/Button';
import { Checkbox } from '@/components/ui/Checkbox';
import { showNotification, useNotificationPrefs, useNotifySupport } from '@/hooks/useNotifications';
import { usePushError, usePushSupport, useTestPush } from '@/hooks/usePush';
import type { NotificationPrefs, NotifySupport } from '@/lib/inbox/notify';
import { BROWSER_NOTIFY_KINDS, NOTIFY_KIND_LABELS } from '@/lib/inbox/notify';
import { PUSH_SUPPORT_TEXT } from '@/lib/inbox/push';
import { beep, primeAudio } from '@/lib/inbox/sound';
import { cn } from '@/lib/utils';

const SUPPORT_TEXT: Partial<Record<NotifySupport, string>> = {
  insecure: 'Notifications need localhost or HTTPS. Open AWM via http://localhost:<port> on this machine to use them.',
  unsupported: 'This browser does not support desktop notifications.',
  denied: 'Blocked by the browser: allow notifications for this site in the browser settings, then reload this page.',
  default: 'The browser will ask for permission when you turn notifications on.',
};

function Check({
  checked,
  disabled,
  onChange,
  children,
}: {
  checked: boolean;
  disabled?: boolean;
  onChange: (checked: boolean) => void;
  children: ReactNode;
}) {
  return (
    <label className={cn('flex items-center gap-2 text-sm', disabled && 'opacity-50')}>
      <Checkbox checked={checked} disabled={disabled} onCheckedChange={(v) => onChange(v === true)} />
      {children}
    </label>
  );
}

/**
 * Desktop notifications of this browser (prefs in localStorage): the master switch, "only when in the background", the
 * sound and Web Push on this device, with a test button. `showKinds` adds the per-event checkboxes of the anonymous
 * (client-side `classify`) path; a signed-in user picks kinds in the notification grid instead. Used by the bell dialog and
 * the `/settings/notifications` page. `variant="card"` renders its own "This browser" `SectionCard` (state chip next to the
 * heading, Test notification right-aligned); `"dialog"` (default) is the bare content with the chip and test buttons in a top row.
 */
export function BrowserNotificationSettings({
  showKinds,
  variant = 'dialog',
  intro,
}: {
  showKinds: boolean;
  variant?: 'card' | 'dialog';
  intro?: ReactNode;
}) {
  const [prefs, setPrefs] = useNotificationPrefs();
  const [support, refreshSupport] = useNotifySupport();
  const navigate = useNavigate();
  const pushSupport = usePushSupport();
  const pushError = usePushError();
  const testPush = useTestPush();
  const [pushTest, setPushTest] = useState<string | null>(null);

  const usable = support !== 'insecure' && support !== 'unsupported';
  const active = prefs.enabled && support === 'granted';
  const update = (patch: Partial<NotificationPrefs>) => setPrefs({ ...prefs, ...patch });

  const toggleEnabled = async (on: boolean) => {
    primeAudio();
    if (!on) return update({ enabled: false });
    let permission = Notification.permission;
    if (permission === 'default') {
      try {
        permission = await Notification.requestPermission();
      } catch {
        // old callback-only API or blocked: treat as not granted
      }
    }
    refreshSupport();
    if (permission === 'granted') update({ enabled: true });
  };

  const test = () => {
    primeAudio();
    showNotification(
      { title: 'AWM test notification', body: 'Notifications are working.', tag: 'awm-test', url: '/' },
      (url) => void navigate(url),
    );
    if (prefs.sound) setTimeout(beep, 50);
  };

  const pushOn = active && prefs.push && pushSupport === 'ready';
  const isCard = variant === 'card';

  const controls = (
    <div className="flex flex-1 items-center gap-2.5">
      <BrowserStateChip support={support} enabled={prefs.enabled} />
      <span className="flex-1" />
      {pushOn && (
        <Button
          onClick={() => {
            setPushTest('Sending a test push…');
            void testPush().then((err) => setPushTest(err ? `Test push failed: ${err}` : 'Test push sent.'));
          }}
        >
          Test push
        </Button>
      )}
      <Button onClick={test} disabled={support !== 'granted'}>
        Test notification
      </Button>
    </div>
  );

  const caption =
    support === 'granted'
      ? 'Permission is granted for this browser. A test notification should appear within a few seconds.'
      : SUPPORT_TEXT[support];

  const body = (
    <>
      {caption && (
        <p
          className={cn(
            'text-[13px]',
            support === 'granted' || support === 'default' ? 'text-muted' : 'text-amber-text',
          )}
        >
          {caption}
        </p>
      )}
      <div className={cn('space-y-4', isCard && 'border-t border-line pt-3')}>
        <Check checked={active} disabled={!usable || support === 'denied'} onChange={(on) => void toggleEnabled(on)}>
          <span className="font-medium">Notify me about agent activity</span>
        </Check>
        {showKinds && (
          <fieldset className="space-y-2" disabled={!usable}>
            <legend className="mb-1 text-xs font-medium text-muted">Events</legend>
            {BROWSER_NOTIFY_KINDS.map((kind) => (
              <Check
                key={kind}
                checked={prefs.kinds[kind]}
                disabled={!usable}
                onChange={(checked) => update({ kinds: { ...prefs.kinds, [kind]: checked } })}
              >
                {NOTIFY_KIND_LABELS[kind]}
              </Check>
            ))}
          </fieldset>
        )}
        <div className="flex flex-wrap gap-x-5 gap-y-2">
          <Check
            checked={prefs.onlyWhenHidden}
            disabled={!usable}
            onChange={(onlyWhenHidden) => update({ onlyWhenHidden })}
          >
            Only when this tab is in the background
          </Check>
          <Check
            checked={prefs.sound}
            disabled={!usable}
            onChange={(sound) => {
              primeAudio();
              update({ sound });
            }}
          >
            Play a sound
          </Check>
          <Check
            checked={prefs.push && pushSupport === 'ready'}
            disabled={!usable || pushSupport !== 'ready'}
            onChange={(push) => {
              setPushTest(null);
              update({ push });
            }}
          >
            Also when no AWM tab is open (Web Push)
          </Check>
        </div>
        <div className="space-y-1">
          {pushOn && <p className="text-xs text-muted">Web Push is on for this device.</p>}
          {pushSupport && PUSH_SUPPORT_TEXT[pushSupport] && (
            <p className="text-xs text-muted">{PUSH_SUPPORT_TEXT[pushSupport]}</p>
          )}
          {pushError && <p className="text-xs text-red-text">Web Push: {pushError}</p>}
          {pushTest && <p className="text-xs text-muted">{pushTest}</p>}
        </div>
        <p className="text-xs text-muted">
          Changes you make in this UI never notify. These settings are stored in this browser only; without Web Push,
          notifications appear while an AWM tab is open.
        </p>
      </div>
    </>
  );

  if (isCard) {
    return (
      <SectionCard id="browser" title="This browser" action={controls} intro={intro}>
        {body}
      </SectionCard>
    );
  }
  return (
    <div className="space-y-4">
      <div className="flex items-center gap-2.5">{controls}</div>
      {body}
    </div>
  );
}
