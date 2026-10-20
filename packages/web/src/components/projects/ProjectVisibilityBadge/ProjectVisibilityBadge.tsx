import type { ProjectVisibility } from '@awm/shared';
import { GlobeIcon, LockIcon } from '@/components/common/BadgeIcons';
import { Badge } from '@/components/ui/Badge';
import { Icon } from '@/components/ui/Icon';
import { Tip } from '@/components/ui/Tooltip';
import { cn } from '@/lib/utils';

/**
 * Project visibility. Default: a bare lock for a restricted project (sidebar), nothing for an open one. `chip`: the
 * Meta chip of the project card, neutral, lock + "restricted" or globe + "open".
 */
export function ProjectVisibilityBadge({
  visibility,
  chip = false,
  className,
}: {
  visibility: ProjectVisibility;
  chip?: boolean;
  className?: string;
}) {
  const restricted = visibility === 'restricted';
  if (chip) {
    return (
      <Badge
        icon={restricted ? <LockIcon /> : <GlobeIcon />}
        className={className}
        tip={restricted ? 'Restricted: only members and admins see this project' : 'Open: every user sees this project'}
      >
        {restricted ? 'restricted' : 'open'}
      </Badge>
    );
  }
  if (!restricted) return null;
  return (
    <Tip content="Restricted: only members and admins see this project">
      <span
        role="img"
        aria-label="Restricted project"
        className={cn('inline-flex shrink-0 items-center text-muted', className)}
      >
        <Icon name="lock" className="size-3.5" />
      </span>
    </Tip>
  );
}
