import { useState } from 'react';
import type { ReactNode } from 'react';
import { useNavigate } from 'react-router';
import { useNotificationPrefs, useNotifySupport, showNotification } from '../hooks/useNotifications';
import { NOTIFY_KINDS, NOTIFY_KIND_LABELS } from '../lib/notify';
import type { NotificationPrefs, NotifySupport } from '../lib/notify';
import { beep, primeAudio } from '../lib/sound';
import { btn, mutedText } from '../lib/ui';
import { Modal } from './Modal';

const SUPPORT_TEXT: Partial<Record<NotifySupport, string>> = {
  insecure: 'Notifications need localhost or HTTPS. Open AWM via http://localhost:<port> on this machine to use them.',
  unsupported: 'This browser does not support desktop notifications.',
  denied: 'Blocked by the browser: allow notifications for this site in the browser settings, then reopen this dialog.',
  default: 'The browser will ask for permission when you turn notifications on.',
};

function BellIcon({ off }: { off: boolean }) {
  return (
    <svg viewBox="0 0 24 24" className="size-4" fill="none" stroke="currentColor" strokeWidth={2} aria-hidden="true">
      <path d="M6 8a6 6 0 0 1 12 0c0 7 3 9 3 9H3s3-2 3-9" />
      <path d="M10.3 21a1.94 1.94 0 0 0 3.4 0" />
      {off && <path d="M3 3l18 18" />}
    </svg>
  );
}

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

/** Bell button in the header + settings dialog for desktop notifications (prefs live in this browser). */
export function NotificationSettings() {
  const [open, setOpen] = useState(false);
  const [prefs, setPrefs] = useNotificationPrefs();
  const [support, refreshSupport] = useNotifySupport();
  const navigate = useNavigate();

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
      <button
        type="button"
        onClick={() => {
          refreshSupport();
          setOpen(true);
        }}
        aria-label={`Notification settings (${active ? 'on' : 'off'})`}
        title={`Desktop notifications: ${active ? 'on' : 'off'}`}
        className="rounded p-1 text-slate-500 hover:bg-slate-100 hover:text-slate-900 dark:text-zinc-400 dark:hover:bg-zinc-800 dark:hover:text-zinc-100"
      >
        <BellIcon off={!active} />
      </button>
      <Modal open={open} onClose={() => setOpen(false)} title="Desktop notifications">
        <div className="space-y-4">
          {SUPPORT_TEXT[support] && (
            <p className={`text-sm ${support === 'default' ? mutedText : 'text-amber-700 dark:text-amber-400'}`}>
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
            <legend className={`mb-1 text-xs font-medium ${mutedText}`}>Events</legend>
            {NOTIFY_KINDS.map((kind) => (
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
          <p className={`text-xs ${mutedText}`}>
            Changes you make in this UI never notify. Settings are stored in this browser only; notifications appear
            while an AWM tab is open.
          </p>
          <div className="flex justify-end">
            <button type="button" className={btn} onClick={test} disabled={support !== 'granted'}>
              Test
            </button>
          </div>
        </div>
      </Modal>
    </>
  );
}
