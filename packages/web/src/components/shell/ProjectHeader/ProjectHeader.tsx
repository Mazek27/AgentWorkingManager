import type { Agent, Project } from '@awm/shared';
import { pageTitleClass } from '@/components/common/PageHeader';
import { OwnerAwayControl } from '@/components/projects/OwnerAwayControl';
import { Button } from '@/components/ui/Button';
import { Tip } from '@/components/ui/Tooltip';
import { projectSubline, projectSublineTip } from '@/lib/nav/nav';
import { cn } from '@/lib/utils';
import { AgentPresence } from './AgentPresence';

/**
 * Project header (spec 2.2): h1 + mono `root · repo` line (the root of this browser's OS, `+N` with several roots; the
 * tooltip lists them all); on the right the one-line agent presence pill (two names + "+N"), the "Owner away" control and the
 * compact "New task" button (`showActions`: Board and List only). On md+ both sides share one row; the subline truncates.
 */
export function ProjectHeader({
  project,
  agents,
  showActions,
  onNewTask,
}: {
  project: Project;
  agents: ReadonlyArray<Agent>;
  showActions: boolean;
  onNewTask?: () => void;
}) {
  const subline = projectSubline(project);
  return (
    <header className="flex flex-wrap items-start justify-between gap-4 md:flex-nowrap">
      <div className="flex min-w-0 flex-col gap-1 md:flex-1">
        <h1 className={cn(pageTitleClass, 'max-md:text-xl')}>{project.name}</h1>
        {subline && (
          <Tip content={projectSublineTip(project)}>
            <p className="truncate font-mono text-xs text-muted max-md:hidden">{subline}</p>
          </Tip>
        )}
      </div>
      {showActions && (
        <div className="flex min-w-0 max-w-full items-center gap-2.5 md:max-w-[60%] md:shrink-0">
          <AgentPresence agents={agents} className="max-md:hidden" />
          <OwnerAwayControl project={project} />
          {onNewTask && (
            <Button variant="primary" size="compact" className="shrink-0" onClick={onNewTask}>
              New task
            </Button>
          )}
        </div>
      )}
    </header>
  );
}
