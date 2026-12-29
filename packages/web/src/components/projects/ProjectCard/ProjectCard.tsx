import { type Agent, projectRoots } from '@awm/shared';
import { Link } from 'react-router';
import type { ProjectWithCounts } from '@/api/queries';
import { DashedCircleIcon } from '@/components/common/BadgeIcons';
import { ProjectTypeBadge } from '@/components/projects/ProjectTypeBadge';
import { ProjectVisibilityBadge } from '@/components/projects/ProjectVisibilityBadge';
import { Badge } from '@/components/ui/Badge';
import { Button } from '@/components/ui/Button';
import { cardVariants } from '@/components/ui/Card';
import { Dot } from '@/components/ui/Dot';
import { Icon } from '@/components/ui/Icon';
import { ProjectTile } from '@/components/ui/ProjectTile';
import { StatusStackBar } from '@/components/ui/StatusStackBar';
import { Tip } from '@/components/ui/Tooltip';
import { agentsSummary, lastActiveAt } from '@/lib/agents/agents';
import type { DotTone } from '@/lib/common/tones';
import { countLabel, timeAgo } from '@/lib/format';
import { isWindowsClient, rootFor } from '@/lib/links/editor';
import { taskCountsRow } from '@/lib/projects/projects';
import { cn } from '@/lib/utils';

/** Footer dot of the agents line: green when any agent is live, amber (attention) when only idle ones remain. */
const SUMMARY_TONE: Record<'live' | 'idle', DotTone> = { live: 'live', idle: 'idle-attention' };

/**
 * Project card (spec 3.2, mockup V07): title + visibility chip + right-aligned "N waiting" / "N orphaned" alert chips (hidden at 0), mono root path, description (2 lines),
 * 8px stacked status bar, counts row + archived count, an `N open` Data ring at the end of the counts row, an `N members` Data ring (active members, `memberCount`; hidden when the server omits it) beside it, and a footer with the agents line and "active N ago".
 * `agents` are the project's agents (`groupByProject(useAgents())`), `now` the shared tick.
 */
export function ProjectCard({
  project,
  agents = [],
  now = Date.now(),
  orphaned = 0,
  favorite = false,
  onToggleFavorite,
}: {
  project: ProjectWithCounts;
  agents?: ReadonlyArray<Agent>;
  now?: number;
  /** Open tasks whose agent went stale (`orphanedByProject`); the red chip is hidden at 0. */
  orphaned?: number;
  favorite?: boolean;
  /** Shows the star button (left of the name). */
  onToggleFavorite?: () => void;
}) {
  const c = project.taskCounts;
  const waiting = project.waitingCount ?? project.openQuestions;
  // With several checkouts (CONTRACT "Root paths") the one for this browser's OS; the tooltip lists them all.
  const roots = projectRoots(project);
  const shownRoot = rootFor('', roots, isWindowsClient());
  const counts = taskCountsRow(c);
  const open = c.total - c.done;
  const summary = agentsSummary(agents, now);
  const active = timeAgo(lastActiveAt(project, agents), now);
  const card = (
    <Link
      to={`/projects/${encodeURIComponent(project.id)}`}
      className={cardVariants({
        className:
          'flex min-w-0 flex-col gap-3 p-[18px] text-fg transition-shadow hover:shadow-md focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent',
      })}
    >
      {/* Title row: name + visibility chip, alert chips pushed right (they wrap under the name rather than truncate it). */}
      <span className="flex flex-wrap items-center gap-x-2.5 gap-y-1.5">
        <ProjectTile projectKey={project.key ?? project.name} size="md" empty={c.total === 0} />
        {/* `ml-6` leaves room for the star, which is positioned over the card between the tile and the name. */}
        <span className={cn('min-w-0 break-words text-[17px] font-bold leading-tight', onToggleFavorite && 'ml-6')}>
          {project.name}
        </span>
        <ProjectVisibilityBadge visibility={project.visibility} chip />
        <ProjectTypeBadge project={project} chip />
        {(waiting > 0 || orphaned > 0) && (
          <span className="ml-auto flex shrink-0 items-center gap-1.5">
            {waiting > 0 && (
              <Badge
                tone="purple"
                semantic
                className="shrink-0 px-2.5"
                tip="Open questions and owner actions waiting for you"
              >
                {waiting} waiting
              </Badge>
            )}
            {orphaned > 0 && (
              <Badge
                tone="red"
                semantic
                icon={<DashedCircleIcon />}
                className="shrink-0"
                tip="Tasks whose agent stopped responding; another agent can claim them"
              >
                {orphaned} orphaned
              </Badge>
            )}
          </span>
        )}
      </span>
      {shownRoot && (
        <Tip content={roots.join('\n')}>
          <span className="truncate font-mono text-[11px] text-muted">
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
      <span className="flex items-center gap-2 text-[13px] text-fg-body">
        <span className="min-w-0 flex-1">
          {counts.length === 0 ? <span className="text-muted">No tasks yet</span> : counts.join(', ')}
          {project.archivedCount > 0 && (
            <>
              {counts.length > 0 && ' '}
              <Tip content="Archived done tasks (not counted above)">
                <span className="text-muted">{project.archivedCount} archived</span>
              </Tip>
            </>
          )}
        </span>
        {project.memberCount !== undefined && (
          <Badge mono ring className="ml-auto shrink-0" tip="Active members of this project">
            {countLabel(project.memberCount, 'member')}
          </Badge>
        )}
        {open > 0 && (
          <Badge
            mono
            ring
            className={`shrink-0 ${project.memberCount === undefined ? 'ml-auto' : ''}`}
            tip="Tasks that are not done yet"
          >
            {open} open
          </Badge>
        )}
      </span>
      <span className="flex items-center justify-between gap-3 border-t border-divider pt-3 text-[13px] text-muted">
        <span className="inline-flex min-w-0 items-center gap-1.5">
          {summary.state === 'none' ? (
            <span className="truncate">No agents connected</span>
          ) : (
            <Tip content={summary.names.join(', ')}>
              <span className="inline-flex min-w-0 items-center gap-1.5">
                <Dot tone={SUMMARY_TONE[summary.state]} />
                <span
                  className={`truncate font-semibold ${summary.state === 'live' ? 'text-green-text' : 'text-amber-text'}`}
                >
                  {countLabel(summary.names.length, 'agent')} {summary.state}
                </span>
              </span>
            </Tip>
          )}
        </span>
        {active && <span className="shrink-0 whitespace-nowrap">active {active}</span>}
      </span>
    </Link>
  );
  if (!onToggleFavorite) return card;
  // The star is a sibling of the link, not a child: a button inside an `<a>` is invalid and would navigate.
  return (
    <div className="relative grid min-w-0">
      {card}
      <Tip content={favorite ? 'Remove from favorites' : 'Add to favorites'}>
        <Button
          variant="ghost"
          aria-label={`Favorite ${project.name}`}
          aria-pressed={favorite}
          onClick={onToggleFavorite}
          className="absolute left-[50px] top-[19px] size-7 min-h-0 p-0 aria-pressed:bg-transparent"
        >
          <Icon name="star" className={favorite ? 'fill-current text-yellow-400' : 'text-fg'} />
        </Button>
      </Tip>
    </div>
  );
}
