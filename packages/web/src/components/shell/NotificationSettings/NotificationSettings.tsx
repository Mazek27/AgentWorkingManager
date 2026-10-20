import { Link } from 'react-router';
import { useMe } from '@/api/queries';
import { BrowserNotificationSettings } from '@/components/notifications/BrowserNotificationSettings';
import { Button } from '@/components/ui/Button';
import { Dialog, DialogContent } from '@/components/ui/Dialog';
import { Icon } from '@/components/ui/Icon';
import { Tip } from '@/components/ui/Tooltip';
import { useDisclosure } from '@/hooks/useDisclosure';
import { useNotificationPrefs, useNotifySupport } from '@/hooks/useNotifications';

/**
 * Bell button in the sidebar footer + settings dialog for desktop notifications (prefs live in this browser). A signed-in
 * user picks the events on `/settings/notifications`; the dialog links there.
 */
export function NotificationSettings() {
  const dialog = useDisclosure();
  const [prefs] = useNotificationPrefs();
  const [support, refreshSupport] = useNotifySupport();
  const signedIn = !!useMe().data?.user;
  const active = prefs.enabled && support === 'granted';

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
            <BrowserNotificationSettings showKinds={!signedIn} />
            {signedIn && (
              <Link to="/settings/notifications" onClick={dialog.onClose} className="block text-sm underline">
                All notification settings
              </Link>
            )}
          </div>
        </DialogContent>
      </Dialog>
    </>
  );
}
