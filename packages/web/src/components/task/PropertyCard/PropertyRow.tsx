import type { ReactNode } from 'react';

export function PropertyRow({ label, children, align = 'center' }: { label: ReactNode; children: ReactNode; align?: 'center' | 'start' }) {
  return (
    <div
      className={`flex justify-between gap-3 border-b border-divider py-2.5 text-sm last:border-b-0 ${
        align === 'start' ? 'items-start' : 'items-center'
      }`}
    >
      {label}
      {children}
    </div>
  );
}
