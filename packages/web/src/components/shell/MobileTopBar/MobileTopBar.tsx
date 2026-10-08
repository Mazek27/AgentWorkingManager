import { Link } from 'react-router';
import { btnIcon } from '@/lib/ui';
import { Chip } from '@/components/ui/Chip';
import { Brand } from '@/components/shell/Brand';

function MenuIcon({ open }: { open: boolean }) {
  return (
    <svg viewBox="0 0 24 24" className="size-5" fill="none" stroke="currentColor" strokeWidth={2} aria-hidden="true">
      {open ? (
        <path d="M6 6l12 12M18 6L6 18" />
      ) : (
        <path d="M4 7h16M4 12h16M4 17h16" />
      )}
    </svg>
  );
}

/**
 * Narrow-screen replacement for the sidebar (`< md`): brand, the Inbox badge and a menu button that reveals
 * the navigation as a sheet (rendered by AppShell).
 */
export function MobileTopBar({ inboxCount, open, onToggle }: { inboxCount: number; open: boolean; onToggle: () => void }) {
  return (
    <header className="sticky top-0 z-30 flex items-center justify-between gap-3 border-b border-line bg-surface px-4 py-2.5 md:hidden">
      <Link to="/" className="min-w-0 text-fg" title="Agent Working Manager">
        <Brand compact />
      </Link>
      <div className="flex items-center gap-2">
        <Link to="/inbox" className="inline-flex items-center gap-1.5 rounded-ctl px-2 py-1 text-sm text-fg hover:bg-bg">
          Inbox
          {inboxCount > 0 && (
            <Chip tone="purple" semantic>
              {inboxCount}
            </Chip>
          )}
        </Link>
        <button
          type="button"
          className={btnIcon}
          aria-label={open ? 'Close navigation' : 'Open navigation'}
          aria-expanded={open}
          aria-controls="mobile-nav"
          onClick={onToggle}
        >
          <MenuIcon open={open} />
        </button>
      </div>
    </header>
  );
}
