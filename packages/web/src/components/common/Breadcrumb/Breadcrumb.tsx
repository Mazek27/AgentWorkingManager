import type { ReactNode } from 'react';
import { Link } from 'react-router';
import { cn } from '@/lib/utils';
import { Tip } from '@/components/ui/Tooltip';

export interface BreadcrumbItem {
  label: ReactNode;
  /** Link target; the last item (or an item without one) is plain text. */
  to?: string;
  /** JetBrains Mono 12px (ids, SHAs). */
  mono?: boolean;
  /** Tooltip (e.g. the full id of a shortened one). */
  tip?: string;
  /** @deprecated Transitional alias of `tip` (WCR-11 removes it). */
  title?: string;
}

/** `Project / Board / t-29` trail (13px muted, `/` separators) above a page title. */
export function Breadcrumb({ items, className }: { items: BreadcrumbItem[]; className?: string }) {
  return (
    <nav aria-label="Breadcrumb" className={className}>
      <ol className="flex flex-wrap items-center gap-2 text-[13px] text-muted">
        {items.map((item, i) => {
          const last = i === items.length - 1;
          const text = item.mono ? 'font-mono text-xs' : undefined;
          const tip = item.tip ?? item.title;
          return (
            <li key={i} className="flex items-center gap-2">
              {item.to && !last ? (
                <Tip content={tip}>
                  <Link to={item.to} className={cn(text, 'hover:text-fg hover:underline')}>
                    {item.label}
                  </Link>
                </Tip>
              ) : (
                <Tip content={tip}>
                  <span className={text} aria-current={last ? 'page' : undefined}>
                    {item.label}
                  </span>
                </Tip>
              )}
              {!last && <span aria-hidden="true">/</span>}
            </li>
          );
        })}
      </ol>
    </nav>
  );
}

