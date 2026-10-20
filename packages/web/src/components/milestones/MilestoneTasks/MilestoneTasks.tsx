import { Button } from '@/components/ui/Button';

/** "Show tasks" / "Hide tasks" toggle of a milestone row; the panel it controls (`milestone-tasks-<id>`) mounts, and fetches, only while open. */
export function MilestoneTasks({
  milestoneId,
  open,
  onToggle,
}: {
  milestoneId: string;
  open: boolean;
  onToggle: () => void;
}) {
  return (
    <Button
      variant="link"
      className="text-xs"
      aria-expanded={open}
      aria-controls={`milestone-tasks-${milestoneId}`}
      onClick={onToggle}
    >
      {open ? 'Hide tasks' : 'Show tasks'}
    </Button>
  );
}
