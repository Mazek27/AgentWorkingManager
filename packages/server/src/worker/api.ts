/**
 * Typed REST client of `awm worker` over `cli/client.ts` (`createApi`: base URL, token, timeouts, `CliError`).
 * Every call names its agent explicitly (the slot agent, or `undefined` = a human), so `AWM_AGENT_ID` in the
 * environment never leaks into a request. Routes: CONTRACT "REST API" and "Workers".
 */
import type {
  AgentControl,
  ClaimTaskResult,
  LabelWithCount,
  Project,
  ProjectWithCounts,
  RegisterWorkerInput,
  RegisterWorkerResult,
  RotateAgentSecretResult,
  StartWorkerRunInput,
  TaskDetail,
  TaskWithCounts,
  UpdateWorkerRunInput,
  Worker,
  WorkerRun,
} from '@awm/shared';
import { type Api, type CliContext, CliError, type CommonOptions, createApi, resolveToken } from '../cli/client.js';

export interface Health {
  status: string;
  name: string;
  serverVersion?: string;
  protocolVersion?: number;
}

export interface WorkerApi {
  baseUrl: string;
  /** The API token the worker uses (passed on to the Claude session as `AWM_TOKEN`); undefined = none. */
  token: string | undefined;
  health(): Promise<Health>;
  listWorkers(projectId?: string): Promise<Worker[]>;
  projects(): Promise<ProjectWithCounts[]>;
  labels(projectId: string): Promise<LabelWithCount[]>;
  /** Turns the project's review gate on, as a human (no agent header). */
  setReviewGate(projectId: string): Promise<Project>;
  register(input: RegisterWorkerInput): Promise<RegisterWorkerResult>;
  /**
   * Remembers the secret of a slot agent (CONTRACT "Agent credentials"): every later call that names the agent sends
   * it as `x-awm-agent-secret`. Kept in memory only.
   */
  useAgentSecret?(agentId: string, secret: string): void;
  /** `POST /api/agents/:id/secret` as a human (admin token / local owner): a new secret when registration withheld it. */
  rotateAgentSecret?(agentId: string): Promise<RotateAgentSecretResult>;
  stopped(agentId: string, reason: string): Promise<void>;
  /** The agent's pause / stop state; null when the server answers 204 (older than protocol 30). */
  heartbeat(agentId: string): Promise<AgentControl | null>;
  stopAck(agentId: string, releasedTaskIds: string[]): Promise<void>;
  /** Live tasks of the project carrying the label, status todo or in_progress. */
  listTasks(projectId: string, labelId: string): Promise<TaskWithCounts[]>;
  getTask(taskId: string): Promise<TaskDetail>;
  claim(agentId: string, taskId: string): Promise<ClaimTaskResult>;
  release(agentId: string, taskId: string, note?: string): Promise<TaskDetail>;
  addNote(agentId: string, taskId: string, text: string): Promise<void>;
  updateTask(agentId: string, taskId: string, patch: Record<string, unknown>): Promise<TaskDetail>;
  startRun(agentId: string, input: StartWorkerRunInput): Promise<WorkerRun>;
  updateRun(agentId: string, runId: string, input: UpdateWorkerRunInput): Promise<WorkerRun>;
  runsOf(taskId: string): Promise<WorkerRun[]>;
}

/** HTTP status of a failed call (`CliError.status`), else undefined (network error, bug). */
export function httpStatus(err: unknown): number | undefined {
  return err instanceof CliError ? err.status : undefined;
}

const enc = encodeURIComponent;

