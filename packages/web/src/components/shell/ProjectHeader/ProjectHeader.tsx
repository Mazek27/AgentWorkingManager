import type { Agent, Project } from '@awm/shared';
import { projectSubline } from '@/lib/nav';
import { btnPrimary } from '@/lib/ui';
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
        <h1 className="text-2xl font-bold tracking-[-0.01em]">{project.name}</h1>
        {subline && (
          <p className="truncate font-mono text-xs text-muted" title={subline}>
            {subline}
          </p>
        )}
      </div>
      {showActions && (
        <div className="flex max-w-full flex-wrap items-center gap-2">
          <AgentPresence agents={agents} />
          {onNewTask && (
            <button type="button" className={btnPrimary} onClick={onNewTask} title="New task (n)">
              New task
            </button>
          )}
        </div>
      )}
    </header>
  );
}
