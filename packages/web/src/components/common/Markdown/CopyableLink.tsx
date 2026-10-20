import type { ReactNode } from 'react';
import { Icon } from '@/components/ui/Icon';
import { Tip } from '@/components/ui/Tooltip';
import { useCopyFeedback } from '@/hooks/useCopyFeedback';
import { cn } from '@/lib/utils';

/** Green glow on the link while its copy button is hovered or keyboard-focused: shows which URL gets copied. */
const glow =
  'group-has-[button:hover]/link:bg-green-chip group-has-[button:hover]/link:text-green-text group-has-[button:hover]/link:no-underline group-has-[button:hover]/link:shadow-[0_0_0_2px_var(--awm-green),0_0_10px_2px_var(--awm-green)] ' +
  'group-has-[button:focus-visible]/link:bg-green-chip group-has-[button:focus-visible]/link:text-green-text group-has-[button:focus-visible]/link:shadow-[0_0_0_2px_var(--awm-green),0_0_10px_2px_var(--awm-green)]';

/** A Markdown link (new tab) followed by a one-click button that copies its URL (none for an in-page `#anchor`). */
export function CopyableLink({ href, children }: { href: string; children: ReactNode }) {
  const { copied, copy } = useCopyFeedback();
  const label = copied === 'ok' ? 'Copied' : copied === 'failed' ? 'Copy failed' : 'Copy link';
  const link = (
    <a
      href={href}
      target="_blank"
      rel="noopener noreferrer nofollow"
      // The block may sit inside a click-to-edit element: following a link must not start editing.
      onClick={(e) => e.stopPropagation()}
      className={cn(
        'rounded-sm text-accent-text underline transition-[box-shadow,background-color] hover:text-accent',
        glow,
      )}
    >
      {children}
    </a>
  );
  if (href.startsWith('#')) return link;
  return (
    <span className="group/link inline">
      {link}
      <Tip content={label} keepOpenOnClick>
        <button
          type="button"
          aria-label={`Copy link ${href}`}
          onClick={(e) => {
            e.stopPropagation();
            copy(href);
          }}
          className={cn(
            'ml-0.5 inline-flex size-4 translate-y-0.5 items-center justify-center rounded-sm text-muted hover:text-green focus-visible:text-green focus-visible:outline-none',
            copied === 'ok' && 'text-green',
            copied === 'failed' && 'text-red-text',
          )}
        >
          <Icon name={copied === 'ok' ? 'check' : 'copy'} className="size-3" />
        </button>
      </Tip>
      <span aria-live="polite" className="sr-only">
        {copied === 'ok' ? 'Link copied' : copied === 'failed' ? 'Copy failed' : ''}
      </span>
    </span>
  );
}
