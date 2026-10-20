import { describe, expect, it } from 'vitest';
import { Backoff, createEmbeddingsClient, EmbedError, embedConfigFromEnv } from './embeddings-client.js';

const cfg = { url: 'http://x:1', model: 'm', timeoutMs: 50, batchSize: 2 };
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

describe('embedConfigFromEnv', () => {
  it('defaults', () => {
    expect(embedConfigFromEnv({})).toEqual({
      enabled: 'auto',
      url: 'http://llm:11434',
      model: 'bge-m3',
      timeoutMs: 30000,
      batchSize: 16,
    });
  });
  it('parses overrides, empty model, trailing slash', () => {
    const c = embedConfigFromEnv({
      AWM_EMBED: 'off',
      AWM_EMBED_URL: 'http://h:1/',
      AWM_EMBED_MODEL: '  ',
      AWM_EMBED_TIMEOUT_MS: '5',
      AWM_EMBED_BATCH: '3',
    });
    expect(c).toEqual({ enabled: 'off', url: 'http://h:1', model: 'bge-m3', timeoutMs: 5, batchSize: 3 });
    expect(embedConfigFromEnv({ AWM_EMBED: 'true' }).enabled).toBe('on');
    expect(embedConfigFromEnv({ AWM_EMBED: '0' }).enabled).toBe('off');
    expect(embedConfigFromEnv({ AWM_EMBED: 'on' }).enabled).toBe('on');
    expect(embedConfigFromEnv({ AWM_EMBED: 'weird' }).enabled).toBe('auto');
  });
});

describe('embeddings client', () => {
  it('batches and preserves order', async () => {
    const calls: string[][] = [];
    const f = (async (_u: unknown, init: RequestInit) => {
      const body = JSON.parse(init.body as string);
      expect(body.truncate).toBe(true);
      calls.push(body.input);
      return json({ embeddings: body.input.map((t: string) => [Number(t), 0]) });
    }) as unknown as typeof fetch;
    const c = createEmbeddingsClient(cfg, { fetch: f });
    const out = await c.embed(['1', '2', '3', '4', '5']);
    expect(calls).toEqual([['1', '2'], ['3', '4'], ['5']]);
    expect(out.map((v) => v[0])).toEqual([1, 2, 3, 4, 5]);
    expect(out[0]).toBeInstanceOf(Float32Array);
  });

  it('timeout is a retryable EmbedError', async () => {
    const f = ((_u: unknown, init: RequestInit) =>
      new Promise((_r, rej) => {
        init.signal!.addEventListener('abort', () => rej(init.signal!.reason));
      })) as unknown as typeof fetch;
    const err = await createEmbeddingsClient(cfg, { fetch: f })
      .embed(['a'])
      .catch((e) => e);
    expect(err).toBeInstanceOf(EmbedError);
    expect(err.retryable).toBe(true);
  });

  it('500 retryable, 400 not', async () => {
    const mk = (s: number) =>
      createEmbeddingsClient(cfg, { fetch: (async () => json({ error: 'boom' }, s)) as unknown as typeof fetch });
    expect(
      await mk(500)
        .embed(['a'])
        .catch((e) => e),
    ).toMatchObject({ retryable: true });
    expect(
      await mk(400)
        .embed(['a'])
        .catch((e) => e),
    ).toMatchObject({ retryable: false });
  });

  it('network error is retryable', async () => {
    const f = (async () => {
      throw new TypeError('fetch failed');
    }) as unknown as typeof fetch;
    expect(
      await createEmbeddingsClient(cfg, { fetch: f })
        .embed(['a'])
        .catch((e) => e),
    ).toMatchObject({ retryable: true });
  });

  it('model not found (404) is not retryable and does not fall back', async () => {
    const urls: string[] = [];
    const f = (async (u: string) => {
      urls.push(u);
      return json({ error: 'model "m" not found, try pulling it first' }, 404);
    }) as unknown as typeof fetch;
    const err = await createEmbeddingsClient(cfg, { fetch: f })
      .embed(['a'])
      .catch((e) => e);
    expect(err).toMatchObject({ retryable: false });
    expect(err.message).toMatch(/not found/);
    expect(urls).toEqual(['http://x:1/api/embed']);
  });

  it('falls back to /api/embeddings on 404', async () => {
    const urls: string[] = [];
    const f = (async (u: string, init: RequestInit) => {
      urls.push(u);
      if (u.endsWith('/api/embed')) return new Response('404 page not found', { status: 404 });
      return json({ embedding: [Number(JSON.parse(init.body as string).prompt), 1] });
    }) as unknown as typeof fetch;
    const c = createEmbeddingsClient(cfg, { fetch: f });
    const out = await c.embed(['1', '2', '3']);
    expect(out.map((v) => v[0])).toEqual([1, 2, 3]);
    expect(urls.filter((u) => u.endsWith('/api/embed')).length).toBe(1);
    await c.embed(['4']);
    expect(urls.filter((u) => u.endsWith('/api/embed')).length).toBe(1); // remembered
  });

  it('dims mismatch and count mismatch throw', async () => {
    const f1 = (async () =>
      json({
        embeddings: [
          [1, 2],
          [1, 2, 3],
        ],
      })) as unknown as typeof fetch;
    await expect(createEmbeddingsClient(cfg, { fetch: f1 }).embed(['a', 'b'])).rejects.toBeInstanceOf(EmbedError);
    const f2 = (async () => json({ embeddings: [[1]] })) as unknown as typeof fetch;
    await expect(createEmbeddingsClient(cfg, { fetch: f2 }).embed(['a', 'b'])).rejects.toThrow(/count mismatch/);
  });

  it('malformed JSON throws EmbedError', async () => {
    const f = (async () => new Response('not json')) as unknown as typeof fetch;
    await expect(createEmbeddingsClient(cfg, { fetch: f }).embed(['a'])).rejects.toBeInstanceOf(EmbedError);
  });

  it('probe never throws', async () => {
    const ok = createEmbeddingsClient(cfg, {
      fetch: (async () => json({ embeddings: [[1, 2, 3]] })) as unknown as typeof fetch,
    });
    expect(await ok.probe()).toEqual({ ok: true, dims: 3 });
    const bad = createEmbeddingsClient(cfg, {
      fetch: (async () => {
        throw new Error('down');
      }) as unknown as typeof fetch,
    });
    const r = await bad.probe();
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/down/);
  });

  it('exposes model and url', () => {
    const c = createEmbeddingsClient({ ...cfg, url: 'http://x:1/' });
    expect([c.model, c.url]).toEqual(['m', 'http://x:1']);
  });
});

describe('Backoff', () => {
  it('grows, caps, resets', () => {
    const b = new Backoff(() => 0.5); // jitter factor 1
    expect([b.nextDelayMs(), b.nextDelayMs(), b.nextDelayMs()]).toEqual([1000, 2000, 4000]);
    expect(b.failures).toBe(3);
    for (let i = 0; i < 20; i++) b.nextDelayMs();
    expect(b.nextDelayMs()).toBe(300000);
    b.reset();
    expect(b.failures).toBe(0);
    expect(b.nextDelayMs()).toBe(1000);
  });
  it('applies +/-20% jitter', () => {
    expect(new Backoff(() => 0).nextDelayMs()).toBe(800);
    expect(new Backoff(() => 1).nextDelayMs()).toBe(1200);
  });
});
