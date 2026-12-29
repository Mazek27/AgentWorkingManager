import type { ReactNode } from 'react';
import { cn } from '@/lib/utils';

type Icon24Name =
  | 'chevron-down'
  | 'check'
  | 'bell'
  | 'bell-off'
  | 'menu'
  | 'close'
  | 'git-pull-request'
  | 'copy'
  | 'notes'
  | 'search'
  | 'eye'
  | 'eye-off'
  | 'lock'
  | 'refresh'
  | 'star'
  | 'external';
/** Nav glyphs on a 14px grid (sidebar of the refactorUI mockup). */
type Icon14Name =
  | 'inbox'
  | 'overview'
  | 'agents'
  | 'users'
  | 'board'
  | 'list'
  | 'flag'
  | 'clock'
  | 'chart'
  | 'plus'
  | 'grid';
/** Small inline glyphs on a 12px grid. */
type Icon12Name = 'person' | 'github' | 'git-branch' | 'folder';
export type IconName = Icon24Name | Icon14Name | Icon12Name;

/** 24x24 stroke paths (bell / menu / close copied from NotificationSettings and MobileTopBar; git-pull-request, copy and notes after Lucide). */
const PATHS: Record<Icon24Name, ReactNode> = {
  'chevron-down': <path d="M6 9l6 6 6-6" />,
  check: <path d="M5 12l5 5L20 7" />,
  bell: (
    <>
      <path d="M6 8a6 6 0 0 1 12 0c0 7 3 9 3 9H3s3-2 3-9" />
      <path d="M10.3 21a1.94 1.94 0 0 0 3.4 0" />
    </>
  ),
  'bell-off': (
    <>
      <path d="M6 8a6 6 0 0 1 12 0c0 7 3 9 3 9H3s3-2 3-9" />
      <path d="M10.3 21a1.94 1.94 0 0 0 3.4 0" />
      <path d="M3 3l18 18" />
    </>
  ),
  menu: <path d="M4 7h16M4 12h16M4 17h16" />,
  close: <path d="M6 6l12 12M18 6L6 18" />,
  'git-pull-request': (
    <>
      <circle cx="18" cy="18" r="3" />
      <circle cx="6" cy="6" r="3" />
      <path d="M13 6h3a2 2 0 0 1 2 2v7M6 9v12" />
    </>
  ),
  copy: (
    <>
      <rect x="9" y="9" width="13" height="13" rx="2" />
      <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" />
    </>
  ),
  search: (
    <>
      <circle cx="11" cy="11" r="7" />
      <path d="M20 20l-3.5-3.5" />
    </>
  ),
  eye: (
    <>
      <path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12Z" />
      <circle cx="12" cy="12" r="3" />
    </>
  ),
  'eye-off': (
    <>
      <path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12Z" />
      <circle cx="12" cy="12" r="3" />
      <path d="M3 3l18 18" />
    </>
  ),
  lock: (
    <>
      <rect x="4" y="11" width="16" height="10" rx="2" />
      <path d="M8 11V7a4 4 0 0 1 8 0v4" />
    </>
  ),
  notes: (
    <>
      <path d="M16 3H5a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2V8Z" />
      <path d="M15 3v4a2 2 0 0 0 2 2h4" />
    </>
  ),
  star: <path d="M12 3l2.8 5.7 6.2.9-4.5 4.4 1.1 6.2-5.6-3-5.6 3 1.1-6.2L3 9.6l6.2-.9Z" strokeLinejoin="round" />,
  external: <path d="M7 17L17 7M8 7h9v9" />,
  refresh: (
    <>
      <path d="M21 12a9 9 0 1 1-2.64-6.36" />
      <path d="M21 3v6h-6" />
    </>
  ),
};

