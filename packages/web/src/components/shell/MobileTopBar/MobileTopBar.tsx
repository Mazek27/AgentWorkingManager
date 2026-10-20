import { Link } from 'react-router';
import { Brand } from '@/components/shell/Brand';
import { Button } from '@/components/ui/Button';
import { Counter } from '@/components/ui/Counter';
import { Icon } from '@/components/ui/Icon';
import { Tip } from '@/components/ui/Tooltip';
import { countLabel } from '@/lib/format/text';

/**
 * Narrow-screen replacement for the sidebar (`< md`): brand, the Inbox badge and a menu button that reveals
 * the navigation as a sheet (rendered by AppShell).
 */
export function MobileTopBar({
  inboxCount,
  open,
  onToggle,
}: {
  inboxCount: number;
  open: boolean;
  onToggle: () => void;
}) {
  return (
    <header className="sticky top-0 z-30 flex items-center justify-between gap-3 border-b border-line bg-surface px-4 py-2.5 md:hidden">
      <Tip content="Agent Working Manager">
        <Link to="/" className="min-w-0 text-fg">
          <Brand compact />
        </Link>
      </Tip>
      <div className="flex items-center gap-2">
        <Link
          to="/inbox"
          className="inline-flex items-center gap-1.5 rounded-ctl px-2 py-1 text-sm text-fg hover:bg-bg"
        >
          Inbox
          {inboxCount > 0 && <Counter tone="inbox" count={inboxCount} tip={countLabel(inboxCount, 'open item')} />}
        </Link>
        <Button
          variant="icon"
          aria-label={open ? 'Close navigation' : 'Open navigation'}
          aria-expanded={open}
          aria-controls="mobile-nav"
          onClick={onToggle}
        >
          <Icon name={open ? 'close' : 'menu'} className="size-5" />
        </Button>
      </div>
    </header>
  );
}
