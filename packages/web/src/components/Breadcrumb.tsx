import type { ReactNode } from 'react';
import { Link } from 'react-router';

export interface BreadcrumbItem {
  label: ReactNode;
  /** Link target; the last item (or an item without one) is plain text. */
  to?: string;
  /** JetBrains Mono 12px (ids, SHAs). */
  mono?: boolean;
  title?: string;
}

/** `Project / Board / t-29` trail (13px muted, `/` separators) above a page title. */
export function Breadcrumb({ items, className = '' }: { items: BreadcrumbItem[]; className?: string }) {
  return (
    <nav aria-label="Breadcrumb" className={className}>
      <ol className="flex flex-wrap items-center gap-2 text-[13px] text-muted">
        {items.map((item, i) => {
          const last = i === items.length - 1;
          const text = item.mono ? 'font-mono text-xs' : '';
          return (
            <li key={i} className="flex items-center gap-2">
              {item.to && !last ? (
                <Link to={item.to} className={`${text} hover:text-fg hover:underline`} title={item.title}>
                  {item.label}
                </Link>
              ) : (
                <span className={text} title={item.title} aria-current={last ? 'page' : undefined}>
                  {item.label}
                </span>
              )}
              {!last && <span aria-hidden="true">/</span>}
            </li>
          );
        })}
      </ol>
    </nav>
  );
}

/** First 8 chars of a nanoid for the breadcrumb (the full id goes in the title attribute). */
export function shortId(id: string): string {
  return id.slice(0, 8);
}
