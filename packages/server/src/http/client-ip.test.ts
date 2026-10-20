import type { NetworkInterfaceInfo } from 'node:os';
import { AUTH_COOKIE } from '@awm/shared';
import type { Hono } from 'hono';
import { afterEach, describe, expect, it } from 'vitest';
import { createApp } from '../app.js';
import type { AuthConfig } from '../auth/config.js';
import { openDb } from '../db/index.js';
import { EventBus } from '../events.js';
import { createMcpHandler } from '../mcp/index.js';
import { cidrContains, type InterfaceMap, normalizeIp, parseCidr } from '../net.js';
import { createServices } from '../services/index.js';
import {
  defaultGateways,
  interfaceSubnets,
  loadProxyConfig,
  NO_PROXY,
  type ProxyConfig,
  ProxyConfigError,
  proxyLogLines,
  resolveClientIp,
} from './client-ip.js';
import { DEFAULT_LIMITS, type LimitsConfig } from './limits.js';

const cidrs = (...list: string[]) => list.map((s) => parseCidr(s)!);

describe('normalizeIp / parseCidr / cidrContains', () => {
  it('normalises IPv4, IPv6, brackets, zones and IPv4-mapped IPv6', () => {
    expect(normalizeIp(' 10.0.0.1 ')).toBe('10.0.0.1');
    expect(normalizeIp('::ffff:192.168.1.5')).toBe('192.168.1.5');
    expect(normalizeIp('::FFFF:7f00:1')).toBe('127.0.0.1');
    expect(normalizeIp('[2001:DB8:0:0:0:0:0:1]')).toBe('2001:db8::1');
    expect(normalizeIp('fe80::1%eth0')).toBe('fe80::1');
    expect(normalizeIp('::1')).toBe('::1');
    expect(normalizeIp('::')).toBe('::');
    expect(normalizeIp('1:0:0:2:0:0:0:3')).toBe('1:0:0:2::3');
    for (const bad of [
      '',
      '256.0.0.1',
      '1.2.3',
      '1.2.3.4.5',
      '01.2.3.4x',
      'a::b::c',
      '1:2:3:4:5:6:7:8:9',
      'unknown',
      '1.2.3.4:80',
      'gggg::1',
      '::1/128',
    ]) {
      expect(normalizeIp(bad), bad).toBeNull();
    }
  });

  it('parses CIDRs, clears host bits and matches the edges', () => {
    const net = parseCidr('172.18.5.9/16')!;
    expect(net.text).toBe('172.18.0.0/16');
    expect(cidrContains(net, '172.18.0.0')).toBe(true);
    expect(cidrContains(net, '172.18.255.255')).toBe(true);
    expect(cidrContains(net, '172.19.0.0')).toBe(false);
    expect(cidrContains(net, '172.17.255.255')).toBe(false);
    expect(cidrContains(net, '::ffff:172.18.1.1')).toBe(true);
    expect(cidrContains(parseCidr('10.1.2.3/23')!, '10.1.3.255')).toBe(true);
    expect(cidrContains(parseCidr('10.1.2.3/23')!, '10.1.4.0')).toBe(false);
    expect(cidrContains(parseCidr('0.0.0.0/0')!, '8.8.8.8')).toBe(true);
    expect(cidrContains(parseCidr('0.0.0.0/0')!, '::1')).toBe(false);
    expect(parseCidr('10.0.0.7')!.text).toBe('10.0.0.7/32');
    expect(cidrContains(parseCidr('10.0.0.7')!, '10.0.0.8')).toBe(false);
    expect(parseCidr('fd00:1::5/48')!.text).toBe('fd00:1::/48');
    expect(cidrContains(parseCidr('fd00:1::/48')!, 'fd00:1:0:ffff::1')).toBe(true);
    expect(cidrContains(parseCidr('fd00:1::/48')!, 'fd00:2::1')).toBe(false);
    expect(parseCidr('::ffff:10.0.0.0/104')!.text).toBe('10.0.0.0/8');
    for (const bad of ['10.0.0.0/33', '10.0.0.0/-1', '10.0.0.0/', '/8', 'fd00::/129', 'nope/8', '10.0.0.0/8/8'])
      expect(parseCidr(bad), bad).toBeNull();
  });
});

