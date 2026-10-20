// $.state contract of the AWM monitor pane (plugin "awm"). Self-contained: no imports.

export type MonitorAgentStatus = 'pending' | 'running' | 'waiting' | 'idle' | 'completed' | 'failed' | 'killed';

export type MonitorAgent = {
  id: string;
  type: string;
  description: string;
  status: MonitorAgentStatus;
  startedAt: number;
  endedAt?: number;
  parentId?: string;
  model?: string;
  subtaskTitle?: string;
};

export type ToolRow = {
  id: string;
  tool: string;
  startedAt: number;
  doneAt?: number;
  isError?: boolean;
};

export type MonitorTokenUsage = {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
};

export type MonitorSession = {
  model?: string;
  turnId?: string;
  turnStartedAt?: number;
  turnsDone: number;
  lastTurn?: { usage: MonitorTokenUsage; endedAt: number; reason: string };
  totals: MonitorTokenUsage;
  costUsd?: number;
  contextPercent?: number;
  contextTokens?: number;
  contextWindow?: number;
  /** the last 12 tool calls */
  tools: ToolRow[];
};

export type BoardSubtask = { title: string; status: string };

export type BoardTask = {
  id: string;
  taskKey: string;
  title: string;
  status: string;
  priority: string;
  subtaskCounts: Record<string, number>;
  /** open ones first, max 20 */
  subtasks: BoardSubtask[];
  openQuestions: number;
  assignedAgent: { name: string; staleAt?: string };
};

export type BoardSnapshot = {
  fetchedAt: number;
  ok: boolean;
  error?: string;
  task?: BoardTask;
  inboxUnread?: number;
  control?: 'paused' | 'stopping';
};

declare module 'claude-code' {
  interface PluginState {
    awm: {
      monitorAgents: Record<string, MonitorAgent>;
      monitorSession: MonitorSession;
      monitorBoard: BoardSnapshot | null;
      monitorOpen: boolean;
      /** bumped by the 2 s tick while the pane is placed and a clock-driven row shows (running turn, stale countdown) */
      monitorTick: number;
    };
  }
}
