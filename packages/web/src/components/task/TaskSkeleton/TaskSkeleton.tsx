import { Skeleton } from '@/components/ui/Skeleton';

/** The task page while the task loads: key, title, description lines and a section card. */
export function TaskSkeleton() {
  return (
    <div role="status" aria-busy="true" aria-label="Loading task" className="flex flex-col gap-3 py-2">
      <Skeleton height={11} width={64} />
      <Skeleton height={26} width="55%" radius={8} />
      <div className="flex max-w-[760px] flex-col gap-2">
        <Skeleton height={13} />
        <Skeleton height={13} width="92%" />
        <Skeleton height={13} width="70%" />
      </div>
      <Skeleton height={120} radius={12} className="mt-3" />
    </div>
  );
}