/** Wraps a bound `Api`; `token` is only reported (the bound `Api` already sends it). */
export function workerApiFrom(api: Api, token: string | undefined): WorkerApi {
  const asHuman = { agentId: undefined };
  const secrets = new Map<string, string>();
  /** The request fields of a call acting as `agentId`: the agent header plus its secret once known. */
  const as = (agentId: string) => {
    const agentSecret = secrets.get(agentId);
    return agentSecret ? { agentId, agentSecret } : { agentId };
  };
  return {
    baseUrl: api.baseUrl,
    token,
    health: () => api.call<Health>({ path: '/api/health', ...asHuman }),
    listWorkers: (projectId) =>
      api.call<Worker[]>({ path: `/api/workers${projectId ? `?projectId=${enc(projectId)}` : ''}`, ...asHuman }),
    projects: () => api.call<ProjectWithCounts[]>({ path: '/api/projects', ...asHuman }),
    labels: (projectId) => api.call<LabelWithCount[]>({ path: `/api/projects/${enc(projectId)}/labels`, ...asHuman }),
    setReviewGate: (projectId) =>
      api.call<Project>({
        method: 'PATCH',
        path: `/api/projects/${enc(projectId)}`,
        body: { reviewRequired: true },
        ...asHuman,
      }),
    register: (input) =>
      api.call<RegisterWorkerResult>({ method: 'POST', path: '/api/workers/register', body: input, ...asHuman }),
    useAgentSecret: (agentId, secret) => {
      secrets.set(agentId, secret);
    },
    rotateAgentSecret: (agentId) =>
      api.call<RotateAgentSecretResult>({ method: 'POST', path: `/api/agents/${enc(agentId)}/secret`, ...asHuman }),
    stopped: (agentId, reason) =>
      api.call<void>({
        method: 'POST',
        path: `/api/workers/${enc(agentId)}/stopped`,
        body: { reason: reason.slice(0, 500) },
        ...as(agentId),
      }),
    heartbeat: async (agentId) =>
      (await api.call<AgentControl | undefined>({
        method: 'POST',
        path: `/api/agents/${enc(agentId)}/heartbeat`,
        ...as(agentId),
      })) ?? null,
    stopAck: (agentId, releasedTaskIds) =>
      api.call<void>({
        method: 'POST',
        path: `/api/agents/${enc(agentId)}/stop-ack`,
        body: { releasedTaskIds },
        ...as(agentId),
      }),
    listTasks: (projectId, labelId) =>
      api.call<TaskWithCounts[]>({
        path: `/api/projects/${enc(projectId)}/tasks?label=${enc(labelId)}&status=todo,in_progress`,
        ...asHuman,
      }),
    getTask: (taskId) => api.call<TaskDetail>({ path: `/api/tasks/${enc(taskId)}`, ...asHuman }),
    claim: (agentId, taskId) =>
      api.call<ClaimTaskResult>({ method: 'POST', path: `/api/tasks/${enc(taskId)}/claim`, ...as(agentId) }),
    release: (agentId, taskId, note) =>
      api.call<TaskDetail>({
        method: 'POST',
        path: `/api/tasks/${enc(taskId)}/release`,
        body: note ? { note } : {},
        ...as(agentId),
      }),
    addNote: (agentId, taskId, text) =>
      api.call<void>({ method: 'POST', path: `/api/tasks/${enc(taskId)}/notes`, body: { text }, ...as(agentId) }),
    updateTask: (agentId, taskId, patch) =>
      api.call<TaskDetail>({ method: 'PATCH', path: `/api/tasks/${enc(taskId)}`, body: patch, ...as(agentId) }),
    startRun: (agentId, input) =>
      api.call<WorkerRun>({ method: 'POST', path: `/api/workers/${enc(agentId)}/runs`, body: input, ...as(agentId) }),
    updateRun: (agentId, runId, input) =>
      api.call<WorkerRun>({ method: 'PATCH', path: `/api/worker-runs/${enc(runId)}`, body: input, ...as(agentId) }),
    runsOf: (taskId) => api.call<WorkerRun[]>({ path: `/api/tasks/${enc(taskId)}/worker-runs`, ...asHuman }),
  };
}

/** The worker's client for this process (`--url` / `--token` / env, as every REST command). */
export function createWorkerApi(ctx: CliContext, opts: CommonOptions, timeoutMs = 15_000): WorkerApi {
  return workerApiFrom(createApi(ctx, { ...opts, agent: undefined }, timeoutMs), resolveToken(opts, ctx.env));
}
