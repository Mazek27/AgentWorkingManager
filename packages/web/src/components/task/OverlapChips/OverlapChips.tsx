import type { TaskOverlapRef } from '@awm/shared';
import { Link } from 'react-router';
import { WarningIcon } from '@/components/common/BadgeIcons';
import { Badge } from '@/components/ui/Badge';
import { taskPath } from '@/lib/nav/hrefs';

type OverlapRef = Pick<TaskOverlapRef, 'otherTaskId' | 'otherKey'>;

function OverlapChip({ projectId, overlap: o, link }: { projectId: string; overlap: OverlapRef; link: boolean }) {
  const chip = (
    <Badge
      tone="amber"
      semantic
      icon={<WarningIcon />}
      tip={`Another open task (${o.otherKey}) links the same files; the task notes list them`}
    >
      Overlap: {o.otherKey}
    </Badge>
  );
  return link ? (
    <Link to={taskPath(projectId, o.otherTaskId)} className="rounded-full">
      {chip}
    </Link>
  ) : (
    <span>{chip}</span>
  );
}

/** Amber "Overlap: AWM-123" chips (Alert family) for the `overlaps` of a task list item / detail. */
export function OverlapChipList({
  projectId,
  overlaps,
  link = true,
}: {
  projectId: string;
  overlaps: readonly OverlapRef[];
  /** false inside a card that is a link itself (no nested anchors). */
  link?: boolean;
}) {
  return (
    <>
      {overlaps.map((o) => (
        <OverlapChip key={o.otherTaskId} projectId={projectId} overlap={o} link={link} />
      ))}
    </>
  );
}

/** File-overlap chips of the task page, from the detail's `overlaps` (open other tasks only; refreshes with it). */
export function OverlapChips({
  projectId,
  overlaps,
}: {
  projectId: string;
  overlaps: readonly OverlapRef[] | undefined;
}) {
  return <OverlapChipList projectId={projectId} overlaps={overlaps ?? []} />;
}
