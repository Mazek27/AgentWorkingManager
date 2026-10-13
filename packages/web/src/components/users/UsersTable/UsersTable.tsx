import type { ReactNode } from 'react';
import { cardVariants } from '@/components/ui/Card';
import { eyebrowClass } from '@/components/ui/Eyebrow';
import { USER_GRID } from '@/components/users/UserRow';

/** The users table card (horizontal scroll under 760px): eyebrow header row + the `UserRow` children. */
export function UsersTable({ children }: { children: ReactNode }) {
  return (
    <div className={cardVariants({ className: 'overflow-x-auto' })}>
      <div className="min-w-[760px]">
        <div className={`${USER_GRID} border-b border-line py-2.5 ${eyebrowClass}`}>
          <span>Name</span>
          <span>Projects</span>
          <span>Role</span>
          <span>Last seen</span>
          <span className="sr-only">Actions</span>
        </div>
        <ul aria-label="Users">{children}</ul>
      </div>
    </div>
  );
}
