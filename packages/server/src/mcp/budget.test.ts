import type { AddressInfo } from 'node:net';
import type { RegisterAgentResult, TaskBudget, TaskDetail } from '@awm/shared';
import { type ServerType, serve } from '@hono/node-server';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { Hono } from 'hono';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { openDb } from '../db/index.js';
import { EventBus } from '../events.js';
import { createServices } from '../services/index.js';
import { createMcpHandler, type McpHandler } from './index.js';

let sqlite: ReturnType<typeof openDb>['sqlite'];
let handler: McpHandler;
let httpServer: ServerType;
let client: Client;

beforeAll(async () => {
  const opened = openDb(':memory:');
  sqlite = opened.sqlite;
  handler = createMcpHandler(createServices(opened.db, new EventBus()));
  const app = new Hono();
  app.all('/mcp', (c) => handler.handle(c.req.raw));
  const port = await new Promise<number>((resolve) => {
    httpServer = serve({ fetch: app.fetch, port: 0, hostname: '127.0.0.1' }, (info: AddressInfo) => resolve(info.port));
  });
  client = new Client({ name: 'awm-test', version: '0.0.0' });
  await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`)));
});

afterAll(async () => {
  await client?.close();
  await handler?.close();
  await new Promise<void>((resolve) => httpServer.close(() => resolve()));
  sqlite?.close();
});

async function call<T>(name: string, args: Record<string, unknown>): Promise<T> {
  const res = (await client.callTool({ name, arguments: args })) as CallToolResult;
  if (res.isError) throw new Error(`${name} failed: ${JSON.stringify(res.content)}`);
  return res.structuredContent as T;
}

type WithBudget = { budget?: TaskBudget };

describe('MCP budget block (CONTRACT "Budgets")', () => {
  it('get_task, claim_task and update_subtask carry budget {limit, spent, pct} only when a budget applies', async () => {
    const a = await call<RegisterAgentResult>('register_agent', { name: 'budget-agent', project: 'BudgetDemo' });
    const plain = await call<TaskDetail>('create_task', {
      projectId: a.projectId,
      title: 'No budget',
      subtasks: [{ title: 'Step' }],
    });
    const plainClaim = await call<WithBudget>('claim_task', { taskId: plain.id, agentId: a.agentId });
    expect(plainClaim).not.toHaveProperty('budget');
    expect(await call<WithBudget>('get_task', { taskId: plain.id, agentId: a.agentId })).not.toHaveProperty('budget');
    const plainSub = await call<WithBudget>('update_subtask', {
      subtaskId: plain.subtasks[0]!.id,
      agentId: a.agentId,
      effort: { seconds: 60, inputTokens: 1_000_000, model: 'claude-opus-4-5' },
    });
    expect(plainSub).not.toHaveProperty('budget');

    const budgeted = await call<TaskDetail>('create_task', {
      projectId: a.projectId,
      title: 'With budget',
      budgetUsd: 5,
      subtasks: [{ title: 'Step' }],
    });
    const claimed = await call<WithBudget>('claim_task', { taskId: budgeted.id, agentId: a.agentId });
    expect(claimed.budget).toEqual({ limit: 5, spent: 0, pct: 0 });
    const updated = await call<WithBudget & { id: string }>('update_subtask', {
      subtaskId: budgeted.subtasks[0]!.id,
      agentId: a.agentId,
      effort: { seconds: 60, inputTokens: 820_000, model: 'claude-opus-4-5' },
    });
    expect(updated.id).toBe(budgeted.subtasks[0]!.id);
    expect(updated.budget).toEqual({ limit: 5, spent: 4.1, pct: 82 });
    const brief = await call<WithBudget>('get_task', { taskId: budgeted.id, agentId: a.agentId });
    expect(brief.budget).toEqual({ limit: 5, spent: 4.1, pct: 82 });
    const full = await call<WithBudget & TaskDetail>('get_task', {
      taskId: budgeted.id,
      agentId: a.agentId,
      view: 'full',
    });
    expect(full.budget).toEqual({ limit: 5, spent: 4.1, pct: 82 });
    expect(full.activity.filter((r) => r.type === 'task.budget_warned')).toHaveLength(1);
    expect(full.noteEntries.map((n) => n.body)).toContain(
      'budget: 82% of $5.00 used ($4.10 spent, 80% threshold reached)',
    );
    expect(full.status).toBe('in_progress');
    expect(full.questions).toHaveLength(0);
  });
});
