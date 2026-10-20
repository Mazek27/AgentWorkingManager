import type { NetworkInterfaceInfo } from 'node:os';

/** Whether `host` is a loopback bind address. */
export const isLoopbackHost = (host: string) => ['127.0.0.1', '::1', 'localhost', '[::1]'].includes(host.toLowerCase());

/** Whether `host` is a wildcard bind address (every interface). */
export const isWildcardHost = (host: string) => ['0.0.0.0', '::', '[::]'].includes(host.toLowerCase());

/** True for a loopback peer address: 127.0.0.0/8, ::1 and IPv4-mapped ::ffff:127.x. */
export function isLoopbackAddress(address: string): boolean {
  const a = address.toLowerCase();
  if (a === '::1') return true;
  const v4 = a.startsWith('::ffff:') ? a.slice(7) : a;
  return /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(v4);
}

export type InterfaceMap = NodeJS.Dict<NetworkInterfaceInfo[]>;

/**
 * Host-header literals of the machine's non-internal interface addresses (IPv6 bracketed, link-local `fe80::`
 * skipped). Used for the Host allowlist of a wildcard bind: IP literals cannot be used for DNS rebinding.
 */
export function interfaceHosts(ifaces: InterfaceMap): string[] {
  const out = new Set<string>();
  for (const list of Object.values(ifaces)) {
    for (const info of list ?? []) {
      if (info.internal) continue;
      const address = info.address.toLowerCase().replace(/%.*$/, '');
      if (info.family === 'IPv6' || address.includes(':')) {
        if (address.startsWith('fe80:')) continue;
        out.add(`[${address}]`);
      } else {
        out.add(address);
      }
    }
  }
  return [...out];
}

/** An IP network: `bytes` (4 for IPv4, 16 for IPv6) with the host bits cleared, and the prefix length. */
export interface Cidr {
  bytes: Uint8Array;
  prefix: number;
  /** Canonical text, e.g. `10.0.0.0/8`, `fd00::/8`, `192.168.1.5/32`. */
  text: string;
}

function ipv4Bytes(a: string): Uint8Array | null {
  const parts = a.split('.');
  if (parts.length !== 4) return null;
  const out = new Uint8Array(4);
  for (let i = 0; i < 4; i++) {
    const p = parts[i]!;
    if (!/^\d{1,3}$/.test(p)) return null;
    const n = Number(p);
    if (n > 255) return null;
    out[i] = n;
  }
  return out;
}

function ipv6Bytes(a: string): Uint8Array | null {
  let s = a;
  // A trailing dotted IPv4 part (`::ffff:1.2.3.4`, `64:ff9b::1.2.3.4`) becomes two hex groups.
  const lastColon = s.lastIndexOf(':');
  if (s.slice(lastColon + 1).includes('.')) {
    const v4 = ipv4Bytes(s.slice(lastColon + 1));
    if (!v4) return null;
    s = `${s.slice(0, lastColon + 1)}${((v4[0]! << 8) | v4[1]!).toString(16)}:${((v4[2]! << 8) | v4[3]!).toString(16)}`;
  }
  const halves = s.split('::');
  if (halves.length > 2) return null;
  const groups = (h: string) => (h === '' ? [] : h.split(':'));
  const head = groups(halves[0]!);
  const tail = halves.length === 2 ? groups(halves[1]!) : [];
  const missing = 8 - head.length - tail.length;
  if (halves.length === 2 ? missing < 1 : missing !== 0) return null;
  const all = [...head, ...Array<string>(halves.length === 2 ? missing : 0).fill('0'), ...tail];
  const out = new Uint8Array(16);
  for (let i = 0; i < 8; i++) {
    const g = all[i]!;
    if (!/^[0-9a-f]{1,4}$/.test(g)) return null;
    const n = parseInt(g, 16);
    out[i * 2] = n >> 8;
    out[i * 2 + 1] = n & 0xff;
  }
  return out;
}

