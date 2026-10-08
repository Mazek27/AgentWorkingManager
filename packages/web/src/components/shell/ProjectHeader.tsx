import type { Agent, Project } from '@awm/shared';
import { useTick } from '../../hooks/useTick';
import { projectSubline } from '../../lib/nav';
import { btnPrimary } from '../../lib/ui';
import { Dot } from '../ui/Dot';
import { agentState, agentStateTitle } from '@/lib/agents';
import type { DotTone } from '@/lib/tones';

const PRESENCE_TONE: Record<ReturnType<typeof agentState>, DotTone> = { live: 'live', idle: 'idle', stale: 'stale' };

/** Stale agents last; otherwise the server order (newest seen first). */
export const staleLast = (agents: ReadonlyArray<Agent>): Agent[] => [
  ...agents.filter((a) => !a.staleAt),
  ...agents.filter((a) => a.staleAt),
];

/** White bordered pill listing the project's agents: 8px dot + name, idle / stale agents muted. */
export function AgentPresence({ agents }: { agents: ReadonlyArray<Agent> }) {
  const now = useTick();
  if (agents.length === 0) return null;
  return (
    <div
      className="flex max-w-full flex-wrap items-center gap-x-3 gap-y-1 rounded-ctl border border-line bg-surface px-3 py-1.5 text-[13px]"
      aria-label="Agents"
    >
      {staleLast(agents).map((a) => {
        const state = agentState(a, now);
        return (
          <span key={a.id} className={`inline-flex items-center gap-1.5 ${state === 'live' ? 'text-fg' : 'text-muted'}`}>
            <Dot tone={PRESENCE_TONE[state]} title={agentStateTitle(a, now)} />
            {a.name}
          </span>
        );
      })}
    </div>
  );
}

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
