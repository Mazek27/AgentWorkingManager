import { createHmac } from 'node:crypto';
import http from 'node:http';
import https from 'node:https';
import { isIP } from 'node:net';
import { WEBHOOK_LIMITS, webhookHeaderNameError } from '@awm/shared';
import type { AttemptResult, DeliveryJob } from '../services/webhooks.js';
import { renderBody } from './format.js';
import {
  BlockedAddressError,
  blockedReason,
  guardedLookup,
  type LookupAll,
  targetOf,
  type WebhookPolicy,
} from './ssrf.js';

/** A fully built webhook request (rendered body, signature and custom headers included). */
export interface OutgoingRequest {
  url: string;
  headers: Record<string, string>;
  body: string;
}

/** What the transport saw: status, `Retry-After` and the first bytes of the body. */
export interface TransportResponse {
  status: number;
  retryAfter: string | null;
  /** Up to WEBHOOK_LIMITS.responseReadBytes of the body, decoded as UTF-8. */
  snippet: string;
}

export interface TransportOptions {
  timeoutMs: number;
  policy: WebhookPolicy;
  signal?: AbortSignal;
  /** Name resolution for non-literal hosts (default `dns.lookup`); tests inject one to avoid real DNS. */
  resolve?: LookupAll;
}

/** Sends one request; resolves with the response or rejects (network error, timeout, blocked address, abort). */
export type SendFn = (req: OutgoingRequest, opts: TransportOptions) => Promise<TransportResponse>;

/** A request that can never succeed as configured (bad custom header); not retried. */
export class InvalidRequestError extends Error {
  readonly code = 'EAWMINVALID';
  constructor(message: string) {
    super(message);
    this.name = 'InvalidRequestError';
  }
}

export class TimeoutError extends Error {
  readonly code = 'ETIMEDOUT';
  constructor(ms: number) {
    super(`timeout after ${ms} ms`);
    this.name = 'TimeoutError';
  }
}

/** `sha256=<hex HMAC-SHA256(secret, "<timestamp>.<body>")>` (CONTRACT "Webhooks", signature). */
export function signatureFor(secret: string, timestamp: number | string, body: string): string {
  return `sha256=${createHmac('sha256', secret).update(`${timestamp}.${body}`).digest('hex')}`;
}

/**
 * Builds the request of a claimed delivery: body rendered for the format, `Content-Type`, `User-Agent`,
 * `X-AWM-Event`, `X-AWM-Delivery`, `X-AWM-Timestamp` (unix seconds), `X-AWM-Signature` when a secret is set,
 * the format's headers (ntfy) and then the custom headers. Throws InvalidRequestError for a custom header
 * that is not allowed (validated at save time too).
 */
export function buildRequest(job: DeliveryJob, opts: { nowMs: number; userAgent: string }): OutgoingRequest {
  const rendered = renderBody(job.webhook.format, job.delivery.envelope);
  const timestamp = Math.floor(opts.nowMs / 1000);
  const headers: Record<string, string> = {
    'Content-Type': rendered.contentType,
    'User-Agent': opts.userAgent,
    'X-AWM-Event': job.delivery.event,
    'X-AWM-Delivery': job.delivery.id,
    'X-AWM-Timestamp': String(timestamp),
  };
  if (job.webhook.secret) headers['X-AWM-Signature'] = signatureFor(job.webhook.secret, timestamp, rendered.body);
  Object.assign(headers, rendered.headers);
  for (const [name, value] of Object.entries(job.webhook.headers ?? {})) {
    const problem = webhookHeaderNameError(name);
    if (problem) throw new InvalidRequestError(`invalid header: ${problem}`);
    if (/[\r\n\0]/.test(value)) throw new InvalidRequestError(`invalid header ${name}: CR/LF not allowed`);
    headers[name] = value;
  }
  return { url: job.webhook.url, headers, body: rendered.body };
}

/**
 * Default transport: `node:http(s)` with the SSRF-guarded, pinned DNS lookup, no keep-alive agent, no
 * redirects (Node never follows them), a hard deadline of `timeoutMs` (connect + response) and at most
 * WEBHOOK_LIMITS.responseReadBytes of the response read before the socket is destroyed.
 */
