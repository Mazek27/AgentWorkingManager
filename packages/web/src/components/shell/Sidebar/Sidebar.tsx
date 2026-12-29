import type { ProjectVisibility } from '@awm/shared';
import type { ReactNode } from 'react';
import { Link, useLocation } from 'react-router';
import { ProjectTypeBadge } from '@/components/projects/ProjectTypeBadge';
import { ProjectVisibilityBadge } from '@/components/projects/ProjectVisibilityBadge';
import { Brand } from '@/components/shell/Brand';
import { Counter } from '@/components/ui/Counter';
import { Dot } from '@/components/ui/Dot';
import { Eyebrow } from '@/components/ui/Eyebrow';
import { Icon } from '@/components/ui/Icon';
import { navItemVariants } from '@/components/ui/NavItem';
import { ProjectTile } from '@/components/ui/ProjectTile';
import { Tip } from '@/components/ui/Tooltip';
import type { LiveStatus } from '@/hooks/useLiveUpdates';
import type { DotTone } from '@/lib/common/tones';
import { countLabel } from '@/lib/format/text';
import { isNavActive, projectIdFromPath } from '@/lib/nav/nav';
import type { SidebarViews } from '@/lib/nav/views';
import { cn } from '@/lib/utils';

/** A project row of the sidebar: tile, name, type glyph and counters. */
export interface SidebarProject {
  id: string;
  name: string;
  openQuestions: number;
  /** `restricted` shows a lock after the name. */
  visibility?: ProjectVisibility;
  /** Project key (e.g. "AWM"): the tile monogram; falls back to the name. */
  key?: string;
  /** Tasks in progress (neutral counter, hidden at 0). */
  inProgress?: number;
  /** Orphaned tasks (amber counter, hidden at 0): `orphanedCount` of `GET /api/projects`. */
  orphaned?: number;
  repoUrl?: string | null;
  githubRepo?: string | null;
  /** Task count: 0 mutes the row and shows `empty` instead of counters. */
  total?: number;
  /** Shows a star before the name. */
  favorite?: boolean;
}

