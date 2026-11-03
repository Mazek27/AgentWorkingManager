import { z } from 'zod';

/** Effort of one trace row (CONTRACT "Task trace"): the measured subtask effort, or the sum over a child task's steps. */
export const TraceEffortSchema = z.object({
  seconds: z.number().int().nonnegative(),
  inputTokens: z.number().int().nonnegative(),
  outputTokens: z.number().int().nonnegative(),
  cacheReadTokens: z.number().int().nonnegative(),
  /** The model that produced the tokens; null when unknown (or several models in a child task row: the dominant one). */
  model: z.string().nullable(),
  /** USD (4 decimals) from the effective model prices; null when the model has no price. */
  costUsd: z.number().nonnegative().nullable(),
});
export type TraceEffort = z.infer<typeof TraceEffortSchema>;

export const TRACE_NODE_KINDS = ['step', 'task'] as const;

export interface TraceNode {
  /** Subtask id (`kind: 'step'`) or child task id (`kind: 'task'`). */
  id: string;
  kind: (typeof TRACE_NODE_KINDS)[number];
  title: string;
  /** Subtask status, or the child task status. */
  status: string;
  /** `AWM-n` key of a child task row; null for steps. */
  taskKey: string | null;
  /** Agent that started it (name of the first `in_progress` row), else the measuring agent; null when unknown. */
  agentName: string | null;
  /** First `in_progress` change (ISO). */
  start: string;
  /** Last `done` / `blocked` change after the start; null = still open (no end). */
  end: string | null;
  effort: TraceEffort | null;
  /** Subagent steps (agent `<parent>/sub-...`) nested under the parent step; always empty on a `task` row. */
  children: TraceNode[];
}

export const TraceNodeSchema: z.ZodType<TraceNode> = z.lazy(() =>
  z.object({
    id: z.string().min(1),
    kind: z.enum(TRACE_NODE_KINDS),
    title: z.string(),
    status: z.string(),
    taskKey: z.string().nullable(),
    agentName: z.string().nullable(),
    start: z.string(),
    end: z.string().nullable(),
    effort: TraceEffortSchema.nullable(),
    children: z.array(TraceNodeSchema),
  }),
);

/** `GET /api/tasks/:id/trace`. */
export const TaskTraceSchema = z.object({
  taskId: z.string().min(1),
  /** Server time of the read: the right edge for open rows. */
  now: z.string(),
  nodes: z.array(TraceNodeSchema),
});
export type TaskTrace = z.infer<typeof TaskTraceSchema>;
