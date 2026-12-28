import { existsSync, readFileSync } from 'node:fs';
import { basename } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { afterAll, beforeAll, expect, it } from 'vitest';
import type { ZodType } from 'zod';
import { dumpDb } from './dbdump.js';
import { type ApiResult, startTarget, type Target, type WsClient } from './harness.js';
import { type NormaliseOptions, Normaliser } from './normalise.js';
import { comparable } from './pg.js';

/** One server per test file; call at the top of a `*.parity.ts` file. */
export function useTarget(extraEnv: Record<string, string> = {}): () => Target {
  let target: Target | undefined;
  beforeAll(async () => {
    target = await startTarget(extraEnv);
  });
  afterAll(async () => {
    await target?.dispose();
  });
  return () => {
    if (!target) throw new Error('target not started');
    return target;
  };
}

export interface Scenario {
  target: Target;
  /** REST call, recorded in the transcript. `schema` (a zod schema of `@awm/shared`) must accept the body of a 2xx answer. */
  rest(
    method: string,
    path: string,
    body?: unknown,
    opts?: { schema?: ZodType; headers?: Record<string, string> },
  ): Promise<ApiResult>;
  /** MCP `tools/call`, recorded. */
  tool(name: string, args?: Record<string, unknown>): Promise<any>;
  /** MCP JSON-RPC call (`initialize`, `tools/list`, ...), recorded. */
  mcp(method: string, params?: unknown): Promise<{ result?: any; error?: any }>;
  /** Open a WebSocket; its frames are recorded by `recordFrames`. */
  ws(): Promise<WsClient>;
  /** Add any value to the transcript under a label (e.g. WebSocket frames, a close code). */
  record(label: string, value: unknown): void;
  /** Record the database rows (after the REST / MCP calls of this scenario). A target without a readable database skips it. */
  db(tables?: string[]): void;
}

export interface ParityOptions extends NormaliseOptions {
  /** Do not snapshot; the callback asserts itself (e.g. timing-dependent frames). */
  noSnapshot?: boolean;
}

/**
 * One scenario. `covers` are the checklist lines it exercises (`GET /api/projects`, `mcp:create_task`,
 * `ws:subscribe`, ...): the reporter prints failed scenarios per line. The normalised transcript is compared with
 * `golden/<file>/<title>.json`, first recorded from the Node server this suite was written against (rewrite on purpose: `pnpm parity --record`).
 */
export function parity(
  getTarget: () => Target,
  covers: string[],
  title: string,
  fn: (s: Scenario) => Promise<void>,
  opts: ParityOptions = {},
): void {
  it(`${title} [${covers.join(' | ')}]`, async () => {
    const target = getTarget();
    const norm = new Normaliser(opts);
    const transcript: unknown[] = [];
    const step = (entry: Record<string, unknown>, learn: unknown) => {
      norm.learn(learn);
      transcript.push(entry);
    };
    const s: Scenario = {
      target,
      async rest(method, path, body, o = {}) {
        const r = await target.rest(method, path, body, o.headers);
        if (o.schema && r.status >= 200 && r.status < 300) {
          const parsed = o.schema.safeParse(r.body);
          expect(parsed.success, `${method} ${path} does not match its schema: ${parsed.error?.message}`).toBe(true);
        }
        step({ req: `${method} ${path}`, body, status: r.status, res: r.body }, r.body);
        return r;
      },
      async tool(name, args = {}) {
        const r = await target.tool(name, args);
        step({ tool: name, args, res: r }, r);
        return r;
      },
      async mcp(method, params) {
        const r = await target.mcp(method, params);
        step({ rpc: method, params, res: r }, r);
        return r;
      },
      ws: () => target.ws(),
      record: (label, value) => step({ record: label, value }, value),
      db(tables) {
        const d = dumpDb(target.database, tables);
        step({ db: d }, d);
      },
    };
    await fn(s);
    if (opts.noSnapshot) return;
    // Applied after the last call so every id seen anywhere has its number.
    const out = norm.apply(transcript);
    const file = basename(expect.getState().testPath ?? 'scenario', '.parity.ts');
    const slug = title
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-|-$/g, '');
    const path = new URL(`./golden/${file}/${slug}.json`, import.meta.url);
    // Compared without object key order (pg.ts `comparable`), so recording rewrites only a file that really differs.
    if (existsSync(path)) {
      const actual = comparable(JSON.parse(JSON.stringify(out)));
      const golden = comparable(JSON.parse(readFileSync(path, 'utf8')));
      if (isDeepStrictEqual(actual, golden)) return;
      if (!process.env.AWM_PARITY_RECORD) expect(actual).toEqual(golden);
    }
    await expect(`${JSON.stringify(out, null, 2)}\n`).toMatchFileSnapshot(`./golden/${file}/${slug}.json`);
  });
}
