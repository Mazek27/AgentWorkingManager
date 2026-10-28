import type { ProjectMetrics } from '@awm/shared';
import { Link } from 'react-router';
import { SectionCard } from '@/components/common/SectionCard';
import { MetricsRow } from '@/components/metrics/MetricsRow';
import { ModelEffortTable } from '@/components/metrics/StepEffortCard/ModelEffortTable';
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/components/ui/Collapsible';
import { Tip } from '@/components/ui/Tooltip';
import { taskPath } from '@/lib/nav/hrefs';
import { formatUsd } from '@/lib/tasks/effort';

type Effort = ProjectMetrics['effort'];

const NUM = 'min-w-14 shrink-0 whitespace-nowrap text-right font-mono text-[11px] tabular-nums text-muted';

/**
 * "Cost" card: estimated USD of the window from the captured tokens and the price table (`effort.cost`): the total, the
 * per-model table, the per-agent and top-task lists and a collapsible effective price table. Hidden when the server sent
 * no cost block (older server); an empty state when nothing in the window could be priced.
 */
export function CostCard({ effort, projectId }: { effort: Effort; projectId: string }) {
  const cost = effort.cost;
  if (!cost) return null;
  const agents = effort.agents.filter((a) => a.costUsd != null).sort((a, b) => (b.costUsd ?? 0) - (a.costUsd ?? 0));
  return (
    <SectionCard title="Cost" headingId="metrics-cost" padding="sm" className="min-w-0 gap-0 pb-1.5">
      {cost.pricedEntries === 0 ? (
        <p className="text-[13px] text-muted">No priced token usage in this window</p>
      ) : (
        <div className="flex flex-col gap-3">
          <Tip content="Estimate from the captured tokens (cache writes priced as input)">
            <p className="font-mono text-[22px] font-semibold tabular-nums" data-testid="cost-total">
              {formatUsd(cost.totalUsd)}
            </p>
          </Tip>
          {effort.models.length > 0 && <ModelEffortTable rows={effort.models} caption="Per model" />}
          {agents.length > 0 && (
            <div>
              <h3 className="pb-1 text-[13px] font-semibold">Per agent</h3>
              <ul className="flex flex-col">
                {agents.map((a) => (
                  <MetricsRow key={a.agentId ?? 'ui'} title={a.name}>
                    <span className={NUM}>{formatUsd(a.costUsd ?? 0)}</span>
                  </MetricsRow>
                ))}
              </ul>
            </div>
          )}
          {cost.tasks.length > 0 && (
            <div>
              <h3 className="pb-1 text-[13px] font-semibold">Top tasks</h3>
              <ul className="flex flex-col">
                {cost.tasks.map((t) => (
                  <MetricsRow
                    key={t.taskId}
                    rowKey={t.taskKey}
                    title={
                      <Tip content={t.title}>
                        <Link to={taskPath(projectId, t.taskId)} className="hover:text-accent">
                          {t.title}
                        </Link>
                      </Tip>
                    }
                  >
                    {t.budgetUsd != null && (
                      <Tip content={`Budget ${formatUsd(t.budgetUsd)}`}>
                        <span
                          className={`${NUM} ${t.costUsd >= t.budgetUsd ? 'text-red-text' : t.costUsd >= t.budgetUsd * 0.8 ? 'text-amber-text' : ''}`}
                          data-testid="cost-budget"
                        >
                          of {formatUsd(t.budgetUsd)} ({Math.floor((t.costUsd * 100) / t.budgetUsd)}%)
                        </span>
                      </Tip>
                    )}
                    <span className={NUM}>{formatUsd(t.costUsd)}</span>
                  </MetricsRow>
                ))}
              </ul>
            </div>
          )}
        </div>
      )}
      <p className="mt-2 text-[11px] text-muted" data-testid="cost-footnote">
        {cost.pricedEntries} priced, {cost.unpricedEntries} unpriced entries · prices:{' '}
        {cost.source === 'env' ? 'custom (environment)' : 'built-in defaults'}
      </p>
      <Collapsible className="mt-1.5 border-t border-line pt-2">
        <CollapsibleTrigger className="self-start">Price table (USD per 1M tokens)</CollapsibleTrigger>
        <CollapsibleContent forceMount className="mt-2 data-[state=closed]:hidden">
          <table className="w-full border-collapse text-[12px]">
            <thead>
              <tr className="text-muted">
                <th className="py-1 text-left font-semibold">Model</th>
                <th className="py-1 text-right font-semibold">Input</th>
                <th className="py-1 text-right font-semibold">Output</th>
                <th className="py-1 text-right font-semibold">Cache read</th>
              </tr>
            </thead>
            <tbody>
              {cost.prices.map((p) => (
                <tr key={p.model} className="border-t border-line font-mono tabular-nums">
                  <td className="py-1 text-left">{p.model}</td>
                  <td className="py-1 text-right">{p.input}</td>
                  <td className="py-1 text-right">{p.output}</td>
                  <td className="py-1 text-right">{p.cacheRead}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </CollapsibleContent>
      </Collapsible>
    </SectionCard>
  );
}
