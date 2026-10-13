import type { Agent, Project } from '@awm/shared';
import { projectSubline, projectSublineTip } from '@/lib/nav/nav';
import { Button } from '@/components/ui/Button';
import { pageTitleClass } from '@/components/common/PageHeader';
import { cn } from '@/lib/utils';
import { Tip } from '@/components/ui/Tooltip';
import { AgentPresence } from './AgentPresence';

/**
 * Project header (spec 2.2): h1 + mono `root · repo` line (the root of this browser's OS, `+N` with several roots; the
 * tooltip lists them all); on the right the agent presence group and the
 * "New task" button (`showActions`: Board and List only).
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
    <header className="flex flex-wrap items-start justify-between gap-4">
      <div className="flex min-w-0 flex-col gap-1">
        <h1 className={cn(pageTitleClass, 'max-md:text-xl')}>{project.name}</h1>
        {subline && (
          <Tip content={projectSublineTip(project)}>
            <p className="truncate font-mono text-xs text-muted max-md:hidden">{subline}</p>
          </Tip>
        )}
      </div>
      {showActions && (
        <div className="flex max-w-full flex-wrap items-center gap-2">
          <AgentPresence agents={agents} className="max-md:hidden" />
          {onNewTask && (
            <Button variant="primary" onClick={onNewTask}>
              New task
            </Button>
          )}
        </div>
      )}
    </header>
  );
}
