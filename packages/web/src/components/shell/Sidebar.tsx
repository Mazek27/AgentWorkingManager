import type { ReactNode } from 'react';
import { Link, useLocation } from 'react-router';
import type { LiveStatus } from '../../hooks/useLiveUpdates';
import { isNavActive, projectIdFromPath } from '../../lib/nav';
import { eyebrow } from '../../lib/ui';
import { Chip } from '../ui/Chip';
import { Dot } from '../ui/Dot';
import type { DotTone } from '@/lib/tones';

/** A project row of the sidebar: the name and whether it has open questions (purple dot). */
export interface SidebarProject {
  id: string;
  name: string;
  openQuestions: number;
}

export interface SidebarProps {
  projects: ReadonlyArray<SidebarProject>;
  /** Open questions across projects: the Inbox badge (hidden at 0). */
  inboxCount: number;
  /** Agents seen within the live window: the "N live" suffix of the Agents item. */
  liveCount: number;
  /** SSE connection state of the "Live updates" footer. */
  status: LiveStatus;
  /** Footer controls (theme, notifications, shortcuts); omitted in tests and in the mobile sheet copy. */
  controls?: ReactNode;
  /** Called after any link is clicked (the mobile sheet closes itself). */
  onNavigate?: () => void;
  /** Accessible name of the `<nav>`; the mobile sheet uses a different one so both can be mounted. */
  label?: string;
}

export const LIVE_STATUS_UI: Record<LiveStatus, { tone: DotTone; label: string }> = {
  open: { tone: 'live', label: 'Live updates' },
  connecting: { tone: 'connecting', label: 'Connecting' },
  closed: { tone: 'offline', label: 'Offline' },
};

const itemBase =
  'flex min-h-7 items-center justify-between gap-2 rounded-ctl px-2.5 py-2 text-sm transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent';
export const navItemClass = (active: boolean) =>
  `${itemBase} ${active ? 'bg-accent-bg font-semibold text-accent-text' : 'text-fg hover:bg-bg'}`;

/** Brand row: 26px ink square with "A" + the product name. */
export function Brand({ compact = false }: { compact?: boolean }) {
  return (
    <span className="flex items-center gap-2.5">
      <span
        aria-hidden="true"
        className="flex size-[26px] shrink-0 items-center justify-center rounded-[7px] bg-primary-btn text-xs font-bold text-primary-btn-fg"
      >
        A
      </span>
      <span className="truncate font-semibold">{compact ? 'AWM' : 'Agent Working Manager'}</span>
    </span>
  );
}

/**
 * Left navigation (spec 2.1): brand, Inbox / Overview / Agents, the projects group with purple dots for open
 * questions and "+ New project", and the live-updates footer. Pure: every count arrives as a prop.
 */
export function Sidebar({ projects, inboxCount, liveCount, status, controls, onNavigate, label = 'Main' }: SidebarProps) {
  const { pathname } = useLocation();
  const activeProjectId = projectIdFromPath(pathname);
  const live = LIVE_STATUS_UI[status];
  return (
    <nav aria-label={label} className="flex h-full flex-col gap-6 px-3.5 py-5" onClick={onNavigate ? (e) => { if ((e.target as HTMLElement).closest('a')) onNavigate(); } : undefined}>
      <Link to="/" className="px-2 text-fg" title="Agent Working Manager">
        <Brand />
      </Link>

      <div className="flex flex-col gap-0.5">
        <Link to="/inbox" className={navItemClass(isNavActive(pathname, '/inbox'))} aria-current={isNavActive(pathname, '/inbox') ? 'page' : undefined}>
          <span>Inbox</span>
          {inboxCount > 0 && (
            <Chip tone="purple" semantic title={`${inboxCount} open question${inboxCount === 1 ? '' : 's'}`}>
              {inboxCount}
            </Chip>
          )}
        </Link>
        <Link to="/overview" className={navItemClass(isNavActive(pathname, '/overview'))} aria-current={isNavActive(pathname, '/overview') ? 'page' : undefined}>
          Overview
        </Link>
        <Link to="/agents" className={navItemClass(isNavActive(pathname, '/agents'))} aria-current={isNavActive(pathname, '/agents') ? 'page' : undefined}>
          <span>Agents</span>
          <span className="text-xs text-muted">{liveCount} live</span>
        </Link>
      </div>

      <div className="flex min-h-0 flex-col gap-0.5">
        <p className={`${eyebrow} px-2.5 pb-1.5`}>Projects</p>
        <Link to="/" className={navItemClass(isNavActive(pathname, '/'))} aria-current={isNavActive(pathname, '/') ? 'page' : undefined}>
          All projects
        </Link>
        <ul className="flex flex-col gap-0.5">
          {projects.map((p) => {
            const active = p.id === activeProjectId;
            return (
              <li key={p.id}>
                <Link
                  to={`/projects/${encodeURIComponent(p.id)}`}
                  className={navItemClass(active)}
                  aria-current={active ? 'page' : undefined}
                  title={p.name}
                >
                  <span className="truncate">{p.name}</span>
                  {p.openQuestions > 0 && (
                    <Dot tone="purple" title={`${p.openQuestions} open question${p.openQuestions === 1 ? '' : 's'}`} />
                  )}
                </Link>
              </li>
            );
          })}
        </ul>
        <Link to="/?new=1" className={`${itemBase} text-muted hover:bg-bg hover:text-fg`}>
          + New project
        </Link>
      </div>

      <div className="mt-auto flex items-center justify-between gap-2 px-2.5">
        <span className="inline-flex items-center gap-2 text-xs text-muted" title={`Live updates: ${live.label}`}>
          <Dot tone={live.tone} />
          {live.label}
        </span>
        {controls && <span className="flex items-center gap-0.5">{controls}</span>}
      </div>
    </nav>
  );
}
