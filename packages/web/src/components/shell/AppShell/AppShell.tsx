import { useEffect, useState } from 'react';
import { Outlet, useLocation } from 'react-router';
import { useAgents, useProjects } from '@/api/queries';
import { useLiveStatus } from '@/hooks/useLiveUpdates';
import { useNotifier } from '@/hooks/useNotifications';
import { useTick } from '@/hooks/useTick';
import { inboxCount, liveCount } from '@/lib/nav';
import { NotificationSettings } from '@/components/shell/NotificationSettings';
import { ShortcutHelp } from '@/components/shell/ShortcutHelp';
import { ThemeToggle } from '@/components/shell/ThemeToggle';
import { MobileTopBar } from '@/components/shell/MobileTopBar';
import { Sidebar } from '@/components/shell/Sidebar';

/**
 * The app frame (replaces the old top header): sidebar on `md+`, a top bar with a navigation sheet below it,
 * and the routed page in `<main>`. Wires the sidebar counts (`useProjects`, `useAgents` on the 15 s tick) and
 * the SSE status; desktop notifications are driven from here.
 */
export function AppShell() {
  useNotifier();
  const projects = useProjects();
  const agents = useAgents();
  const now = useTick();
  const { status } = useLiveStatus();
  const { pathname, search } = useLocation();
  const [navOpen, setNavOpen] = useState(false);

  // The sheet closes on navigation and on Escape.
  useEffect(() => setNavOpen(false), [pathname, search]);
  useEffect(() => {
    if (!navOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setNavOpen(false);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [navOpen]);

  const inbox = inboxCount(projects.data ?? []);
  const live = liveCount(agents.data ?? [], now);
  const list = projects.data ?? [];

  return (
    <div className="flex min-h-screen flex-col md:flex-row">
      <MobileTopBar inboxCount={inbox} open={navOpen} onToggle={() => setNavOpen((o) => !o)} />
      {navOpen && (
        <div className="fixed inset-0 z-40 md:hidden">
          <button type="button" aria-label="Close navigation" className="absolute inset-0 bg-black/40" onClick={() => setNavOpen(false)} />
          <div id="mobile-nav" className="absolute inset-y-0 left-0 w-[min(280px,85vw)] overflow-y-auto border-r border-line bg-surface shadow-xl">
            <Sidebar
              label="Main (menu)"
              projects={list}
              inboxCount={inbox}
              liveCount={live}
              status={status}
              controls={
                <>
                  <ThemeToggle />
                  <NotificationSettings />
                </>
              }
              onNavigate={() => setNavOpen(false)}
            />
          </div>
        </div>
      )}
      <aside className="sticky top-0 hidden h-screen w-[232px] shrink-0 overflow-y-auto border-r border-line bg-surface md:block">
        <Sidebar
          projects={list}
          inboxCount={inbox}
          liveCount={live}
          status={status}
          controls={
            <>
              <ShortcutHelp />
              <ThemeToggle />
              <NotificationSettings />
            </>
          }
        />
      </aside>
      <main className="min-w-0 flex-1 px-4 py-5 md:px-7 md:py-6">
        <Outlet />
      </main>
    </div>
  );
}
