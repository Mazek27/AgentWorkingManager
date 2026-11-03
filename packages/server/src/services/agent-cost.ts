import { type AgentCost, type Effort, effortCostUsd, type ModelPrices, priceForModel } from '@awm/shared';
import { and, eq, isNotNull, isNull } from 'drizzle-orm';
import { subtasks, tasks } from '../db/schema.js';
import type { ServiceContext } from './context.js';
import { getModelPrices } from './model-prices.js';

const round4 = (n: number) => Math.round(n * 10_000) / 10_000;

export interface AgentCostRow {
  projectId: string;
  effort: Effort;
}

/** Sums the efforts per measuring agent (efforts without an agent are skipped); cost over the priced entries only. */
export function buildAgentCosts(rows: readonly AgentCostRow[], prices: Readonly<ModelPrices>): AgentCost[] {
  const by = new Map<string, { projectId: string; entries: number; seconds: number; usd: number; priced: number }>();
  for (const { projectId, effort: e } of rows) {
    if (!e.agentId) continue;
    const g = by.get(e.agentId) ?? { projectId, entries: 0, seconds: 0, usd: 0, priced: 0 };
    g.entries++;
    g.seconds += e.seconds;
    const p = priceForModel(prices, e.model);
    if (p) {
      g.usd += effortCostUsd(e, p.price);
      g.priced++;
    }
    by.set(e.agentId, g);
  }
  return [...by]
    .map(([agentId, g]) => ({
      agentId,
      projectId: g.projectId,
      entries: g.entries,
      seconds: g.seconds,
      costUsd: g.priced > 0 ? round4(g.usd) : null,
    }))
    .sort((a, b) => a.agentId.localeCompare(b.agentId));
}

/** Measured effort per agent over all time, from the live subtasks of live tasks (CONTRACT "Agent effort"). */
export function createAgentCostService(ctx: ServiceContext) {
  const { db } = ctx;

  function list(): AgentCost[] {
    const rows = db
      .select({ projectId: tasks.projectId, effort: subtasks.effort })
      .from(subtasks)
      .innerJoin(tasks, eq(subtasks.taskId, tasks.id))
      .where(and(isNull(tasks.deletedAt), isNull(subtasks.deletedAt), isNotNull(subtasks.effort)))
      .all()
      .filter((r): r is AgentCostRow => r.effort !== null);
    return buildAgentCosts(rows, getModelPrices().prices);
  }
  return { list };
}
export type AgentCostService = ReturnType<typeof createAgentCostService>;
