import type { ServerEvent } from '@awm/shared';
import type { EventListener } from './events.js';
import { logger } from './log.js';
import { EMBED_EVENT_TYPES, type EmbeddingsService } from './services/embeddings.js';
import { Backoff } from './services/embeddings-client.js';

export const EMBED_DEBOUNCE_MS = 500;
export const EMBED_POLL_MS = 5000;
export const EMBED_SWEEP_MS = 60_000;
export const EMBED_BATCH = 32;
/** A backfill is logged when at least this many docs are pending at its start. */
export const EMBED_BACKFILL_LOG_MIN = 50;
/** Backfill progress is logged every this many docs. */
export const EMBED_PROGRESS_EVERY = 500;

export interface EmbeddingsWorkerOptions {
  /** Delay between a bus event and the next run (default 500 ms). */
  debounceMs?: number;
  /** Poll for docs without a state row (changes by the other process or the CLI never reach this bus; default 5 s). */
  pollMs?: number;
  /** Full hash sweep + orphan prune interval (default 60 s; the first sweep runs once the model answered). */
  sweepMs?: number;
  /** Docs per `runOnce` (default 32). */
  batchSize?: number;
  /** Backoff while the model is unreachable (default 1 s doubling to 5 min). */
  backoff?: Backoff;
  /** Info sink (default logger). */
  log?: (message: string) => void;
  /** Warning sink (default logger); mode `on` reports the model going down / up here. */
  warn?: (message: string) => void;
  /** Clock in ms for the backfill timing (default Date.now). */
  now?: () => number;
}

type WorkerService = Pick<EmbeddingsService, 'config' | 'status' | 'probe' | 'runOnce' | 'markDirty' | 'sweep'>;

/**
 * Keeps `search_vec` in step with `search_docs` (CONTRACT "Search"). Runs only in the leader (one process writes
 * vectors). Waits for the model (probe, with backoff), then embeds dirty docs in batches until none is left; bus events
 * schedule a run after a short debounce, a poll catches rows written by other processes, a slower sweep catches
 * changed hashes and prunes orphan vectors. A failing model is logged once per state change (down / back up) and
 * retried with backoff; nothing escapes the loop, so the server and FTS search keep working. Mode `off` (or sqlite-vec
 * not loaded) never starts. Timers are unref'd.
 */
export function startEmbeddingsWorker(
  embeddings: WorkerService,
  bus: { subscribe(listener: EventListener): () => void },
  opts: EmbeddingsWorkerOptions = {},
): { stop(): void } {
  const { mode, model, url } = embeddings.config;
  const log = opts.log ?? ((m: string) => logger('embeddings').info(m));
  const warn = opts.warn ?? ((m: string) => logger('embeddings').warn(m));
  if (mode === 'off') return { stop() {} };
  if (!embeddings.status().enabled) {
    (mode === 'on' ? warn : log)('embeddings: sqlite-vec is not loaded, semantic search off (FTS only)');
    return { stop() {} };
  }
  const stateLog = mode === 'on' ? warn : log;
  const debounceMs = opts.debounceMs ?? EMBED_DEBOUNCE_MS;
  const pollMs = opts.pollMs ?? EMBED_POLL_MS;
  const sweepMs = opts.sweepMs ?? EMBED_SWEEP_MS;
  const batchSize = opts.batchSize ?? EMBED_BATCH;
  const backoff = opts.backoff ?? new Backoff();
  const now = opts.now ?? Date.now;
  const abort = new AbortController();

  let stopped = false;
  let running = false;
  let rerun = false;
  let ready = false;
  /** null = no state logged yet. */
  let up: boolean | null = null;
  let lastSweepAt = -Infinity;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let dueAt = Infinity;

  const schedule = (ms: number) => {
    if (stopped) return;
    if (running) {
      if (ms <= debounceMs) rerun = true;
      return;
    }
    const at = now() + ms;
    if (timer && at >= dueAt) return;
    if (timer) clearTimeout(timer);
    dueAt = at;
    timer = setTimeout(() => {
      timer = undefined;
      dueAt = Infinity;
      void tick();
    }, ms);
    timer.unref?.();
  };

  const down = (err: unknown) => {
    ready = false;
    if (up !== false) {
      const why = err instanceof Error ? err.message : String(err ?? 'unknown error');
      stateLog(`embeddings: model ${model} at ${url} unavailable (${why}); semantic search waits, FTS keeps working`);
    }
    up = false;
  };
  const backUp = () => {
    if (up === false) stateLog(`embeddings: model ${model} is back; resuming`);
    else if (up === null && mode === 'on') log(`embeddings: model ${model} at ${url} ready`);
    up = true;
    backoff.reset();
  };

  /** Embeds batches until nothing is dirty; logs a backfill sparsely. */
  async function drain() {
    const started = now();
    // The first batch tells whether anything is dirty, so an idle poll costs no extra count over search_docs.
    let done = await embeddings.runOnce(batchSize, { signal: abort.signal });
    if (done === 0 || stopped) return;
    const pendingAtStart = done + embeddings.status({ fresh: true }).pending;
    const logged = pendingAtStart >= EMBED_BACKFILL_LOG_MIN;
    if (logged) log(`embeddings: backfill of ${pendingAtStart} doc(s) started (model ${model})`);
    let nextProgress = EMBED_PROGRESS_EVERY;
    for (;;) {
      // Let requests in between batches (a batch of skipped docs never awaits the network).
      await new Promise<void>((resolve) => setImmediate(resolve));
      if (stopped) return;
      const n = await embeddings.runOnce(batchSize, { signal: abort.signal });
      if (n === 0) break;
      done += n;
      if (logged && done >= nextProgress) {
        log(`embeddings: backfill ${done}/${pendingAtStart}`);
        nextProgress += EMBED_PROGRESS_EVERY;
      }
    }
    if (logged && !stopped)
      log(`embeddings: backfill done, ${done} doc(s) in ${((now() - started) / 1000).toFixed(1)} s`);
  }

  async function tick() {
    if (stopped || running) return;
    running = true;
    rerun = false;
    let next = pollMs;
    try {
      if (!ready) {
        ready = await embeddings.probe();
        if (stopped) return;
        if (!ready) {
          down(embeddings.status().lastError);
          next = backoff.nextDelayMs();
          return;
        }
        backUp();
      }
      if (now() - lastSweepAt >= sweepMs) {
        lastSweepAt = now();
        await embeddings.sweep({ signal: abort.signal });
      }
      await drain();
      if (!stopped) backUp();
    } catch (err) {
      if (stopped) return;
      down(err);
      next = backoff.nextDelayMs();
    } finally {
      running = false;
      if (!stopped) schedule(rerun && ready ? debounceMs : next);
    }
  }

  const unsubscribe = bus.subscribe((event: ServerEvent) => {
    if (!EMBED_EVENT_TYPES.has(event.type)) return;
    embeddings.markDirty(event);
    if (ready) schedule(debounceMs);
  });

  schedule(0);

  return {
    stop() {
      stopped = true;
      abort.abort();
      unsubscribe();
      if (timer) clearTimeout(timer);
      timer = undefined;
    },
  };
}
