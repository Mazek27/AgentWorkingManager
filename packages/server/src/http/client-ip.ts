import { readFileSync } from 'node:fs';
import { networkInterfaces as osNetworkInterfaces } from 'node:os';
import { getConnInfo } from '@hono/node-server/conninfo';
import type { Context, MiddlewareHandler } from 'hono';
import { type Cidr, cidrContains, type InterfaceMap, isLoopbackAddress, normalizeIp, parseCidr } from '../net.js';

/**
 * Trusted reverse proxies and extra local peers (env `AWM_TRUST_PROXY`, `AWM_LOCAL_PEERS`; CONTRACT "Reverse proxy").
 * Both empty = the TCP peer is the client and only loopback is local (the behaviour without a proxy).
 */
export interface ProxyConfig {
  /** Peers whose `X-Forwarded-For` / `X-Forwarded-Proto` are believed (`AWM_TRUST_PROXY`). Empty = nobody. */
  trusted: Cidr[];
  /** Client addresses that count as local like loopback (`AWM_LOCAL_PEERS`): token-free and rate-limit exempt. */
  localPeers: Cidr[];
  /** Human-readable entries for the startup lines, e.g. `172.18.0.0/16 (subnet)`. */
  trustedLabels: string[];
  localLabels: string[];
  /** Keywords that resolved to nothing (printed as warnings at startup). */
  warnings: string[];
}

export const NO_PROXY: ProxyConfig = { trusted: [], localPeers: [], trustedLabels: [], localLabels: [], warnings: [] };

export class ProxyConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ProxyConfigError';
  }
}

/** Where the keywords look (injectable for tests). */
export interface ProxyEnvSources {
  /** Interfaces for `subnet` (default `os.networkInterfaces`). */
  networkInterfaces?: () => InterfaceMap;
  /** Text of `/proc/net/route` for `gateway`; null when it cannot be read (default: the file). */
  routeTable?: () => string | null;
}

const ROUTE_FILE = '/proc/net/route';

function readRouteTable(): string | null {
  try {
    return readFileSync(ROUTE_FILE, 'utf8');
  } catch {
    return null;
  }
}

/** Subnets (`cidr`) of the non-internal interfaces, IPv4 and IPv6, de-duplicated. */
export function interfaceSubnets(ifaces: InterfaceMap): Cidr[] {
  const out = new Map<string, Cidr>();
  for (const list of Object.values(ifaces)) {
    for (const info of list ?? []) {
      if (info.internal || !info.cidr) continue;
      const cidr = parseCidr(info.cidr);
      if (cidr) out.set(cidr.text, cidr);
    }
  }
  return [...out.values()];
}

/**
 * The IPv4 default gateways in a `/proc/net/route` text (destination and mask 0, RTF_GATEWAY set); the gateway
 * column is little-endian hex (`010012AC` = 172.18.0.1). Empty when there is no default route.
 */
export function defaultGateways(routeText: string): string[] {
  const out = new Set<string>();
  for (const line of routeText.split('\n').slice(1)) {
    const cols = line.trim().split(/\s+/);
    if (cols.length < 8) continue;
    const [, dest, gw, flags, , , , mask] = cols;
    if (dest !== '00000000' || mask !== '00000000' || !/^[0-9A-Fa-f]{8}$/.test(gw!)) continue;
    if ((parseInt(flags!, 16) & 0x2) === 0) continue;
    const n = parseInt(gw!, 16);
    if (n === 0) continue;
    out.add([n & 0xff, (n >>> 8) & 0xff, (n >>> 16) & 0xff, (n >>> 24) & 0xff].join('.'));
  }
  return [...out];
}

const label = (c: Cidr) => (c.prefix === c.bytes.length * 8 ? c.text.slice(0, c.text.indexOf('/')) : c.text);

interface ParsedList {
  cidrs: Cidr[];
  labels: string[];
  warnings: string[];
}