const isMappedV4 = (b: Uint8Array) =>
  b.length === 16 && b.subarray(0, 10).every((x) => x === 0) && b[10] === 0xff && b[11] === 0xff;

function formatBytes(b: Uint8Array): string {
  if (b.length === 4) return Array.from(b).join('.');
  const groups: number[] = [];
  for (let i = 0; i < 16; i += 2) groups.push((b[i]! << 8) | b[i + 1]!);
  // The longest run (>= 2) of zero groups becomes `::` (RFC 5952).
  let best = -1;
  let bestLen = 1;
  for (let i = 0; i < 8; ) {
    if (groups[i] !== 0) {
      i++;
      continue;
    }
    let j = i;
    while (j < 8 && groups[j] === 0) j++;
    if (j - i > bestLen) {
      best = i;
      bestLen = j - i;
    }
    i = j;
  }
  const hex = groups.map((g) => g.toString(16));
  if (best < 0) return hex.join(':');
  return `${hex.slice(0, best).join(':')}::${hex.slice(best + bestLen).join(':')}`;
}

/**
 * Parses an IP literal: an IPv4 dotted quad or IPv6 (optionally `[bracketed]`, a `%zone` dropped); an IPv4-mapped
 * IPv6 address (`::ffff:a.b.c.d`, `::ffff:7f00:1`) becomes the IPv4 address. Returns the 4 or 16 bytes, or null.
 */
export function parseIp(input: string): Uint8Array | null {
  let a = input.trim().toLowerCase();
  if (a.startsWith('[') && a.endsWith(']')) a = a.slice(1, -1);
  if (a.includes(':')) a = a.replace(/%[^%]*$/, '');
  if (a === '') return null;
  const b = a.includes(':') ? ipv6Bytes(a) : ipv4Bytes(a);
  if (!b) return null;
  return isMappedV4(b) ? b.slice(12) : b;
}

/** The canonical text of an IP literal (lower case, IPv6 compressed, IPv4-mapped IPv6 as IPv4); null when not an IP. */
export function normalizeIp(input: string): string | null {
  const b = parseIp(input);
  return b ? formatBytes(b) : null;
}

/** Parses `address` or `address/prefix` (IPv4 or IPv6); null when invalid. Host bits are cleared. */
export function parseCidr(input: string): Cidr | null {
  const s = input.trim();
  const slash = s.indexOf('/');
  const addr = slash < 0 ? s : s.slice(0, slash);
  const raw = parseIp(addr);
  if (!raw) return null;
  // `::ffff:10.0.0.0/104` is the IPv4 network 10.0.0.0/8.
  const wasMapped = raw.length === 4 && addr.includes(':');
  let prefix = raw.length * 8;
  if (slash >= 0) {
    const p = s.slice(slash + 1);
    if (!/^\d{1,3}$/.test(p)) return null;
    prefix = Number(p) - (wasMapped ? 96 : 0);
    if (prefix < 0 || prefix > raw.length * 8) return null;
  }
  const bytes = raw.slice();
  for (let i = 0; i < bytes.length; i++) bytes[i] = bytes[i]! & byteMask(prefix, i);
  return { bytes, prefix, text: `${formatBytes(bytes)}/${prefix}` };
}

/** The mask of byte `i` for a prefix length. */
const byteMask = (prefix: number, i: number) => {
  const keep = Math.max(0, Math.min(8, prefix - i * 8));
  return (0xff << (8 - keep)) & 0xff;
};

/** Whether the IP `address` (text in any form `parseIp` takes, or bytes) lies in `cidr`; false for an invalid address or another family. */
export function cidrContains(cidr: Cidr, address: string | Uint8Array): boolean {
  const b = typeof address === 'string' ? parseIp(address) : address;
  if (!b || b.length !== cidr.bytes.length) return false;
  for (let i = 0; i < b.length; i++) if ((b[i]! & byteMask(cidr.prefix, i)) !== cidr.bytes[i]) return false;
  return true;
}