describe('resolveClientIp', () => {
  const trusted = cidrs('172.18.0.0/16', '10.9.9.9');

  it('an untrusted peer is the client; its X-Forwarded-For is ignored', () => {
    expect(resolveClientIp('192.168.1.50', '127.0.0.1', trusted)).toBe('192.168.1.50');
    expect(resolveClientIp('::ffff:192.168.1.50', null, trusted)).toBe('192.168.1.50');
    expect(resolveClientIp('172.18.0.3', '192.168.1.50', [])).toBe('172.18.0.3');
    expect(resolveClientIp(undefined, '192.168.1.50', trusted)).toBeUndefined();
  });

  it('a trusted peer: no / empty header -> the peer; one hop -> that hop', () => {
    expect(resolveClientIp('172.18.0.3', null, trusted)).toBe('172.18.0.3');
    expect(resolveClientIp('172.18.0.3', '', trusted)).toBe('172.18.0.3');
    expect(resolveClientIp('::ffff:172.18.0.3', '192.168.1.50', trusted)).toBe('192.168.1.50');
  });

  it('walks right to left skipping trusted hops; spoofed left entries do not count', () => {
    expect(resolveClientIp('172.18.0.3', '1.1.1.1, 192.168.1.50, 10.9.9.9', trusted)).toBe('192.168.1.50');
    // a client claiming to be loopback: the entry Caddy appended (its real peer) wins
    expect(resolveClientIp('172.18.0.3', '127.0.0.1, 192.168.1.50', trusted)).toBe('192.168.1.50');
    // several header instances arrive joined by ", "
    expect(resolveClientIp('172.18.0.3', '127.0.0.1,192.168.1.50 ,  10.9.9.9', trusted)).toBe('192.168.1.50');
  });

  it('every hop trusted -> the left-most', () => {
    expect(resolveClientIp('172.18.0.3', '172.18.0.1', trusted)).toBe('172.18.0.1');
    expect(resolveClientIp('172.18.0.3', '172.18.0.1, 10.9.9.9', trusted)).toBe('172.18.0.1');
  });

  it('a malformed entry stops the walk at the last valid hop (or the peer)', () => {
    expect(resolveClientIp('172.18.0.3', '192.168.1.50, garbage', trusted)).toBe('172.18.0.3');
    expect(resolveClientIp('172.18.0.3', '192.168.1.50, nope, 10.9.9.9', trusted)).toBe('10.9.9.9');
    expect(resolveClientIp('172.18.0.3', '192.168.1.50,,10.9.9.9', trusted)).toBe('10.9.9.9');
    expect(resolveClientIp('172.18.0.3', '1.2.3.4:5555', trusted)).toBe('172.18.0.3');
  });

  it('handles IPv6 proxies and clients', () => {
    const v6 = cidrs('fd00:abcd::/64');
    expect(resolveClientIp('fd00:abcd::2', '2001:db8::7', v6)).toBe('2001:db8::7');
    expect(resolveClientIp('fd00:abcd::2', '[2001:DB8::7]', v6)).toBe('2001:db8::7');
    expect(resolveClientIp('fd00:abcd::2', '::ffff:192.168.1.50', v6)).toBe('192.168.1.50');
    expect(resolveClientIp('fd00:abce::2', '2001:db8::7', v6)).toBe('fd00:abce::2');
  });
});

const iface = (cidr: string | null, internal = false): NetworkInterfaceInfo =>
  ({
    address: cidr?.split('/')[0] ?? '0.0.0.0',
    netmask: '',
    family: cidr?.includes(':') ? 'IPv6' : 'IPv4',
    mac: '',
    internal,
    cidr,
  }) as NetworkInterfaceInfo;

const IFACES: InterfaceMap = {
  lo: [iface('127.0.0.1/8', true), iface('::1/128', true)],
  eth0: [iface('172.18.0.3/16'), iface('fd00:1:2:3::3/64'), iface(null)],
  eth1: [iface('172.18.0.9/16')],
};

// Destination, Gateway and Mask are little-endian hex; Flags 0003 = RTF_UP | RTF_GATEWAY.
const ROUTE = [
  'Iface\tDestination\tGateway \tFlags\tRefCnt\tUse\tMetric\tMask\t\tMTU\tWindow\tIRTT',
  'eth0\t00000000\t010012AC\t0003\t0\t0\t0\t00000000\t0\t0\t0',
  'eth0\t000012AC\t00000000\t0001\t0\t0\t0\t0000FFFF\t0\t0\t0',
  '',
].join('\n');

describe('defaultGateways / interfaceSubnets', () => {
  it('reads the IPv4 default gateway of /proc/net/route', () => {
    expect(defaultGateways(ROUTE)).toEqual(['172.18.0.1']);
    expect(
      defaultGateways(
        ROUTE.split('\n')
          .filter((l) => !l.includes('010012AC'))
          .join('\n'),
      ),
    ).toEqual([]);
    expect(defaultGateways('')).toEqual([]);
    // a default route without RTF_GATEWAY (on-link) has no gateway
    expect(defaultGateways(ROUTE.replace('010012AC\t0003', '010012AC\t0001'))).toEqual([]);
  });

  it('collects the non-internal interface subnets, de-duplicated', () => {
    expect(interfaceSubnets(IFACES).map((c) => c.text)).toEqual(['172.18.0.0/16', 'fd00:1:2:3::/64']);
  });
});

