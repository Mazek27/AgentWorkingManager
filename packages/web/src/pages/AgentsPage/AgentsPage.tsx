import { AGENT_LIVE_WINDOW_MS, AGENT_STALE_AFTER_MS } from '@awm/shared';
import { useMemo, useState } from 'react';
import {
  useAgentCosts,
  useAgents,
  useOverviewSummary,
  useProjects,
  useQuestionsAcross,
  useUpdateTask,
} from '@/api/queries';
import { AgentFlowMap } from '@/components/agents/AgentFlowMap';
import { AgentOutline } from '@/components/agents/AgentOutline';
import type { AgentRowData } from '@/components/agents/AgentRow';
import { AgentsTable } from '@/components/agents/AgentsTable';
import { AgentTree } from '@/components/agents/AgentTree';
import { OrphanedBanner, type OrphanedTask } from '@/components/agents/OrphanedBanner';
import { StateFilter } from '@/components/agents/StateFilter';
import { CrossIcon } from '@/components/common/BadgeIcons';
import { EmptyState } from '@/components/common/EmptyState';
import { AgentTeam } from '@/components/common/illustrations';
import { PageHeader } from '@/components/common/PageHeader';
import { RowsSkeleton } from '@/components/common/RowsSkeleton';
import { SegmentedControl } from '@/components/ui/SegmentedControl';
import { Toggle } from '@/components/ui/Toggle';
import { WorkersSection } from '@/components/workers/WorkersSection';
import { useMediaQuery } from '@/hooks/useMediaQuery';
import { useNarrow } from '@/hooks/useNarrow';
import { useSearchParamState } from '@/hooks/useSearchParamState';
import { useTick } from '@/hooks/useTick';
import { AGENT_FILTERS, type AgentFilter, agentRowState, filterAgents, filterCounts } from '@/lib/agents/agents';
import { questionsByAgent } from '@/lib/inbox/inbox';
import { currentTaskByAgent } from '@/lib/projects/overview';

const HINT_KEY = 'awm.agentsHintDismissed';

function readHintDismissed(): boolean {
  try {
    return localStorage.getItem(HINT_KEY) === '1';
  } catch {
    return false;
  }
}

const minutes = (ms: number) => Math.round(ms / 60_000);

const FILTER_LABEL: Record<AgentFilter, string> = {
  all: '',
  live: 'live ',
  idle: 'idle ',
  stale: 'stale ',
  paused: 'paused ',
};

type AgentsView = 'list' | 'tree';

const VIEW_OPTIONS = [
  { id: 'list', label: 'List' },
  { id: 'tree', label: 'Tree', tip: 'Who started whom, with cost and time per branch' },
] as const satisfies ReadonlyArray<{ id: AgentsView; label: string; tip?: string }>;

function parseView(raw: string | null): AgentsView {
  return raw === 'tree' ? 'tree' : 'list';
}

function parseFilter(raw: string | null): AgentFilter {
  return AGENT_FILTERS.find((f) => f.id === raw)?.id ?? 'all';
}

/**
 * `/agents`: every agent registered through the MCP server, across projects. Filter by state (`?state=live`), list / tree view (`?view=tree`); state, view and the removed toggle are remembered in this browser (scope `agents`) and a URL param wins;
 * an orphaned-tasks banner, the table (state / current task / session / last seen), then the Workers section and a one-sentence
 * footer with the live / idle / stale thresholds.
 */
