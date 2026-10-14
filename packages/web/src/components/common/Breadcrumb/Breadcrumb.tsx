import type { ReactNode } from 'react';
import { Link } from 'react-router';
import { Tip } from '@/components/ui/Tooltip';

export interface BreadcrumbItem {
  label: ReactNode;
  /** Link target; the last item (or an item without one) is plain text. */
  to?: string;
  /** Kept for callers; the whole trail is mono 12px. */
  mono?: boolean;
  /** Tooltip (e.g. the full id of a shortened one). */
  tip?: string;
}

/** `Project / Board / t-29` trail (mono 12px muted, `›` separators) above a page title. */
export function Breadcrumb({ items, className }: { items: BreadcrumbItem[]; className?: string }) {
  return (
    <nav aria-label="Breadcrumb" className={className}>
      <ol className="flex flex-wrap items-center gap-2 font-mono text-xs text-muted">
        {items.map((item, i) => {
          const last = i === items.length - 1;
          const tip = item.tip;
          return (
            <li key={i} className="flex items-center gap-2">
              {item.to && !last ? (
                <Tip content={tip}>
                  <Link to={item.to} className="hover:text-fg hover:underline">
                    {item.label}
                  </Link>
                </Tip>
              ) : (
                <Tip content={tip}>
                  <span aria-current={last ? 'page' : undefined}>
                    {item.label}
                  </span>
                </Tip>
              )}
              {!last && <span aria-hidden="true">›</span>}
            </li>
          );
        })}
      </ol>
    </nav>
  );
}

