import type { ProjectVisibility } from '@awm/shared';
import { Icon } from '@/components/ui/Icon';
import { Tip } from '@/components/ui/Tooltip';
import { cn } from '@/lib/utils';

/** A lock for a restricted project (project card, sidebar); renders nothing for an open one. */
export function ProjectVisibilityBadge({ visibility, className }: { visibility: ProjectVisibility; className?: string }) {
  if (visibility !== 'restricted') return null;
  return (
    <Tip content="Restricted: only members and admins see this project">
      <span role="img" aria-label="Restricted project" className={cn('inline-flex shrink-0 items-center text-muted', className)}>
        <Icon name="lock" className="size-3.5" />
      </span>
    </Tip>
  );
}