function parseList(
  name: string,
  value: string | undefined,
  keywords: Record<string, { resolve: () => Cidr[]; none: string }>,
): ParsedList {
  const out: ParsedList = { cidrs: [], labels: [], warnings: [] };
  const seen = new Set<string>();
  const add = (c: Cidr, suffix = '') => {
    if (seen.has(c.text)) return;
    seen.add(c.text);
    out.cidrs.push(c);
    out.labels.push(label(c) + suffix);
  };
  for (const raw of (value ?? '').split(',')) {
    const entry = raw.trim();
    if (!entry) continue;
    const kw = keywords[entry.toLowerCase()];
    if (kw) {
      const resolved = kw.resolve();
      if (resolved.length === 0) out.warnings.push(`${name}: keyword "${entry.toLowerCase()}" ${kw.none}`);
      for (const c of resolved) add(c, ` (${entry.toLowerCase()})`);
      continue;
    }
    const cidr = parseCidr(entry);
    if (!cidr) {
      const words = Object.keys(keywords).map((k) => `"${k}"`);
      throw new ProxyConfigError(
        `Invalid ${name} entry ${JSON.stringify(entry)}: expected an IPv4/IPv6 address or CIDR${words.length ? ` or the keyword ${words.join(' / ')}` : ''}`,
      );
    }
    add(cidr);
  }
  return out;
}

const hostCidr = (ip: string): Cidr => parseCidr(ip)!;

/**
 * Reads `AWM_TRUST_PROXY` (addresses, CIDRs, keyword `subnet` = the subnets of this machine's non-internal interfaces)
 * and `AWM_LOCAL_PEERS` (addresses, CIDRs, keyword `gateway` = this machine's IPv4 default gateway from
 * `/proc/net/route`). Throws `ProxyConfigError` naming the variable and the entry on an invalid entry.
 */
export function loadProxyConfig(env: NodeJS.ProcessEnv, sources: ProxyEnvSources = {}): ProxyConfig {
  const ifaces = sources.networkInterfaces ?? osNetworkInterfaces;
  const routes = sources.routeTable ?? readRouteTable;
  const trusted = parseList('AWM_TRUST_PROXY', env.AWM_TRUST_PROXY, {
    subnet: { resolve: () => interfaceSubnets(ifaces()), none: 'found no non-internal network interface' },
  });
  const local = parseList('AWM_LOCAL_PEERS', env.AWM_LOCAL_PEERS, {
    gateway: {
      resolve: () => {
        const text = routes();
        return text === null ? [] : defaultGateways(text).map(hostCidr);
      },
      none: `found no IPv4 default route in ${ROUTE_FILE}`,
    },
  });
  return {
    trusted: trusted.cidrs,
    localPeers: local.cidrs,
    trustedLabels: trusted.labels,
    localLabels: local.labels,
    warnings: [...trusted.warnings, ...local.warnings],
  };
}

/** Startup lines (only for what is set); `warnings` go to stderr. */
export function proxyLogLines(cfg: ProxyConfig): { lines: string[]; warnings: string[] } {
  const lines: string[] = [];
  if (cfg.trustedLabels.length > 0) {
    lines.push(
      `proxy: trusting X-Forwarded-For / X-Forwarded-Proto from ${cfg.trustedLabels.join(', ')} (AWM_TRUST_PROXY)`,
    );
  }
  if (cfg.localLabels.length > 0) {
    lines.push(
      `proxy: clients from loopback, ${cfg.localLabels.join(', ')} count as local, like loopback (AWM_LOCAL_PEERS)`,
    );
  }
  return { lines, warnings: cfg.warnings.map((w) => `WARNING ${w}`) };
}

const matchesAny = (list: Cidr[], ip: string) => list.some((c) => cidrContains(c, ip));

/** The last value of a comma-separated header (all instances), trimmed; undefined when absent / empty. */
const lastValue = (header: string | null | undefined) => header?.split(',').pop()?.trim() || undefined;

