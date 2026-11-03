import type { AuthMe } from '@awm/shared';
import { ProfileMenu } from '@/components/shell/ProfileMenu';

/**
 * Sidebar footer of the signed-in user (CONTRACT "Users"): the `ProfileMenu` trigger (avatar, name, role) that opens
 * the account menu with the setup progress, notifications, devices and sign out. Nothing for an anonymous session
 * (no login, or a board without named users). The live-updates row with the icon buttons sits below it in the Sidebar.
 */
export function AccountFooter({
  me,
  onSignOut,
  signingOut = false,
}: {
  me: AuthMe | undefined;
  onSignOut: () => void;
  signingOut?: boolean;
}) {
  if (!me?.user) return null;
  return <ProfileMenu me={me} onSignOut={onSignOut} signingOut={signingOut} />;
}