export const httpSend: SendFn = (req, opts) =>
  new Promise<TransportResponse>((resolve, reject) => {
    let u: URL;
    try {
      u = new URL(req.url);
    } catch {
      reject(new InvalidRequestError('invalid URL'));
      return;
    }
    if (u.protocol !== 'http:' && u.protocol !== 'https:') {
      reject(new InvalidRequestError('only http and https URLs are allowed'));
      return;
    }
    const { host, port } = targetOf(u);
    if (isIP(host)) {
      const reason = blockedReason(host, port, opts.policy);
      if (reason) {
        reject(new BlockedAddressError(reason));
        return;
      }
    }
    if (opts.signal?.aborted) {
      reject(opts.signal.reason ?? new Error('aborted'));
      return;
    }
    const body = Buffer.from(req.body, 'utf8');
    const mod = u.protocol === 'https:' ? https : http;
    let settled = false;
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      opts.signal?.removeEventListener('abort', onAbort);
      fn();
    };
    let request: http.ClientRequest;
    try {
      request = mod.request(u, {
        method: 'POST',
        headers: { ...req.headers, 'Content-Length': String(body.length) },
        agent: false,
        lookup: guardedLookup(opts.policy, port, opts.resolve),
      });
    } catch (err) {
      // e.g. a header value Node refuses (non-latin1 characters).
      reject(new InvalidRequestError(err instanceof Error ? err.message : String(err)));
      return;
    }
    const timer = setTimeout(() => {
      const err = new TimeoutError(opts.timeoutMs);
      finish(() => reject(err));
      request.destroy(err);
    }, opts.timeoutMs);
    const onAbort = () => {
      const err = opts.signal?.reason ?? new Error('aborted');
      finish(() => reject(err));
      request.destroy(err instanceof Error ? err : new Error('aborted'));
    };
    opts.signal?.addEventListener('abort', onAbort, { once: true });
    request.on('error', (err) => finish(() => reject(err)));
    request.on('response', (res) => {
      const chunks: Buffer[] = [];
      let size = 0;
      const done = () => {
        const retryAfter = res.headers['retry-after'];
        const snippet = Buffer.concat(chunks).subarray(0, WEBHOOK_LIMITS.responseReadBytes).toString('utf8');
        finish(() =>
          resolve({
            status: res.statusCode ?? 0,
            retryAfter: typeof retryAfter === 'string' ? retryAfter : null,
            snippet,
          }),
        );
        res.destroy();
        request.destroy();
      };
      res.on('data', (chunk: Buffer) => {
        chunks.push(chunk);
        size += chunk.length;
        if (size >= WEBHOOK_LIMITS.responseReadBytes) done();
      });
      res.on('end', done);
      res.on('error', (err) => finish(() => reject(err)));
    });
    request.end(body);
  });

/** `Retry-After` (delta seconds or HTTP date) in ms from `nowMs`, or undefined when absent / unparseable. */
export function parseRetryAfter(value: string | null, nowMs: number): number | undefined {
  if (!value) return undefined;
  const v = value.trim();
  if (/^\d+$/.test(v)) return Number(v) * 1000;
  const at = Date.parse(v);
  return Number.isNaN(at) ? undefined : Math.max(0, at - nowMs);
}

const RETRYABLE_STATUSES = new Set([408, 425, 429]);

/** Classifies an HTTP response: 2xx ok; 408 / 425 / 429 / 5xx retryable; 3xx (not followed) and other 4xx final. */
export function classifyResponse(res: TransportResponse, durationMs: number, nowMs: number): AttemptResult {
  const base = { responseStatus: res.status, snippet: res.snippet || null, durationMs };
  if (res.status >= 200 && res.status < 300) return { ...base, ok: true, retryable: false };
  if (res.status >= 300 && res.status < 400)
    return { ...base, ok: false, retryable: false, error: 'redirect not followed' };
  const retryable = RETRYABLE_STATUSES.has(res.status) || res.status >= 500;
  const result: AttemptResult = { ...base, ok: false, retryable, error: `HTTP ${res.status}` };
  if (res.status === 429 || res.status === 503) {
    const retryAfterMs = parseRetryAfter(res.retryAfter, nowMs);
    if (retryAfterMs !== undefined) result.retryAfterMs = retryAfterMs;
  }
  return result;
}

/** Classifies a transport error: blocked address / invalid request are final, everything else is retryable. */
export function classifyError(err: unknown, durationMs: number): AttemptResult {
  const final = err instanceof BlockedAddressError || err instanceof InvalidRequestError;
  const code = (err as { code?: unknown })?.code;
  const message = err instanceof Error ? err.message : String(err);
  const plain = final || err instanceof TimeoutError || typeof code !== 'string' || message.includes(code);
  const error = plain ? message : `${code as string}: ${message}`;
  return { ok: false, retryable: !final, error, durationMs, responseStatus: null };
}