/**
 * The client IP behind `peer` (CONTRACT "Reverse proxy"). An untrusted (or unknown) peer is the client and its
 * `X-Forwarded-For` is ignored. From a trusted peer, `X-Forwarded-For` (all instances, comma-separated) is walked right
 * to left, skipping trusted hops: the first untrusted one is the client; all trusted -> the left-most; a malformed
 * entry stops the walk at the last valid hop seen (or the peer); no header -> the peer.
 */
export function resolveClientIp(
  peer: string | undefined,
  xff: string | null | undefined,
  trusted: Cidr[],
): string | undefined {
  const p = peer === undefined ? undefined : (normalizeIp(peer) ?? peer);
  if (p === undefined || trusted.length === 0 || !matchesAny(trusted, p) || !xff) return p;
  let client = p;
  const hops = xff.split(',');
  for (let i = hops.length - 1; i >= 0; i--) {
    const ip = normalizeIp(hops[i]!);
    if (ip === null) return client;
    client = ip;
    if (!matchesAny(trusted, ip)) return ip;
  }
  return client;
}

/** The TCP peer address of a request (undefined without socket info, e.g. `app.request` in tests). */
export type PeerAddress = (c: Context) => string | undefined;

export const tcpPeer: PeerAddress = (c) => {
  try {
    return getConnInfo(c).remote.address || undefined;
  } catch {
    return undefined;
  }
};

/** What the server knows about a request's client, resolved through the trusted proxies. */
export interface ClientResolver {
  /** Client IP (canonical text), `'unknown'` without socket info: the rate-limit key. */
  clientIp: (c: Context) => string;
  /** Whether a resolved client IP is local: loopback or in `AWM_LOCAL_PEERS`. */
  isLocalIp: (ip: string) => boolean;
  /** Whether the request's client is local (false when unknown): the token / rate-limit exemption. */
  isLocalPeer: (c: Context) => boolean;
  /** Records `X-Forwarded-Proto` of a trusted peer for `isSecureRequest` (mounted only with trusted proxies). */
  protoMiddleware: MiddlewareHandler;
}

declare module 'hono' {
  interface ContextVariableMap {
    /** `X-Forwarded-Proto` of a trusted proxy: true = https, false = http; unset = not forwarded. */
    awmForwardedSecure?: boolean;
  }
}

/**
 * Whether the client used https: the trusted proxy's `X-Forwarded-Proto`, else the request URL's scheme. A context
 * variable, not a key on `c.req.raw`: the body limiter may replace the raw request.
 */
export function isSecureRequest(c: Context): boolean {
  return c.get('awmForwardedSecure') ?? new URL(c.req.url).protocol === 'https:';
}

export function createClientResolver(cfg: ProxyConfig = NO_PROXY, peerOf: PeerAddress = tcpPeer): ClientResolver {
  const cache = new WeakMap<Request, string>();
  const isLocalIp = (ip: string) => isLoopbackAddress(ip) || matchesAny(cfg.localPeers, ip);
  const clientIp = (c: Context): string => {
    const hit = cache.get(c.req.raw);
    if (hit !== undefined) return hit;
    const ip = resolveClientIp(peerOf(c), c.req.raw.headers.get('x-forwarded-for'), cfg.trusted) ?? 'unknown';
    cache.set(c.req.raw, ip);
    return ip;
  };
  const isTrustedPeer = (c: Context) => {
    const peer = peerOf(c);
    return peer !== undefined && matchesAny(cfg.trusted, peer);
  };
  return {
    clientIp,
    isLocalIp,
    isLocalPeer: (c) => {
      const ip = clientIp(c);
      return ip !== 'unknown' && isLocalIp(ip);
    },
    protoMiddleware: async (c, next) => {
      if (cfg.trusted.length > 0 && isTrustedPeer(c)) {
        const proto = lastValue(c.req.raw.headers.get('x-forwarded-proto'))?.toLowerCase();
        if (proto === 'https' || proto === 'http') c.set('awmForwardedSecure', proto === 'https');
      }
      return next();
    },
  };
}
