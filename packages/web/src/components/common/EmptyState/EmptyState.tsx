import type { ReactNode } from 'react';

/** Dashed placeholder box (`border dot-idle; radius 12px; transparent`). `illustration` (decorative) sits above the title. */
export function EmptyState({
  title,
  description,
  illustration,
  children,
}: {
  title: string;
  description?: string;
  illustration?: ReactNode;
  children?: ReactNode;
}) {
  return (
    <div className="rounded-card border border-dashed border-dot-idle px-6 py-10 text-center">
      {illustration && (
        <div aria-hidden="true" className="mx-auto mb-4 w-full max-w-[220px]">
          {illustration}
        </div>
      )}
      <p className="text-sm font-medium">{title}</p>
      {description && <p className="mt-1 text-sm text-muted">{description}</p>}
      {children && <div className="mt-4">{children}</div>}
    </div>
  );
}
