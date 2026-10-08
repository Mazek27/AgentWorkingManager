import { Link, NavLink, Outlet, useLocation } from 'react-router';
import type { LiveStatus } from '../hooks/useLiveUpdates';
import { useLiveStatus } from '../hooks/useLiveUpdates';
import { useNotifier } from '../hooks/useNotifications';
import { NotificationSettings } from './NotificationSettings';
import { ShortcutHelp } from './ShortcutHelp';
import { ThemeToggle } from './ThemeToggle';

const STATUS_UI: Record<LiveStatus, { dot: string; label: string }> = {
  open: { dot: 'bg-emerald-500', label: 'Live' },
  connecting: { dot: 'bg-amber-400 animate-pulse', label: 'Connecting' },
  closed: { dot: 'bg-red-500', label: 'Offline' },
};

function ConnectionIndicator() {
  const { status } = useLiveStatus();
  const ui = STATUS_UI[status];
  return (
    <span
      className="inline-flex items-center gap-1.5 text-xs text-slate-500 dark:text-zinc-400"
      title={`Live updates: ${ui.label}`}
    >
      <span className={`inline-block size-2 rounded-full ${ui.dot}`} />
      {ui.label}
    </span>
  );
}

const navClass = ({ isActive }: { isActive: boolean }) =>
  isActive
    ? 'font-medium text-slate-900 dark:text-zinc-100'
    : 'text-slate-500 hover:text-slate-900 dark:text-zinc-400 dark:hover:text-zinc-100';

export function Layout() {
  const { pathname } = useLocation();
  useNotifier();
  return (
    <div className="min-h-screen bg-slate-50 text-slate-900 dark:bg-zinc-950 dark:text-zinc-100">
      <header className="border-b border-slate-200 bg-white dark:border-zinc-800 dark:bg-zinc-900">
        <div className="mx-auto flex max-w-6xl items-center justify-between gap-4 px-4 py-3">
          <div className="flex items-center gap-4">
            <Link to="/" className="text-sm font-semibold tracking-tight" title="Agent Working Manager">
              <span className="sm:hidden">AWM</span>
              <span className="hidden sm:inline">Agent Working Manager</span>
            </Link>
            <nav className="flex items-center gap-3 text-sm">
              <NavLink to="/" className={() => navClass({ isActive: !pathname.startsWith('/overview') })}>
                Projects
              </NavLink>
              <NavLink to="/overview" className={navClass}>
                Overview
              </NavLink>
            </nav>
          </div>
          <div className="flex items-center gap-3">
            <ShortcutHelp />
            <ThemeToggle />
            <NotificationSettings />
            <ConnectionIndicator />
          </div>
        </div>
      </header>
      <main className="mx-auto max-w-6xl px-4 py-6">
        <Outlet />
      </main>
    </div>
  );
}