export interface SidebarProps {
  projects: ReadonlyArray<SidebarProject>;
  /** Open questions plus unread notifications: the Inbox badge (hidden at 0). */
  inboxCount: number;
  /** The unread notifications included in `inboxCount` (signed-in users); only names them in the badge tooltip. */
  unreadNotifications?: number;
  /** Agents seen within the live window: the "N live" suffix of the Agents item. */
  liveCount: number;
  /** Idle agents (seen, but past the live window and not stale): the amber Agents counter (hidden at 0). */
  idleCount?: number;
  /** Pending device requests (admins): shows the Devices item with this amber counter; `undefined` hides the item. */
  pendingDevices?: number | undefined;
  /** Live (WebSocket) connection state of the "Live updates" footer. */
  status: LiveStatus;
  /** Footer controls (search, theme, notifications); omitted in tests and in the mobile sheet copy. */
  controls?: ReactNode;
  /** The signed-in user's footer line (AccountFooter); omitted when anonymous. */
  account?: ReactNode;
  /** Saved views of the active project: listed indented under its row. */
  views?: SidebarViews;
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

/** Sidebar row metrics (V02 `.ni`): 6px / 10px padding and a 10px icon gap, so a row is 32px tall. */
const ROW = 'gap-2.5 py-1.5';

/** A row link of the sidebar (`aria-current` on the active one): content packs left, a `flex-1` spacer pushes counters right. */
function NavLink({
  to,
  active,
  className,
  children,
}: {
  to: string;
  active: boolean;
  className?: string;
  children: ReactNode;
}) {
  return (
    <Link
      to={to}
      className={navItemVariants({ active, className: cn(ROW, 'justify-start', className) })}
      aria-current={active ? 'page' : undefined}
    >
      {children}
    </Link>
  );
}

/**
 * Left navigation (spec 2.1): brand, Inbox / Overview / Agents / Users, the projects group (tile, type glyph, counters for open
 * questions / in-progress / orphaned tasks) with the "+" new-project button, the signed-in user (`account`) and the live-updates footer. Pure: every count arrives as a prop.
 */
export function Sidebar({
  projects,
  inboxCount,
  unreadNotifications = 0,
  liveCount,
  idleCount = 0,
  pendingDevices,
  status,
  controls,
  account,
  views,
  onNavigate,
  label = 'Main',
}: SidebarProps) {
  const { pathname } = useLocation();
  const activeProjectId = projectIdFromPath(pathname);
  const live = LIVE_STATUS_UI[status];
  return (
    <nav
      aria-label={label}
      className="flex h-full flex-col gap-6 px-3.5 py-5"
      onClick={
        onNavigate
          ? (e) => {
              if ((e.target as HTMLElement).closest('a')) onNavigate();
            }
          : undefined
      }
    >
      <Tip content="Agent Working Manager">
        <Link to="/" className="px-1.5 text-fg">
          <Brand />
        </Link>
      </Tip>

      <div className="flex flex-col gap-0.5">
        <NavLink to="/inbox" active={isNavActive(pathname, '/inbox')}>
          <Icon name="inbox" className="size-3.5 text-muted" />
          <span>Inbox</span>
          <span className="flex-1" />
          {inboxCount > 0 && (
            <Counter
              tone="inbox"
              count={inboxCount}
              tip={
                unreadNotifications > 0
                  ? `${Math.max(inboxCount - unreadNotifications, 0)} waiting, ${countLabel(unreadNotifications, 'unread notification')}`
                  : `${inboxCount} waiting`
              }
            />
          )}
        </NavLink>
        <NavLink to="/overview" active={isNavActive(pathname, '/overview')}>
          <Icon name="overview" className="size-3.5 text-muted" />
          Overview
        </NavLink>
        <NavLink to="/tips" active={isNavActive(pathname, '/tips')}>
          <Icon name="chart" className="size-3.5 text-muted" />
          Features tips
        </NavLink>
        <NavLink to="/agents" active={isNavActive(pathname, '/agents')}>
          <Icon name="agents" className="size-3.5 text-muted" />
          <span>Agents</span>
          <span className="flex-1" />
          <span className="text-xs text-muted">{liveCount} live</span>
          {idleCount > 0 && <Counter tone="amber" count={idleCount} tip={countLabel(idleCount, 'idle agent')} />}
        </NavLink>
        <NavLink to="/users" active={isNavActive(pathname, '/users')}>
          <Icon name="users" className="size-3.5 text-muted" />
          Users
        </NavLink>
        {pendingDevices !== undefined && (
          <NavLink to="/devices" active={isNavActive(pathname, '/devices')}>
            <Icon name="grid" className="size-3.5 text-muted" />
            <span>Devices</span>
            {pendingDevices > 0 && (
              <>
                <span className="flex-1" />
                <Counter tone="amber" count={pendingDevices} tip={countLabel(pendingDevices, 'pending device')} />
              </>
            )}
          </NavLink>
        )}
      </div>

      <div className="flex min-h-0 flex-col gap-0.5 overflow-y-auto">
        <div className="flex items-center justify-between gap-2 pb-1.5 pl-2.5">
          <Eyebrow className="flex min-w-0 items-baseline gap-1.5">
            <span>Projects</span>
            <span className="font-normal normal-case tracking-normal">{projects.length}</span>
          </Eyebrow>
          <Tip content="New project">
            <Link
              to="/?new=1"
              aria-label="New project"
              className="inline-flex size-[22px] shrink-0 items-center justify-center rounded-md text-muted hover:bg-chip hover:text-fg"
            >
              <Icon name="plus" className="size-3.5" />
            </Link>
          </Tip>
        </div>
        <NavLink to="/" active={isNavActive(pathname, '/')}>
          <span
            aria-hidden="true"
            className="inline-flex size-5 shrink-0 items-center justify-center rounded-[5px] border border-dashed border-line-input text-muted"
          >
            <Icon name="grid" className="size-3" />
          </span>
          All projects
        </NavLink>
        <ul className="flex flex-col gap-0.5">
          {projects.map((p) => {
            const empty = p.total === 0;
            const inProgress = p.inProgress ?? 0;
            const orphaned = p.orphaned ?? 0;
            return (
              <li key={p.id}>
                <Tip content={p.name}>
                  <Link
                    to={`/projects/${encodeURIComponent(p.id)}`}
                    className={navItemVariants({
                      active: p.id === activeProjectId,
                      className: cn(ROW, empty && 'text-muted'),
                    })}
                    aria-current={p.id === activeProjectId ? 'page' : undefined}
                  >
                    <ProjectTile projectKey={p.key || p.name} size="sm" empty={empty} />
                    {p.favorite && (
                      <span role="img" aria-label="Favorite" className="shrink-0 text-yellow-400">
                        <Icon name="star" className="size-3 fill-current" />
                      </span>
                    )}
                    <span className="truncate">{p.name}</span>
                    <ProjectTypeBadge project={{ githubRepo: p.githubRepo, repoUrl: p.repoUrl }} />
                    {p.visibility && <ProjectVisibilityBadge visibility={p.visibility} />}
                    <span className="flex-1" />
                    {empty ? (
                      <span className="text-xs font-normal text-muted">empty</span>
                    ) : (
                      <>
                        {p.openQuestions > 0 && (
                          <Counter
                            tone="purple"
                            count={p.openQuestions}
                            tip={countLabel(p.openQuestions, 'open question')}
                          />
                        )}
                        {inProgress > 0 && (
                          <Counter tone="neutral" count={inProgress} tip={`${inProgress} in progress`} />
                        )}
                        {orphaned > 0 && (
                          <Counter tone="amber" count={orphaned} tip={countLabel(orphaned, 'orphaned task')} />
                        )}
                      </>
                    )}
                  </Link>
                </Tip>
                {views && views.projectId === p.id && views.items.length > 0 && (
                  <ul
                    className="ml-3 mt-0.5 flex flex-col gap-0.5 border-l border-line pl-1.5"
                    aria-label={`Saved views of ${p.name}`}
                  >
                    {views.items.map((v) => (
                      <li key={v.id}>
                        <Link
                          to={v.href}
                          className={navItemVariants({ active: v.active, className: 'min-h-6 px-2 py-1 text-[13px]' })}
                          aria-current={v.active ? 'true' : undefined}
                        >
                          <span className="truncate">{v.label}</span>
                          {v.isDefault && <span className="ml-auto text-xs font-normal text-muted">default</span>}
                        </Link>
                      </li>
                    ))}
                  </ul>
                )}
              </li>
            );
          })}
        </ul>
      </div>

      {/* Account caption + live-updates row: one bottom group, 10px apart (V02 footer). */}
      <div className="mt-auto flex flex-col gap-2.5">
        {account}
        <div className="flex items-center justify-between gap-2 px-2.5">
          <Tip content={`Live updates: ${live.label}`}>
            <span className="inline-flex items-center gap-2 text-xs text-muted">
              <Dot tone={live.tone} />
              {live.label}
            </span>
          </Tip>
          {controls && (
            <span className="flex items-center gap-1.5 [&_button]:size-6 [&_button]:border [&_button]:border-line-input [&_button]:bg-surface">
              {controls}
            </span>
          )}
        </div>
      </div>
    </nav>
  );
}