export function AgentsPage() {
  const [filter, setFilter] = useSearchParamState('state', parseFilter, { default: 'all', persist: 'agents' });
  const [removedParam, setRemovedParam] = useSearchParamState('removed', (raw) => (raw === '1' ? '1' : '0'), {
    default: '0',
    persist: 'agents',
  });
  const [view, setView] = useSearchParamState('view', parseView, { default: 'list', persist: 'agents' });
  const showRemoved = removedParam === '1';
  // The tree also needs the finished subagents of the agents still on the board (branch roll-ups), not every removed one.
  const agents = useAgents({ includeRemoved: showRemoved, removedRelatives: view === 'tree' });
  const costs = useAgentCosts(view === 'tree');
  const costByAgent = useMemo(() => new Map((costs.data ?? []).map((c) => [c.agentId, c.costUsd ?? 0])), [costs.data]);
  const projects = useProjects();
  const overview = useOverviewSummary();
  const open = useQuestionsAcross('open');
  const update = useUpdateTask();
  const now = useTick();
  // The flow map needs room; below `lg` the tree view stays the nested card list.
  const wide = useMediaQuery('(min-width: 1024px)');
  // On a phone the map becomes an outline grouped by project, with the preview in a bottom sheet.
  const narrow = useNarrow();

  // The tree keeps the removed agents it got (finished subagents stay in their branch); the list and the counts do not.
  const everyAgent = agents.data ?? [];
  const all = showRemoved ? everyAgent : everyAgent.filter((a) => a.removedAt === null);
  const counts = filterCounts(all, now);
  const projectName = useMemo(() => new Map((projects.data ?? []).map((p) => [p.id, p.name])), [projects.data]);
  const taskOf = useMemo(() => currentTaskByAgent(overview.data?.tasks ?? []), [overview.data]);
  const byAgent = useMemo(() => questionsByAgent(open.data), [open.data]);
  const toRow = (agent: (typeof all)[number]): AgentRowData => ({
    agent,
    projectName: projectName.get(agent.projectId) ?? '',
    state: agentRowState(agent, byAgent.get(agent.id), now),
    task: taskOf.get(agent.id) ?? null,
    question: byAgent.get(agent.id)?.[0] ?? null,
  });
  const shownIds = new Set(filterAgents(all, filter, now).map((a) => a.id));
  const rows: AgentRowData[] = filterAgents(all, filter, now).map(toRow);
  const treeRows: AgentRowData[] = everyAgent.map(toRow);
  const orphaned = (overview.data?.tasks ?? []).filter(
    (t): t is OrphanedTask => t.orphaned && t.assignedAgent !== null,
  );

  const [hintDismissed, setHintDismissed] = useState(readHintDismissed);
  const dismissHint = () => {
    setHintDismissed(true);
    try {
      localStorage.setItem(HINT_KEY, '1');
    } catch {
      // storage blocked: the hint stays dismissed for this visit only
    }
  };
  const map = view === 'tree' && wide;

  return (
    // The map fills the height the shell leaves (main has 3rem of vertical padding); the other views scroll normally.
    <div className={map ? 'flex h-[calc(100dvh-3rem)] flex-col gap-4' : 'flex flex-col gap-5'}>
      <PageHeader
        title="Agents"
        subtitle="Every agent registered through the MCP server, across projects."
        align="end"
        actions={
          <div className="flex flex-wrap items-center gap-2.5">
            <Toggle pressed={showRemoved} onPressedChange={(on) => setRemovedParam(on ? '1' : '0')}>
              Show removed
            </Toggle>
            <SegmentedControl options={VIEW_OPTIONS} value={view} onChange={setView} aria-label="View" />
            <StateFilter value={filter} counts={counts} onChange={setFilter} />
          </div>
        }
      />

      {orphaned.length > 0 && (
        <OrphanedBanner
          tasks={orphaned}
          now={now}
          pending={update.isPending}
          error={update.error}
          onUnassign={(t) => update.mutate({ id: t.id, projectId: t.projectId, patch: { assignedAgentId: null } })}
        />
      )}

      {agents.isPending ? (
        <RowsSkeleton rows={5} />
      ) : agents.error ? (
        <EmptyState title="Could not load the agents" description={agents.error.message} />
      ) : map ? (
        <div className="min-h-[320px] flex-1 [&>[role=region]]:h-full! [&>[role=region]]:min-h-0!">
          <AgentFlowMap
            rows={treeRows}
            projects={projects.data ?? []}
            isShown={(a) => shownIds.has(a.id)}
            costOf={(id) => costByAgent.get(id)}
            now={now}
            questionsKnown={open.data !== undefined}
          />
        </div>
      ) : view === 'tree' && narrow ? (
        <AgentOutline
          rows={treeRows}
          projects={projects.data ?? []}
          isShown={(a) => shownIds.has(a.id)}
          costOf={(id) => costByAgent.get(id)}
          now={now}
        />
      ) : all.length === 0 ? (
        <EmptyState
          title="No agents yet"
          illustration={<AgentTeam className="h-auto w-full" />}
          description="Agents appear here as soon as a Claude Code session registers through the MCP server (register_agent)."
        />
      ) : view === 'tree' ? (
        <AgentTree rows={treeRows} isShown={(a) => shownIds.has(a.id)} costOf={(id) => costByAgent.get(id)} now={now} />
      ) : (
        <AgentsTable rows={rows} now={now} emptyText={`No ${FILTER_LABEL[filter]}agents right now.`} />
      )}

      <WorkersSection now={now} collapsible={view === 'tree'} />

      {!hintDismissed && (
        <div
          role="note"
          className="flex items-center gap-2.5 rounded-lg border border-line bg-surface px-3 py-2 text-[13px] text-muted"
        >
          <span className="min-w-0 flex-1">
            An agent is live for {minutes(AGENT_LIVE_WINDOW_MS)} minutes after its last call, idle until{' '}
            {minutes(AGENT_STALE_AFTER_MS)} minutes, then stale and its tasks become orphaned.
          </span>
          <button type="button" aria-label="Dismiss" onClick={dismissHint} className="rounded p-1 hover:bg-black/10">
            <CrossIcon />
          </button>
        </div>
      )}
    </div>
  );
}
