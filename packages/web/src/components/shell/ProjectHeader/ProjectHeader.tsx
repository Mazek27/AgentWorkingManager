import type { Agent, Project } from '@awm/shared';
import { projectSubline } from '@/lib/nav';
import { Button } from '@/components/ui/Button';
import { pageTitleClass } from '@/components/common/PageHeader';
import { Tip } from '@/components/ui/Tooltip';
import { AgentPresence } from './AgentPresence';

/**
 * Project header (spec 2.2): h1 + mono `rootPath · repo` line; on the right the agent presence group and the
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
        <h1 className={pageTitleClass}>{project.name}</h1>
        {subline && (
          <Tip content={subline}>
            <p className="truncate font-mono text-xs text-muted">{subline}</p>
          </Tip>
        )}
      </div>
      {showActions && (
        <div className="flex max-w-full flex-wrap items-center gap-2">
          <AgentPresence agents={agents} />
          {onNewTask && (
            <Tip content="New task (n)">
              <Button variant="primary" onClick={onNewTask}>
                New task
              </Button>
            </Tip>
          )}
        </div>
      )}
    </header>
  );
}
