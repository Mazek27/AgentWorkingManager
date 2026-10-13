import { projectRoots, type Agent } from '@awm/shared';
import { DashedCircleIcon } from '@/components/common/BadgeIcons';
import { Link } from 'react-router';
import type { ProjectWithCounts } from '@/api/queries';
import { agentsSummary, lastActiveAt } from '@/lib/agents/agents';
import { taskCountsRow } from '@/lib/projects/projects';
import { ProjectVisibilityBadge } from '@/components/projects/ProjectVisibilityBadge';
import { Badge } from '@/components/ui/Badge';
import { cardVariants } from '@/components/ui/Card';
import { Dot } from '@/components/ui/Dot';
import { StatusStackBar } from '@/components/ui/StatusStackBar';
import { Tip } from '@/components/ui/Tooltip';
import { isWindowsClient, rootFor } from '@/lib/links/editor';
import { countLabel, timeAgo } from '@/lib/format';
import type { DotTone } from '@/lib/common/tones';

/** Footer dot of the agents line: green when any agent is live, amber (attention) when only idle ones remain. */
const SUMMARY_TONE: Record<'live' | 'idle', DotTone> = { live: 'live', idle: 'idle-attention' };

/**
 * Project card (spec 3.2): title + "N waiting" purple chip (hidden at 0), mono root path, description (2 lines),
 * 8px stacked status bar, counts row + archived count, a chip row (open tasks = Data ring, visibility = Meta), and a footer with the agents line and "active N ago".
 * `agents` are the project's agents (`groupByProject(useAgents())`), `now` the shared tick.
 */
export function ProjectCard({
  project,
  agents = [],
  now = Date.now(),
  orphaned = 0,
}: {
  project: ProjectWithCounts;
  agents?: ReadonlyArray<Agent>;
  now?: number;
  /** Open tasks whose agent went stale (`orphanedByProject`); the red chip is hidden at 0. */
  orphaned?: number;
}) {
  const c = project.taskCounts;
  // With several checkouts (CONTRACT "Root paths") the one for this browser's OS; the tooltip lists them all.
  const roots = projectRoots(project);
  const shownRoot = rootFor('', roots, isWindowsClient());
  const counts = taskCountsRow(c);
  const open = c.total - c.done;
  const summary = agentsSummary(agents, now);
  const active = timeAgo(lastActiveAt(project, agents), now);
  return (
    <Link
      to={`/projects/${encodeURIComponent(project.id)}`}
      className={cardVariants({
        className:
          'flex min-w-0 flex-col gap-3 p-[18px] text-fg transition-shadow hover:shadow-md focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent',
      })}
    >
      <span className="flex items-start justify-between gap-3">
        <span className="flex min-w-0 items-center gap-1.5">
          <span className="min-w-0 break-words text-[17px] font-bold leading-tight">{project.name}</span>
        </span>
        {project.openQuestions > 0 && (
          <Badge tone="purple" semantic className="shrink-0 px-2.5" tip="Open questions from agents waiting for your answer">
            {project.openQuestions} waiting
          </Badge>
        )}
      </span>
      {shownRoot && (
        <Tip content={roots.join('\n')}>
          <span className="truncate font-mono text-xs text-muted">
            {shownRoot}
            {roots.length > 1 && ` +${roots.length - 1}`}
          </span>
        </Tip>
      )}
      {project.description && <span className="line-clamp-2 text-fg-body">{project.description}</span>}
      <StatusStackBar
        values={c}
        palette="projects"
        size="sm"
        label={`${countLabel(c.total, 'task')}: ${counts.join(', ') || 'none'}`}
      />
      <span className="flex flex-wrap gap-x-3.5 gap-y-1 text-[13px] text-fg-body">
        {counts.length === 0 && <span className="text-muted">No tasks yet</span>}
        {counts.map((text) => (
          <span key={text}>{text}</span>
        ))}
        {project.archivedCount > 0 && (
          <Tip content="Archived done tasks (not counted above)">
            <span className="text-muted">{project.archivedCount} archived</span>
          </Tip>
        )}
      </span>
      <span className="flex flex-wrap items-center gap-1.5">
        {open > 0 && (
          <Badge mono ring tip="Tasks that are not done yet">
            {open} open
          </Badge>
        )}
        <ProjectVisibilityBadge visibility={project.visibility} chip />
        {orphaned > 0 && (
          <Badge
            tone="red"
            semantic
            icon={<DashedCircleIcon />}
            className="ml-auto"
            tip="Tasks whose agent stopped responding; another agent can claim them"
          >
            {orphaned} orphaned
          </Badge>
        )}
      </span>
      <span className="flex flex-wrap justify-between gap-x-3 gap-y-1 border-t border-divider pt-3 text-[13px] text-muted">
        <span className="inline-flex min-w-0 items-center gap-1.5">
          {summary.state !== 'none' && <Dot tone={SUMMARY_TONE[summary.state]} />}
          <span className="truncate">{summary.text}</span>
        </span>
        {active && <span className="shrink-0">active {active}</span>}
      </span>
    </Link>
  );
}
