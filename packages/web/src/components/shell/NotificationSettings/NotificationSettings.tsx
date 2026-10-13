import { useState, type ReactNode } from 'react';
import { useNavigate } from 'react-router';
import { useNotificationPrefs, useNotifySupport, showNotification } from '@/hooks/useNotifications';
import { usePushError, usePushSupport, useTestPush } from '@/hooks/usePush';
import { PUSH_SUPPORT_TEXT } from '@/lib/inbox/push';
import { BROWSER_NOTIFY_KINDS, NOTIFY_KIND_LABELS } from '@/lib/inbox/notify';
import type { NotificationPrefs, NotifySupport } from '@/lib/inbox/notify';
import { beep, primeAudio } from '@/lib/inbox/sound';
import { cn } from '@/lib/utils';
import { useDisclosure } from '@/hooks/useDisclosure';
import { Button } from '@/components/ui/Button';
import { Dialog, DialogContent } from '@/components/ui/Dialog';
import { Icon } from '@/components/ui/Icon';
import { Tip } from '@/components/ui/Tooltip';

const SUPPORT_TEXT: Partial<Record<NotifySupport, string>> = {
  insecure: 'Notifications need localhost or HTTPS. Open AWM via http://localhost:<port> on this machine to use them.',
  unsupported: 'This browser does not support desktop notifications.',
  denied: 'Blocked by the browser: allow notifications for this site in the browser settings, then reopen this dialog.',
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
    <label className={`flex items-center gap-2 text-sm ${disabled ? 'opacity-50' : ''}`}>
      <input type="checkbox" checked={checked} disabled={disabled} onChange={(e) => onChange(e.target.checked)} />
      {children}
    </label>
  );
}

/** Bell button in the sidebar footer + settings dialog for desktop notifications (prefs live in this browser). */
export function NotificationSettings() {
  const dialog = useDisclosure();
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

  return (
    <>
      <Tip content={`Desktop notifications: ${active ? 'on' : 'off'}`}>
        <Button
          variant="icon"
          onClick={() => {
            refreshSupport();
            dialog.onOpen();
          }}
          aria-label={`Notification settings (${active ? 'on' : 'off'})`}
        >
          <Icon name={active ? 'bell' : 'bell-off'} />
        </Button>
      </Tip>
      <Dialog {...dialog.dialogProps}>
        <DialogContent title="Desktop notifications">
          <div className="space-y-4">
            {SUPPORT_TEXT[support] && (
              <p className={cn('text-sm', support === 'default' ? 'text-muted' : 'text-amber-text')}>
                {SUPPORT_TEXT[support]}
              </p>
            )}
            <Check
              checked={active}
              disabled={!usable || support === 'denied'}
              onChange={(on) => void toggleEnabled(on)}
            >
              <span className="font-medium">Notify me about agent activity</span>
            </Check>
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
            <div className="space-y-2">
              <Check checked={prefs.onlyWhenHidden} disabled={!usable} onChange={(onlyWhenHidden) => update({ onlyWhenHidden })}>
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
            </div>
            <div className="space-y-1">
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
              {pushSupport && PUSH_SUPPORT_TEXT[pushSupport] && <p className="text-xs text-muted">{PUSH_SUPPORT_TEXT[pushSupport]}</p>}
              {pushError && <p className="text-xs text-red-text">Web Push: {pushError}</p>}
              {pushTest && <p className="text-xs text-muted">{pushTest}</p>}
            </div>
            <p className="text-xs text-muted">
              Changes you make in this UI never notify. Settings are stored in this browser only; without Web Push,
              notifications appear while an AWM tab is open.
            </p>
            <div className="flex justify-end gap-2">
              {active && prefs.push && pushSupport === 'ready' && (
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
                Test
              </Button>
            </div>
          </div>
        </DialogContent>
      </Dialog>
    </>
  );
}