describe('loadProxyConfig', () => {
  const sources = { networkInterfaces: () => IFACES, routeTable: () => ROUTE };

  it('unset / empty = trust nobody, nothing extra is local', () => {
    expect(loadProxyConfig({}, sources)).toEqual(NO_PROXY);
    expect(loadProxyConfig({ AWM_TRUST_PROXY: ' , ', AWM_LOCAL_PEERS: '' }, sources)).toEqual(NO_PROXY);
    expect(proxyLogLines(NO_PROXY)).toEqual({ lines: [], warnings: [] });
  });

  it('parses addresses, CIDRs and the keywords', () => {
    const cfg = loadProxyConfig(
      { AWM_TRUST_PROXY: 'subnet, 10.0.0.5, 192.168.0.0/24', AWM_LOCAL_PEERS: 'GATEWAY, ::ffff:10.1.1.1' },
      sources,
    );
    expect(cfg.trusted.map((c) => c.text)).toEqual([
      '172.18.0.0/16',
      'fd00:1:2:3::/64',
      '10.0.0.5/32',
      '192.168.0.0/24',
    ]);
    expect(cfg.localPeers.map((c) => c.text)).toEqual(['172.18.0.1/32', '10.1.1.1/32']);
    expect(cfg.warnings).toEqual([]);
    expect(proxyLogLines(cfg).lines).toEqual([
      'proxy: trusting X-Forwarded-For / X-Forwarded-Proto from 172.18.0.0/16 (subnet), fd00:1:2:3::/64 (subnet), 10.0.0.5, 192.168.0.0/24 (AWM_TRUST_PROXY)',
      'proxy: clients from loopback, 172.18.0.1 (gateway), 10.1.1.1 count as local, like loopback (AWM_LOCAL_PEERS)',
    ]);
  });

  it('a keyword that resolves to nothing is a warning, not an error', () => {
    const cfg = loadProxyConfig(
      { AWM_TRUST_PROXY: 'subnet', AWM_LOCAL_PEERS: 'gateway' },
      { networkInterfaces: () => ({ lo: IFACES.lo }), routeTable: () => null },
    );
    expect(cfg.trusted).toEqual([]);
    expect(cfg.localPeers).toEqual([]);
    expect(proxyLogLines(cfg).warnings).toEqual([
      'WARNING AWM_TRUST_PROXY: keyword "subnet" found no non-internal network interface',
      'WARNING AWM_LOCAL_PEERS: keyword "gateway" found no IPv4 default route in /proc/net/route',
    ]);
  });

  it('an invalid entry throws naming the variable and the entry', () => {
    expect(() => loadProxyConfig({ AWM_TRUST_PROXY: '10.0.0.0/33' }, sources)).toThrow(ProxyConfigError);
    expect(() => loadProxyConfig({ AWM_TRUST_PROXY: 'caddy' }, sources)).toThrow(
      'Invalid AWM_TRUST_PROXY entry "caddy"',
    );
    // `gateway` is a keyword of AWM_LOCAL_PEERS only, `subnet` of AWM_TRUST_PROXY only
    expect(() => loadProxyConfig({ AWM_TRUST_PROXY: 'gateway' }, sources)).toThrow('AWM_TRUST_PROXY');
    expect(() => loadProxyConfig({ AWM_LOCAL_PEERS: 'subnet' }, sources)).toThrow(
      'Invalid AWM_LOCAL_PEERS entry "subnet"',
    );
  });
});

// --- app level: the board behind a trusted proxy --------------------------------------------------------------------

const TOKEN = 'test-token-abcdefghijklmnop';
const PROXY_PEER = '172.18.0.3';
const proxyCfg = (): ProxyConfig =>
  loadProxyConfig(
    { AWM_TRUST_PROXY: 'subnet', AWM_LOCAL_PEERS: 'gateway' },
    { networkInterfaces: () => IFACES, routeTable: () => ROUTE },
  );

let cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const fn of cleanup.reverse()) await fn();
  cleanup = [];
});

/** createApp with a token, the proxy config and an injected TCP peer (`peer.value`); Host defaults to localhost:4000. */
function makeApp(opts: { auth?: Partial<AuthConfig>; limits?: Partial<LimitsConfig>; proxy?: ProxyConfig } = {}) {
  const { sqlite, db } = openDb(':memory:');
  const bus = new EventBus();
  const services = createServices(db, bus);
  const mcp = createMcpHandler(services);
  const peer = { value: PROXY_PEER as string | undefined };
  const app = createApp({
    services,
    bus,
    mcp,
    port: 4000,
    staticDir: '/nonexistent-awm-static-dir',
    auth: { token: TOKEN, source: 'flag', requireLoopback: false, ...opts.auth },
    limits: { ...DEFAULT_LIMITS, rateLimit: 0, ...opts.limits },
    proxy: opts.proxy ?? proxyCfg(),
    peerAddress: () => peer.value,
  });
  const raw = app.request.bind(app) as (input: string, init?: RequestInit) => Response | Promise<Response>;
  app.request = ((input: string, init: RequestInit = {}) => {
    const headers = new Headers(init.headers);
    if (!headers.has('host')) headers.set('host', 'localhost:4000');
    return raw(input, { ...init, headers });
  }) as typeof app.request;
  cleanup.push(async () => {
    await mcp.close();
    sqlite.close();
  });
  return { app: app as Hono, peer };
}

