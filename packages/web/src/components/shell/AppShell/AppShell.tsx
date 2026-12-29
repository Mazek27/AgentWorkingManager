import { useEffect, useMemo } from 'react';
import { Outlet, useLocation } from 'react-router';
import { useAgents, useDevices, useMe, useProjects, useSignOut, useViews } from '@/api/queries';
import { useUnreadNotificationCount } from '@/api/queries/notifications';
import { NotificationStack, useNotificationStack } from '@/components/common/NotificationStack';
import { GrantFailures } from '@/components/questions/GrantFailures';
import { AccountFooter } from '@/components/shell/AccountFooter';
import { CommandPalette, SearchButton } from '@/components/shell/CommandPalette';
import { MobileNavSheet } from '@/components/shell/MobileNavSheet';
import { MobileTopBar } from '@/components/shell/MobileTopBar';
import { NotificationSettings } from '@/components/shell/NotificationSettings';
import { OfflineBanner } from '@/components/shell/OfflineBanner';
import { Sidebar } from '@/components/shell/Sidebar';
import { ThemeToggle } from '@/components/shell/ThemeToggle';
import { useFavoriteProjects } from '@/hooks/useFavoriteProjects';
import { useLiveStatus } from '@/hooks/useLiveUpdates';
import { useNotifier } from '@/hooks/useNotifications';
import { usePushSync } from '@/hooks/usePush';
import { useTick } from '@/hooks/useTick';
import { activeProjectTab, idleCount, inboxCount, liveCount, projectIdFromPath, sidebarProjects } from '@/lib/nav/nav';
import { sidebarViews } from '@/lib/nav/views';
import { favoritesFirst } from '@/lib/projects/favorites';
import { useShellOverlays } from './useShellOverlays';

/**
 * The app frame (replaces the old top header): sidebar on `md+`, a top bar with a navigation sheet below it,
 * and the routed page in `<main>`. Wires the sidebar counts (`useProjects`, `useAgents` on the 15 s tick) and
 * the live (WebSocket) status; desktop notifications, the Web Push subscription and the offline banner are driven from here.
 */
export function AppShell() {
  useNotifier();
  usePushSync();
  const projects = useProjects();
  const agents = useAgents();
  const now = useTick();
  const { status } = useLiveStatus();
  const { pathname, search } = useLocation();
  // Opening the palette closes the navigation sheet, so the sheet never stays open behind it.
  const { nav, palette } = useShellOverlays();
  const me = useMe();
  // In-app notification cards (live feed); hidden while the Inbox notifications view lists the same rows.
  const { notices, dismiss: dismissNotice } = useNotificationStack();
  const inNotificationsView = pathname === '/inbox' && new URLSearchParams(search).get('tab') === 'notifications';
  const signOut = useSignOut();
  const account = <AccountFooter me={me.data} onSignOut={() => signOut.mutate()} signingOut={signOut.isPending} />;

  // The sheet closes on navigation; Radix closes it on Escape and on the overlay.
  const { setOpen: setNavOpen } = nav;
  useEffect(() => setNavOpen(false), [pathname, search, setNavOpen]);

  // Open questions plus (signed in) unread notifications; the count query is disabled for anonymous viewers.
  const unreadNotifications = useUnreadNotificationCount();
  const inbox = inboxCount(projects.data ?? []) + unreadNotifications;
  const live = liveCount(agents.data ?? [], now);
  const idle = idleCount(agents.data ?? [], now);
  // Admins (and the anonymous local owner) get the Devices item; the list is the source of the pending count.
  const canManageDevices = me.data?.canManageUsers ?? false;
  const devices = useDevices(canManageDevices);
  const pendingDevices = canManageDevices
    ? (devices.data?.devices.filter((d) => d.status === 'pending').length ?? 0)
    : undefined;
  const [favorites] = useFavoriteProjects();
  const list = favoritesFirst(sidebarProjects(projects.data ?? []), favorites).map((p) => ({
    ...p,
    favorite: favorites.includes(p.id),
  }));
  // Saved views of the project the page is in, listed under its sidebar row (the active one is highlighted).
  const activeProjectId = projectIdFromPath(pathname);
  const projectViews = useViews(activeProjectId ?? '', { enabled: activeProjectId !== null });
  const views = useMemo(
    () =>
      activeProjectId && projectViews.data
        ? sidebarViews(activeProjectId, projectViews.data, { tab: activeProjectTab(pathname), search })
        : undefined,
    [activeProjectId, projectViews.data, pathname, search],
  );

  return (
    <div className="flex min-h-screen flex-col md:flex-row">
      <MobileTopBar inboxCount={inbox} open={nav.open} onToggle={nav.toggle} />
      <MobileNavSheet
        open={nav.open}
        onOpenChange={nav.setOpen}
        projects={list}
        inboxCount={inbox}
        unreadNotifications={unreadNotifications}
        liveCount={live}
        idleCount={idle}
        pendingDevices={pendingDevices}
        views={views}
        status={status}
        account={me.data?.user ? account : undefined}
        controls={
          <>
            <SearchButton onClick={palette.onOpen} />
            <ThemeToggle />
            <NotificationSettings />
          </>
        }
      />
      <aside className="sticky top-0 hidden h-screen w-[232px] shrink-0 overflow-y-auto border-r border-line bg-surface md:block">
        <Sidebar
          projects={list}
          inboxCount={inbox}
          unreadNotifications={unreadNotifications}
          liveCount={live}
          idleCount={idle}
          pendingDevices={pendingDevices}
          views={views}
          status={status}
          account={me.data?.user ? account : undefined}
          controls={
            <>
              <SearchButton onClick={palette.onOpen} />
              <ThemeToggle />
              <NotificationSettings />
            </>
          }
        />
      </aside>
      <main className="min-w-0 flex-1 px-4 py-5 md:px-7 md:py-6">
        <OfflineBanner />
        <Outlet />
      </main>
      <GrantFailures />
      {inNotificationsView ? null : <NotificationStack notices={notices} onDismiss={dismissNotice} />}
      <CommandPalette {...palette.dialogProps} />
    </div>
  );
}
