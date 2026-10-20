/** Embeddings client for an Ollama-compatible server (`/api/embed`, fallback `/api/embeddings`). */

export type EmbedMode = 'auto' | 'on' | 'off';

export interface EmbedConfig {
  enabled: EmbedMode;
  url: string;
  model: string;
  timeoutMs: number;
  batchSize: number;
}

const posInt = (v: string | undefined, def: number): number => {
  const n = Number(v?.trim());
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : def;
};

export function embedConfigFromEnv(env: NodeJS.ProcessEnv = process.env): EmbedConfig {
  const raw = (env.AWM_EMBED ?? '').trim().toLowerCase();
  const enabled: EmbedMode = ['on', '1', 'true'].includes(raw)
    ? 'on'
    : ['off', '0', 'false'].includes(raw)
      ? 'off'
      : 'auto';
  const url = (env.AWM_EMBED_URL?.trim() || 'http://llm:11434').replace(/\/+$/, '');
  const model = env.AWM_EMBED_MODEL?.trim() || 'bge-m3';
  return {
    enabled,
    url,
    model,
    timeoutMs: posInt(env.AWM_EMBED_TIMEOUT_MS, 30000),
    batchSize: posInt(env.AWM_EMBED_BATCH, 16),
  };
}

export class EmbedError extends Error {
  readonly retryable: boolean;
  readonly status?: number;
  constructor(message: string, retryable: boolean, status?: number) {
    super(message);
    this.name = 'EmbedError';
    this.retryable = retryable;
    this.status = status;
  }
}

export interface EmbeddingsClient {
  readonly model: string;
  readonly url: string;
  embed(texts: string[]): Promise<Float32Array[]>;
  probe(): Promise<{ ok: boolean; dims?: number; error?: string }>;
}

type FetchFn = typeof fetch;

export function createEmbeddingsClient(
  cfg: Pick<EmbedConfig, 'url' | 'model' | 'timeoutMs' | 'batchSize'>,
  deps: { fetch?: FetchFn } = {},
): EmbeddingsClient {
  const doFetch = deps.fetch ?? globalThis.fetch;
  const base = cfg.url.replace(/\/+$/, '');
  const batchSize = Math.max(1, Math.floor(cfg.batchSize) || 1);

  async function post(path: string, body: unknown): Promise<{ status: number; json: unknown; text: string }> {
    let res: Response;
    try {
      res = await doFetch(`${base}${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(cfg.timeoutMs),
      });
    } catch (err) {
      const name = (err as { name?: string })?.name;
      const timedOut = name === 'TimeoutError' || name === 'AbortError';
      throw new EmbedError(
        timedOut
          ? `embeddings request timed out after ${cfg.timeoutMs} ms`
          : `embeddings request failed: ${(err as Error)?.message ?? err}`,
        true,
      );
    }
    const text = await res.text().catch(() => '');
    let json: unknown;
    try {
      json = text ? JSON.parse(text) : undefined;
    } catch {
      json = undefined;
    }
    return { status: res.status, json, text };
  }

  const errMessage = (r: { json: unknown; text: string }): string => {
    const e = (r.json as { error?: unknown } | undefined)?.error;
    return typeof e === 'string' ? e : r.text.slice(0, 200);
  };

  function failStatus(path: string, r: { status: number; json: unknown; text: string }): never {
    const msg = errMessage(r);
    if (r.status === 404 && /model.*not found/i.test(msg)) {
      throw new EmbedError(`embedding model "${cfg.model}" not found on ${base} (${msg}); pull it first`, false, 404);
    }
    const retryable = r.status >= 500 || r.status === 429 || r.status === 408;
    throw new EmbedError(`${path} answered ${r.status}${msg ? `: ${msg}` : ''}`, retryable, r.status);
  }

  const toVec = (v: unknown): Float32Array => {
    if (!Array.isArray(v) || v.length === 0 || v.some((x) => typeof x !== 'number')) {
      throw new EmbedError('malformed embedding vector in response', false);
    }
    return Float32Array.from(v as number[]);
  };

  /** null = endpoint missing (404 without "model not found"). */
  async function embedBatch(chunk: string[]): Promise<Float32Array[] | null> {
    const r = await post('/api/embed', { model: cfg.model, input: chunk, truncate: true });
    if (r.status === 404 && !/model.*not found/i.test(errMessage(r))) return null;
    if (r.status < 200 || r.status >= 300) failStatus('/api/embed', r);
    const embs = (r.json as { embeddings?: unknown } | undefined)?.embeddings;
    if (!Array.isArray(embs)) throw new EmbedError('malformed /api/embed response (no embeddings array)', false);
    if (embs.length !== chunk.length) {
      throw new EmbedError(`embedding count mismatch: sent ${chunk.length}, got ${embs.length}`, false);
    }
    return embs.map(toVec);
  }

  async function embedLegacy(text: string): Promise<Float32Array> {
    const r = await post('/api/embeddings', { model: cfg.model, prompt: text });
    if (r.status < 200 || r.status >= 300) failStatus('/api/embeddings', r);
    const emb = (r.json as { embedding?: unknown } | undefined)?.embedding;
    if (emb === undefined) throw new EmbedError('malformed /api/embeddings response (no embedding)', false);
    return toVec(emb);
  }

  let legacy = false;

  async function embed(texts: string[]): Promise<Float32Array[]> {
    const out: Float32Array[] = [];
    for (let i = 0; i < texts.length; i += batchSize) {
      const chunk = texts.slice(i, i + batchSize);
      let vecs: Float32Array[] | null = null;
      if (!legacy) {
        vecs = await embedBatch(chunk);
        if (vecs === null) legacy = true;
      }
      if (vecs === null) {
        vecs = [];
        for (const t of chunk) vecs.push(await embedLegacy(t));
      }
      out.push(...vecs);
    }
    const dims = out[0]?.length;
    if (out.some((v) => v.length !== dims)) throw new EmbedError('embedding dimension mismatch within response', false);
    return out;
  }

  async function probe() {
    try {
      const [v] = await embed(['awm embedding probe']);
      if (!v) return { ok: false, error: 'empty embedding response' };
      return { ok: true, dims: v.length };
    } catch (err) {
      return { ok: false, error: (err as Error)?.message ?? String(err) };
    }
  }

  return { model: cfg.model, url: base, embed, probe };
}

/** Exponential backoff for the worker: 1 s doubling to 5 min, +/-20% jitter. */
export class Backoff {
  failures = 0;
  constructor(
    private readonly random: () => number = Math.random,
    private readonly baseMs = 1000,
    private readonly capMs = 300_000,
  ) {}

  /** Records a failure and returns the delay before the next attempt. */
  nextDelayMs(): number {
    const raw = Math.min(this.capMs, this.baseMs * 2 ** this.failures);
    this.failures += 1;
    const jitter = 1 + (this.random() * 2 - 1) * 0.2;
    return Math.round(raw * jitter);
  }

  reset(): void {
    this.failures = 0;
  }
}
