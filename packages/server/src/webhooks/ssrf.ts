import dns from 'node:dns';
import { BlockList, isIP, type LookupFunction } from 'node:net';

/** Outbound policy of webhook requests (CONTRACT "Webhooks", SSRF). */
export interface WebhookPolicy {
  /** `AWM_WEBHOOK_ALLOW_PRIVATE=1`: allow loopback / private / CGNAT targets (self-hosted ntfy on the LAN). */
  allowPrivate: boolean;
  /** AWM's own port: loopback / private targets on it stay blocked even with `allowPrivate` (no feedback loops). */
  selfPort: number | null;
}

/** A target address is not allowed; never retried. */
export class BlockedAddressError extends Error {
  readonly code = 'EAWMBLOCKED';
  constructor(message: string) {
    super(message);
    this.name = 'BlockedAddressError';
  }
}

// Always blocked: "this network", link-local (cloud metadata 169.254.169.254), multicast, reserved, broadcast,
// unspecified, IPv6 link-local / multicast, and the well-known metadata addresses inside private ranges.
const ALWAYS = new BlockList();
ALWAYS.addSubnet('0.0.0.0', 8, 'ipv4');
ALWAYS.addSubnet('169.254.0.0', 16, 'ipv4');
ALWAYS.addSubnet('224.0.0.0', 4, 'ipv4');
ALWAYS.addSubnet('240.0.0.0', 4, 'ipv4'); // includes 255.255.255.255
ALWAYS.addAddress('100.100.100.200', 'ipv4'); // Alibaba Cloud metadata (inside 100.64.0.0/10)
ALWAYS.addAddress('::', 'ipv6');
ALWAYS.addSubnet('fe80::', 10, 'ipv6');
ALWAYS.addSubnet('ff00::', 8, 'ipv6');
ALWAYS.addAddress('fd00:ec2::254', 'ipv6'); // AWS IMDS over IPv6 (inside fc00::/7)

// Blocked unless allowPrivate: loopback, RFC 1918, CGNAT, benchmarking, IPv6 loopback / ULA.
const PRIVATE = new BlockList();
PRIVATE.addSubnet('127.0.0.0', 8, 'ipv4');
PRIVATE.addSubnet('10.0.0.0', 8, 'ipv4');
PRIVATE.addSubnet('172.16.0.0', 12, 'ipv4');
PRIVATE.addSubnet('192.168.0.0', 16, 'ipv4');
PRIVATE.addSubnet('100.64.0.0', 10, 'ipv4');
PRIVATE.addSubnet('198.18.0.0', 15, 'ipv4');
PRIVATE.addAddress('::1', 'ipv6');
PRIVATE.addSubnet('fc00::', 7, 'ipv6');

/** The 8 16-bit groups of an IPv6 address (zone id ignored, dotted IPv4 tail allowed), or null. */
export function parseIPv6(address: string): number[] | null {
  let a = address.toLowerCase().replace(/%.*$/, '');
  if (a.includes('.')) {
    const i = a.lastIndexOf(':');
    const parts = a.slice(i + 1).split('.');
    if (parts.length !== 4 || parts.some((p) => !/^\d{1,3}$/.test(p) || Number(p) > 255)) return null;
    const [b0, b1, b2, b3] = parts.map(Number) as [number, number, number, number];
    a = `${a.slice(0, i + 1)}${((b0 << 8) | b1).toString(16)}:${((b2 << 8) | b3).toString(16)}`;
  }
  const halves = a.split('::');
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(':') : [];
  const tail = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  const fill = halves.length === 2 ? 8 - head.length - tail.length : 0;
  if (halves.length === 1 ? head.length !== 8 : fill < 1) return null;
  const groups = [...head, ...Array<string>(fill).fill('0'), ...tail];
  if (groups.some((g) => !/^[0-9a-f]{1,4}$/.test(g))) return null;
  return groups.map((g) => parseInt(g, 16));
}

/**
 * The IPv4 address embedded in an IPv4-mapped (`::ffff:a.b.c.d`), NAT64 (`64:ff9b::/96`) or deprecated
 * IPv4-compatible (`::a.b.c.d`) IPv6 address, else null. Such addresses are judged by their IPv4 part.
 */
