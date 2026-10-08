import type { ReactNode } from 'react';
import { cn } from '@/lib/utils';

export interface TaskSectionProps {
  /** Id of the `h2`; the section is labelled by it. */
  headingId: string;
  title: ReactNode;
  /** Right side of the heading row (progress bar, header links). */
  actions?: ReactNode;
  /** Extra classes of the heading row (only rendered with `actions`). */
  headerClassName?: string;
  className?: string;
  children: ReactNode;
}

/** A section of the task page: `h2` heading (+ actions on the right) above its content, 10px apart. */
export function TaskSection({ headingId, title, actions, headerClassName, className, children }: TaskSectionProps) {
  const heading = (
    <h2 id={headingId} className="text-base font-semibold">
      {title}
    </h2>
  );
  return (
    <section aria-labelledby={headingId} className={cn('flex flex-col gap-2.5', className)}>
      {actions === undefined ? (
        heading
      ) : (
        <div className={cn('flex flex-wrap items-center justify-between gap-2', headerClassName)}>
          {heading}
          {actions}
        </div>
      )}
      {children}
    </section>
  );
}