const via = (xff?: string, extra: Record<string, string> = {}) => ({
  headers: { ...(xff === undefined ? {} : { 'x-forwarded-for': xff }), ...extra },
});

describe('createApp behind a trusted proxy', () => {
  it('a LAN client without a token gets 401; the host itself (gateway) and loopback pass', async () => {
    const { app } = makeApp();
    expect((await app.request('/api/projects', via('192.168.1.50'))).status).toBe(401);
    // a spoofed loopback entry left of Caddy's does not help
    expect((await app.request('/api/projects', via('127.0.0.1, 192.168.1.50'))).status).toBe(401);
    expect((await app.request('/api/projects', via('192.168.1.50', { authorization: `Bearer ${TOKEN}` }))).status).toBe(
      200,
    );
    // the Docker host's own clients reach Caddy as the compose gateway
    expect((await app.request('/api/projects', via('172.18.0.1'))).status).toBe(200);
    expect((await app.request('/api/projects', via('::1'))).status).toBe(200);
    // a request straight from the proxy without the header is the proxy: trusted, but not local
    expect((await app.request('/api/projects')).status).toBe(401);
  });

  it('an untrusted peer cannot claim a local client through X-Forwarded-For', async () => {
    const { app, peer } = makeApp();
    peer.value = '192.168.1.50';
    expect((await app.request('/api/projects', via('172.18.0.1'))).status).toBe(401);
    peer.value = '::ffff:127.0.0.1';
    expect((await app.request('/api/projects', via('192.168.1.50'))).status).toBe(200);
  });

  it('AWM_TOKEN_LOOPBACK=1 requires the token from local peers too', async () => {
    const { app } = makeApp({ auth: { requireLoopback: true } });
    expect((await app.request('/api/projects', via('172.18.0.1'))).status).toBe(401);
    expect((await app.request('/api/projects', via('172.18.0.1', { authorization: `Bearer ${TOKEN}` }))).status).toBe(
      200,
    );
  });

  it('forwarded clients get separate rate-limit buckets; local peers are exempt unless AWM_RATE_LIMIT_LOOPBACK=1', async () => {
    const { app } = makeApp({ auth: { token: null }, limits: { rateLimit: 3 } });
    const statuses = async (xff: string, n: number) => {
      const out: number[] = [];
      for (let i = 0; i < n; i++) out.push((await app.request('/api/projects', via(xff))).status);
      return out;
    };
    expect(await statuses('192.168.1.66', 4)).toEqual([200, 200, 200, 429]);
    expect(await statuses('192.168.1.50', 3)).toEqual([200, 200, 200]);
    expect(await statuses('172.18.0.1', 5)).toEqual([200, 200, 200, 200, 200]);

    const strict = makeApp({ auth: { token: null }, limits: { rateLimit: 2, rateLimitLoopback: true } }).app;
    const codes: number[] = [];
    for (let i = 0; i < 3; i++) codes.push((await strict.request('/api/projects', via('172.18.0.1'))).status);
    expect(codes).toEqual([200, 200, 429]);
  });

  it('X-Forwarded-Proto of a trusted proxy sets the cookie Secure flag; an untrusted one is ignored', async () => {
    const { app, peer } = makeApp();
    const login = (proto?: string) =>
      app.request('/api/auth', {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...(proto ? { 'x-forwarded-proto': proto } : {}) },
        body: JSON.stringify({ token: TOKEN }),
      });
    const cookie = (res: Response) => res.headers.get('set-cookie') ?? '';
    const https = await login('http, https');
    expect(https.status).toBe(204);
    expect(cookie(https)).toContain(`${AUTH_COOKIE}=`);
    expect(cookie(https)).toMatch(/;\s*Secure/i);
    expect(cookie(await login('http'))).not.toMatch(/;\s*Secure/i);
    expect(cookie(await login())).not.toMatch(/;\s*Secure/i);
    peer.value = '192.168.1.50';
    expect(cookie(await login('https'))).not.toMatch(/;\s*Secure/i);
  });

  it('without AWM_TRUST_PROXY the forwarded headers change nothing', async () => {
    const { app } = makeApp({ proxy: NO_PROXY });
    expect((await app.request('/api/projects', via('127.0.0.1'))).status).toBe(401);
  });
});