export function embeddedIPv4(address: string): string | null {
  const g = parseIPv6(address);
  if (!g) return null;
  const zero = (from: number, to: number) => g.slice(from, to).every((x) => x === 0);
  const mapped = zero(0, 5) && g[5] === 0xffff;
  const nat64 = g[0] === 0x64 && g[1] === 0xff9b && zero(2, 6);
  const compat = zero(0, 6) && !(g[6] === 0 && (g[7] ?? 0) <= 1);
  if (!mapped && !nat64 && !compat) return null;
  const hi = g[6] ?? 0;
  const lo = g[7] ?? 0;
  return `${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`;
}

/** Why `ip` (on `port`) may not be contacted under `policy`, or null when it is allowed. */
export function blockedReason(ip: string, port: number | null, policy: WebhookPolicy): string | null {
  const family = isIP(ip);
  if (family === 0) return `blocked address ${ip} (not an IP address)`;
  if (family === 6) {
    const v4 = embeddedIPv4(ip);
    if (v4) {
      const inner = blockedReason(v4, port, policy);
      return inner ? `blocked address ${ip} (${inner})` : null;
    }
  }
  const type = family === 4 ? 'ipv4' : 'ipv6';
  if (ALWAYS.check(ip, type)) return `blocked address ${ip}`;
  if (PRIVATE.check(ip, type)) {
    if (!policy.allowPrivate) return `blocked address ${ip} (private; set AWM_WEBHOOK_ALLOW_PRIVATE=1 to allow)`;
    if (policy.selfPort !== null && port === policy.selfPort) return `blocked address ${ip}:${port} (AWM's own port)`;
  }
  return null;
}

const defaultPort = (u: URL) => (u.port ? Number(u.port) : u.protocol === 'https:' ? 443 : 80);
const bareHost = (hostname: string) =>
  hostname.startsWith('[') && hostname.endsWith(']') ? hostname.slice(1, -1) : hostname;

/**
 * Static check of a webhook URL at save time: http(s) only, no credentials, IP-literal hosts and `localhost`
 * judged by `blockedReason`. Other host names are accepted here and resolved (and checked) at send time.
 * Returns the problem, or null when the URL may be saved.
 */
export function staticUrlProblem(raw: string, policy: WebhookPolicy): string | null {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return 'Invalid URL';
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return 'Only http and https URLs are allowed';
  if (u.username || u.password) return 'URL must not contain credentials (use a custom header instead)';
  const host = bareHost(u.hostname);
  const port = defaultPort(u);
  if (isIP(host)) return blockedReason(host, port, policy);
  const lower = host.toLowerCase().replace(/\.$/, '');
  if (lower === 'localhost' || lower.endsWith('.localhost')) return blockedReason('127.0.0.1', port, policy);
  return null;
}

/** The target of a request: the bare host (no IPv6 brackets) and the effective port. */
export function targetOf(u: URL): { host: string; port: number } {
  return { host: bareHost(u.hostname), port: defaultPort(u) };
}

/** `dns.lookup` with `{ all: true }`; injectable so tests resolve names without real DNS. */
export type LookupAll = (
  hostname: string,
  options: dns.LookupAllOptions,
  callback: (err: NodeJS.ErrnoException | null, addresses: dns.LookupAddress[]) => void,
) => void;

/**
 * `lookup` for `node:http(s)` requests: resolves every address of the host and fails with BlockedAddressError
 * when **any** of them is blocked (mixed public + private answers, DNS rebinding), else connects to the
 * resolved address itself (pinned: no second resolution). IP-literal hosts never reach this (Node skips
 * `lookup` for them), so callers check those with `blockedReason` first.
 */
export function guardedLookup(
  policy: WebhookPolicy,
  port: number,
  resolve: LookupAll = dns.lookup as LookupAll,
): LookupFunction {
  return (hostname, options, callback) => {
    resolve(
      hostname,
      { all: true, family: options.family ?? 0, ...(options.hints ? { hints: options.hints } : {}) },
      (err, addresses) => {
        if (err) {
          callback(err, '', 0);
          return;
        }
        if (addresses.length === 0) {
          callback(Object.assign(new Error(`No address for ${hostname}`), { code: 'ENOTFOUND' }), '', 0);
          return;
        }
        for (const a of addresses) {
          const reason = blockedReason(a.address, port, policy);
          if (reason) {
            callback(new BlockedAddressError(`${reason} (resolved from ${hostname})`), '', 0);
            return;
          }
        }
        if (options.all) callback(null, addresses);
        else callback(null, addresses[0]!.address, addresses[0]!.family);
      },
    );
  };
}
