import type { OverviewAgent, OverviewTask } from '@awm/shared';
import { Link } from 'react-router';
import { CardHeader } from '@/components/common/CardHeader';
import { LiveDot } from '@/components/common/LiveDot';
import { Button } from '@/components/ui/Button';
import { cardVariants } from '@/components/ui/Card';
import { Tip } from '@/components/ui/Tooltip';
import { agentStateTitle } from '@/lib/agents/agents';
import { taskHref } from '@/lib/nav/hrefs';
import { agentStateWord } from '@/lib/projects/overview';

const WORD_CLASS = {
  live: 'text-green-text',
  idle: 'text-amber-text',
  waiting: 'text-purple-text',
  stale: 'text-red-text',
} as const;

/** Task key shown right of an agent row: its `KEY-N` key, else `#N`, else nothing. */
function taskKeyLabel(task: OverviewTask): string | null {
  if (task.key) return task.key;
  return task.number == null ? null : `#${task.number}`;
}

/**
 * "Agents" aside of the Overview: one card with an in-card header (`N live`, "All agents" link) and a row per agent:
 * state word (Live / Idle / Waiting on you / Stale) over the agent name, the current task's key at the right (tooltip =
 * task title). Hook-free; the caller applies the fade rule (`visibleAgents`).
 */
export function AgentsAside({
  agents,
  taskOf,
  questionsByAgent,
  now,
  className = '',
}: {
  agents: readonly OverviewAgent[];
  /** Each agent's current task (`currentTaskByAgent`). */
  taskOf: ReadonlyMap<string, OverviewTask>;
  /** Open questions per asking agent id (`questionsByAgent`); a non-empty list = waiting on you. */
  questionsByAgent?: ReadonlyMap<string, ReadonlyArray<unknown>>;
  now: number;
  className?: string;
}) {
  const rows = agents.map((a) => ({ a, ...agentStateWord(a, questionsByAgent?.get(a.id), now) }));
  const live = rows.filter((r) => r.state === 'live').length;
  return (
    <aside
      aria-labelledby="overview-agents"
      className={`${cardVariants({ className: 'overflow-hidden' })} ${className}`}
    >
      <CardHeader
        as="h2"
        id="overview-agents"
        title="Agents"
        count={`${live} live`}
        action={
          <Button asChild variant="link">
            <Link to="/agents">All agents</Link>
          </Button>
        }
      />
      {rows.length === 0 ? (
        <p className="px-4 py-3 text-sm text-muted">No agents connected.</p>
      ) : (
        <ul className="divide-y divide-divider">
          {rows.map(({ a, state, word, duration }) => {
            const task = taskOf.get(a.id);
            const key = task ? taskKeyLabel(task) : null;
            return (
              <li key={a.id} className="flex items-center justify-between gap-2.5 px-4 py-[11px] text-[13px]">
                <div className="flex min-w-0 flex-col gap-[3px]">
                  <span className={`inline-flex items-center gap-1.5 text-xs font-semibold ${WORD_CLASS[state]}`}>
                    <LiveDot state={state} label={agentStateTitle(a, now)} emphasis seenAt={a.lastSeenAt} />
                    {word}
                  </span>
                  <span className={`truncate font-semibold ${state === 'stale' ? 'text-muted' : ''}`}>{a.name}</span>
                </div>
                {task && key && (
                  <Tip content={duration ? `${task.title} (${word.toLowerCase()} ${duration})` : task.title}>
                    <Link to={taskHref(task)} className="shrink-0 font-mono text-[11px] text-muted hover:underline">
                      {key}
                    </Link>
                  </Tip>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </aside>
  );
}
