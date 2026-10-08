/**
 * REST client side of the `awm task` / `awm status` commands: base URL resolution, one `apiCall`
 * helper and the injectable context that lets tests drive the CLI through `app.request`.
 */

/** Everything the CLI touches outside its own logic; `defaultCliContext()` wires it to the process. */
export interface CliContext {
  fetch: (url: string, init?: RequestInit) => Promise<Response>;
  cwd: string;
  env: Record<string, string | undefined>;
  stdout: (text: string) => void;
  stderr: (text: string) => void;
  /** Reads all of stdin (for `awm task note <id> -`). */
  readStdin: () => Promise<string>;
  /** Terminal width for truncating titles (default 100). */
  columns?: number;
  /** Platform for path comparison (default `process.platform`). */
  platform?: NodeJS.Platform;
}

/** Options shared by every REST-based command. */
export interface CommonOptions {
  url?: string;
  project?: string;
  agent?: string;
}

/** A user-facing failure: `message` goes to stderr, `exitCode` 1 = domain/HTTP error, 2 = usage or server unreachable. */
export class CliError extends Error {
  constructor(
    message: string,
    readonly exitCode: 1 | 2 = 1,
  ) {
    super(message);
    this.name = 'CliError';
  }
}

export const DEFAULT_TIMEOUT_MS = 5000;
export const STATUS_TIMEOUT_MS = 800;

/** `--url` > `AWM_URL` > `http://localhost:${AWM_PORT ?? 4000}`; strips trailing `/` and `/mcp` (as the plugin's `baseUrl`). */
export function resolveBaseUrl(opts: Pick<CommonOptions, 'url'>, env: CliContext['env']): string {
  const raw = (opts.url || env.AWM_URL || `http://localhost:${env.AWM_PORT || 4000}`).trim();
  return raw.replace(/\/+$/, '').replace(/\/mcp$/, '');
}

/** `--agent` > `AWM_AGENT_ID`; undefined when neither is set (a human). */
export function resolveAgentId(opts: Pick<CommonOptions, 'agent'>, env: CliContext['env']): string | undefined {
  const id = (opts.agent ?? env.AWM_AGENT_ID ?? '').trim();
  return id || undefined;
}

export interface ApiRequest {
  method?: 'GET' | 'POST' | 'PATCH';
  path: string;
  body?: unknown;
  agentId?: string;
  timeoutMs?: number;
}

/** Bound client for one command run. */
export interface Api {
  baseUrl: string;
  agentId: string | undefined;
  call<T>(req: ApiRequest): Promise<T>;
}

export function createApi(ctx: CliContext, opts: CommonOptions, timeoutMs = DEFAULT_TIMEOUT_MS): Api {
  const baseUrl = resolveBaseUrl(opts, ctx.env);
  const agentId = resolveAgentId(opts, ctx.env);
  return {
    baseUrl,
    agentId,
    call: <T>(req: ApiRequest) => apiCall<T>(ctx, baseUrl, { timeoutMs, agentId, ...req }),
  };
}

/**
 * One JSON request. Network failures and timeouts -> `CliError(..., 2)` with a start hint; HTTP errors ->
 * `CliError(<server error text>, 1)`. Sends `x-awm-agent-id` when an agent id is set.
 */
export async function apiCall<T>(ctx: CliContext, baseUrl: string, req: ApiRequest): Promise<T> {
  const headers: Record<string, string> = {};
  if (req.body !== undefined) headers['content-type'] = 'application/json';
  if (req.agentId) headers['x-awm-agent-id'] = req.agentId;
  let res: Response;
  try {
    res = await ctx.fetch(baseUrl + req.path, {
      method: req.method ?? 'GET',
      headers,
      ...(req.body === undefined ? {} : { body: JSON.stringify(req.body) }),
      signal: AbortSignal.timeout(req.timeoutMs ?? DEFAULT_TIMEOUT_MS),
    });
  } catch {
    throw new CliError(`AWM server not reachable at ${baseUrl} (start it with: awm serve)`, 2);
  }
  const text = await res.text().catch(() => '');
  if (!res.ok) throw new CliError(errorMessage(res.status, text), 1);
  if (!text) return undefined as T;
  try {
    return JSON.parse(text) as T;
  } catch {
    throw new CliError(`Unexpected response from ${baseUrl}${req.path} (is this an AWM server?)`, 1);
  }
}

/** `{error, details?}` -> `error` (plus the first validation issue); anything else -> `HTTP <status>`. */
function errorMessage(status: number, text: string): string {
  try {
    const body = JSON.parse(text) as { error?: unknown; details?: unknown };
    if (typeof body.error === 'string') {
      const issue = Array.isArray(body.details) ? (body.details[0] as { message?: unknown; path?: unknown } | undefined) : undefined;
      if (issue && typeof issue.message === 'string') {
        const where = Array.isArray(issue.path) && issue.path.length ? `${issue.path.join('.')}: ` : '';
        return `${body.error}: ${where}${issue.message}`;
      }
      return body.error;
    }
  } catch {
    // not JSON
  }
  return `HTTP ${status}${text ? `: ${text.slice(0, 200)}` : ''}`;
}

/** Wires the context to the current process. */
export function defaultCliContext(): CliContext {
  return {
    fetch: (url, init) => fetch(url, init),
    cwd: process.cwd(),
    env: process.env,
    stdout: (t) => process.stdout.write(t),
    stderr: (t) => process.stderr.write(t),
    readStdin: async () => {
      const chunks: Buffer[] = [];
      for await (const chunk of process.stdin) chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : (chunk as Buffer));
      return Buffer.concat(chunks).toString('utf8');
    },
    ...(process.stdout.columns ? { columns: process.stdout.columns } : {}),
    platform: process.platform,
  };
}
