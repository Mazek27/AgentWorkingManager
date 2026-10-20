import type { GithubIssueSummary } from '@awm/shared';
import { Link } from 'react-router';
import { Badge } from '@/components/ui/Badge';
import { taskPath } from '@/lib/nav/hrefs';
import { cn } from '@/lib/utils';

/** One issue of the picker: checkbox (checked and disabled once imported), number, title, labels, task link. */
export function IssueRow({
  projectId,
  issue,
  checked,
  onToggle,
}: {
  projectId: string;
  issue: GithubIssueSummary;
  checked: boolean;
  onToggle: (checked: boolean) => void;
}) {
  const linked = issue.taskId !== null;
  return (
    <li className="flex items-start gap-2 px-3 py-1.5 text-sm">
      <input
        type="checkbox"
        className="mt-1"
        aria-label={`Import #${issue.number}`}
        checked={linked || checked}
        disabled={linked}
        onChange={(e) => onToggle(e.target.checked)}
      />
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-baseline gap-x-2">
          <a
            href={issue.url}
            target="_blank"
            rel="noopener noreferrer"
            className="font-mono text-xs text-accent-text hover:underline"
          >
            #{issue.number}
          </a>
          <span className={cn('break-words', linked && 'text-muted')}>{issue.title}</span>
          {issue.state === 'closed' && <span className="text-xs text-muted">(closed)</span>}
        </div>
        {issue.labels.length > 0 && (
          <div className="mt-0.5 flex flex-wrap gap-1">
            {issue.labels.map((l) => (
              <Badge key={l}>{l}</Badge>
            ))}
          </div>
        )}
      </div>
      {issue.taskId && (
        <Link to={taskPath(projectId, issue.taskId)} className="shrink-0 text-xs text-accent-text hover:underline">
          → task
        </Link>
      )}
    </li>
  );
}
