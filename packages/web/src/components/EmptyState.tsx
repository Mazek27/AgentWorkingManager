import type { ReactNode } from 'react';

/** Dashed placeholder box (`border dot-idle; radius 12px; transparent`). */
export function EmptyState({
  title,
  description,
  children,
}: {
  title: string;
  description?: string;
  children?: ReactNode;
}) {
  return (
    <div className="rounded-card border border-dashed border-dot-idle px-6 py-10 text-center">
      <p className="text-sm font-medium">{title}</p>
      {description && <p className="mt-1 text-sm text-muted">{description}</p>}
      {children && <div className="mt-4">{children}</div>}
    </div>
  );
}

export function Loading() {
  return <p className="py-6 text-sm text-muted">Loading...</p>;
}
