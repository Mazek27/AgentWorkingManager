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
