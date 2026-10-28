import type { FlakyTest } from '@awm/shared';
import { RelativeTime } from '@/components/common/RelativeTime';
import { Badge } from '@/components/ui/Badge';
import { useTick } from '@/hooks/useTick';

/**
 * The project's flaky tests this task touched (`FlakyTest.taskIds` includes the task id): `file › name`, the
 * `flaky ×N` count and when it was last seen. Renders nothing for an empty list.
 */
export function FlakyTestsList({ tests, taskId }: { tests: FlakyTest[]; taskId: string }) {
  const now = useTick();
  const mine = tests.filter((t) => t.taskIds.includes(taskId));
  if (mine.length === 0) return null;
  return (
    <ul className="flex flex-col gap-1" aria-label="Flaky tests of this task">
      {mine.map((t) => (
        <li key={t.id} className="flex flex-wrap items-center gap-x-2 gap-y-1 text-sm">
          <Badge tone="amber" semantic>
            flaky ×{t.count}
          </Badge>
          <span className="min-w-0 break-words font-mono text-xs">
            {t.file} › {t.name}
          </span>
          <span className="text-xs text-muted">
            last seen <RelativeTime iso={t.lastSeen} now={now} />
          </span>
        </li>
      ))}
    </ul>
  );
}
