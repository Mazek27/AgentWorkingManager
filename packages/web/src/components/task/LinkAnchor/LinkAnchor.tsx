import type { ReactNode } from 'react';
import { Tip } from '@/components/ui/Tooltip';
import { isWebHref } from '@/lib/links/editor';
import { cn } from '@/lib/utils';

/**
 * A linked file or commit: an anchor when it has a target, else plain text. http(s) targets open in a new tab;
 * editor URLs (`vscode://`, `jetbrains://`, ...) are plain same-tab links, because a custom scheme opened in a new
 * tab leaves an empty tab behind. The tooltip is `tip`, plus `reason` (why there is no link) for plain text.
 */
export function LinkAnchor({
  href,
  reason,
  tip,
  className,
  linkClassName,
  children,
}: {
  href: string | null;
  reason?: string | null;
  tip: string;
  className?: string;
  /** Extra classes of the anchor only. */
  linkClassName?: string;
  children: ReactNode;
}) {
  if (!href) {
    return (
      <Tip content={reason ? `${tip}\n${reason}` : tip}>
        <span className={className}>{children}</span>
      </Tip>
    );
  }
  const web = isWebHref(href);
  return (
    <Tip content={tip}>
      <a
        href={href}
        {...(web ? { target: '_blank', rel: 'noreferrer noopener' } : {})}
        className={cn(className, linkClassName)}
      >
        {children}
      </a>
    </Tip>
  );
}