/** 14x14 stroke paths (stroke-width 1.3), copied from the sidebar nav of the mockup (Shell.dc.html; `users` from V15-Users.dc.html). */
const PATHS_14: Record<Icon14Name, ReactNode> = {
  overview: (
    <>
      <rect x="1.5" y="1.5" width="11" height="11" rx="2" />
      <path d="M1.5 5.5h11" />
    </>
  ),
  inbox: (
    <>
      <path d="M1.5 7l2-4.5h7l2 4.5v4.5h-11z" strokeLinejoin="round" />
      <path d="M1.5 7h3.5l1 1.5h2l1-1.5h3.5" />
    </>
  ),
  agents: (
    <>
      <circle cx="7" cy="4.5" r="2.5" />
      <path d="M2 12.5c.6-2.6 2.5-4 5-4s4.4 1.4 5 4" />
    </>
  ),
  users: (
    <>
      <circle cx="5" cy="4.5" r="2.2" />
      <circle cx="10" cy="5.5" r="1.8" />
      <path d="M1.5 12c.5-2.3 1.9-3.5 3.5-3.5s3 1.2 3.5 3.5M8.5 11.5c.3-1.5 1-2.3 1.8-2.3s1.6.8 2 2.3" />
    </>
  ),
  board: (
    <>
      <rect x="1.5" y="1.5" width="3" height="11" rx="1" />
      <rect x="5.5" y="1.5" width="3" height="7" rx="1" />
      <rect x="9.5" y="1.5" width="3" height="9" rx="1" />
    </>
  ),
  list: <path d="M2 3.5h10M2 7h10M2 10.5h10" strokeLinecap="round" />,
  flag: <path d="M2.5 12V2h6l-1.5 2.5L8.5 7h-6" strokeLinejoin="round" />,
  clock: (
    <>
      <circle cx="7" cy="7" r="5.5" />
      <path d="M7 4v3l2 1.5" strokeLinecap="round" />
    </>
  ),
  chart: <path d="M2 11l3-4 3 2 4-6" strokeLinecap="round" strokeLinejoin="round" />,
  plus: <path d="M7 2.5v9M2.5 7h9" strokeLinecap="round" />,
  grid: (
    <>
      <rect x="1.5" y="1.5" width="4.2" height="4.2" rx="1" />
      <rect x="8.3" y="1.5" width="4.2" height="4.2" rx="1" />
      <rect x="1.5" y="8.3" width="4.2" height="4.2" rx="1" />
      <rect x="8.3" y="8.3" width="4.2" height="4.2" rx="1" />
    </>
  ),
};

/** 12x12 stroke paths (stroke-width 1.3). */
const PATHS_12: Record<Icon12Name, ReactNode> = {
  person: (
    <>
      <circle cx="6" cy="4" r="2.2" />
      <path d="M1.8 10.8c.3-2 2.1-3.1 4.2-3.1s3.9 1.1 4.2 3.1" strokeLinecap="round" />
    </>
  ),
  /** Pull-request style mark (stroke only, no brand fill). */
  github: (
    <>
      <circle cx="3" cy="2.8" r="1.4" />
      <circle cx="3" cy="9.2" r="1.4" />
      <circle cx="9" cy="9.2" r="1.4" />
      <path d="M3 4.2v3.6M9 7.8V5a1.8 1.8 0 0 0-1.8-1.8H5.5" strokeLinecap="round" strokeLinejoin="round" />
    </>
  ),
  'git-branch': (
    <>
      <circle cx="3.5" cy="2.8" r="1.4" />
      <circle cx="3.5" cy="9.2" r="1.4" />
      <circle cx="8.5" cy="4" r="1.4" />
      <path d="M3.5 4.2v3.6M8.5 5.4c0 1.8-1.6 2.2-5 2.4" strokeLinecap="round" strokeLinejoin="round" />
    </>
  ),
  folder: (
    <path
      d="M1.5 3.2c0-.5.4-.9.9-.9h2.4l1.1 1.3h3.7c.5 0 .9.4.9.9v4.8c0 .5-.4.9-.9.9H2.4a.9.9 0 0 1-.9-.9z"
      strokeLinejoin="round"
    />
  ),
};

/** Inline SVG glyph (D-4: no icon library). Decorative (`aria-hidden`); size and colour via `className` (default `size-4`, 14px nav glyphs `size-3.5`). */
export function Icon({ name, className }: { name: IconName; className?: string }) {
  if (name in PATHS_12) {
    return (
      <svg
        viewBox="0 0 12 12"
        className={cn('size-3', className)}
        fill="none"
        stroke="currentColor"
        strokeWidth={1.3}
        aria-hidden="true"
      >
        {PATHS_12[name as Icon12Name]}
      </svg>
    );
  }
  if (name in PATHS_14) {
    return (
      <svg
        viewBox="0 0 14 14"
        className={cn('size-3.5', className)}
        fill="none"
        stroke="currentColor"
        strokeWidth={1.3}
        aria-hidden="true"
      >
        {PATHS_14[name as Icon14Name]}
      </svg>
    );
  }
  return (
    <svg
      viewBox="0 0 24 24"
      className={cn('size-4', className)}
      fill="none"
      stroke="currentColor"
      strokeWidth={2}
      aria-hidden="true"
    >
      {PATHS[name as Icon24Name]}
    </svg>
  );
}
