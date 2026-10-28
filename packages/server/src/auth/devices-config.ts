import { type Cidr, parseCidr } from '../net.js';

/**
 * Devices and forward-auth configuration (CONTRACT "Devices and forward-auth"), read once by `awm serve` at start:
 * `AWM_DEVICE_PORTAL`, `AWM_DEVICE_DOMAINS` and `AWM_DEVICE_ADMIN_IPS`.
 */
export interface DeviceConfig {
  /** The portal host (`host` or `host:port`, lowercase); null = the `Host` of the request being answered. */
  portal: string | null;
  /** Parent domains a service host may belong to (lowercase, no leading dot); default `['home']`. */
  domains: string[];
  /**
   * Who may approve devices while `AWM_AUTH` is off (`AWM_DEVICE_ADMIN_IPS`): empty = anyone who can open the board;
   * otherwise only these addresses / networks (and loopback). Ignored when a token is required (then an admin user).
   */
  adminIps: Cidr[];
  /** Human-readable `adminIps` for the startup line. */
  adminIpLabels: string[];
}

export const DEFAULT_DEVICE_DOMAINS = ['home'];

export const DEFAULT_DEVICE_CONFIG: DeviceConfig = {
  portal: null,
  domains: DEFAULT_DEVICE_DOMAINS,
  adminIps: [],
  adminIpLabels: [],
};

export class DeviceConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DeviceConfigError';
  }
}

const HOST_RE = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*$/;

/** Whether `h` is a DNS host name (lowercase labels of letters, digits and inner hyphens). */
export const isHostName = (h: string) => h.length <= 253 && HOST_RE.test(h);

/**
 * Parses `AWM_DEVICE_PORTAL` (a host, optionally `host:port`), `AWM_DEVICE_DOMAINS` (comma-separated domains, default
 * `home`) and `AWM_DEVICE_ADMIN_IPS` (comma-separated IPv4 / IPv6 addresses or CIDRs). Throws `DeviceConfigError`
 * naming the variable and the entry on an invalid value.
 */
export function loadDeviceConfig(env: NodeJS.ProcessEnv): DeviceConfig {
  let portal: string | null = null;
  const rawPortal = env.AWM_DEVICE_PORTAL?.trim().toLowerCase();
  if (rawPortal) {
    const m = /^([^:]+)(?::(\d{1,5}))?$/.exec(rawPortal);
    if (!m || !isHostName(m[1]!) || (m[2] !== undefined && Number(m[2]) > 65535))
      throw new DeviceConfigError(
        `Invalid AWM_DEVICE_PORTAL ${JSON.stringify(rawPortal)}: expected a host or host:port`,
      );
    portal = rawPortal;
  }
  let domains = DEFAULT_DEVICE_DOMAINS;
  if (env.AWM_DEVICE_DOMAINS?.trim()) {
    domains = [];
    for (const raw of env.AWM_DEVICE_DOMAINS.split(',')) {
      const d = raw.trim().toLowerCase().replace(/^\.+/, '');
      if (!d) continue;
      if (!isHostName(d))
        throw new DeviceConfigError(
          `Invalid AWM_DEVICE_DOMAINS entry ${JSON.stringify(raw.trim())}: expected a domain`,
        );
      if (!domains.includes(d)) domains.push(d);
    }
  }
  const adminIps: Cidr[] = [];
  const adminIpLabels: string[] = [];
  for (const raw of (env.AWM_DEVICE_ADMIN_IPS ?? '').split(',')) {
    const entry = raw.trim();
    if (!entry) continue;
    const cidr = parseCidr(entry);
    if (!cidr)
      throw new DeviceConfigError(
        `Invalid AWM_DEVICE_ADMIN_IPS entry ${JSON.stringify(entry)}: expected an IPv4/IPv6 address or CIDR`,
      );
    if (adminIps.some((c) => c.text === cidr.text)) continue;
    adminIps.push(cidr);
    adminIpLabels.push(cidr.prefix === cidr.bytes.length * 8 ? cidr.text.slice(0, cidr.text.indexOf('/')) : cidr.text);
  }
  return { portal, domains, adminIps, adminIpLabels };
}

/** Startup line for what is set (nothing when every value is the default). */
export function deviceConfigLogLines(cfg: DeviceConfig): string[] {
  const lines: string[] = [];
  const isDefault =
    cfg.portal === null && cfg.domains.join(',') === DEFAULT_DEVICE_DOMAINS.join(',') && cfg.adminIps.length === 0;
  if (isDefault) return lines;
  lines.push(
    `devices: portal ${cfg.portal ?? '(request Host)'}, service hosts under ${cfg.domains.map((d) => `*.${d}`).join(', ')}` +
      (cfg.adminIps.length > 0 ? `, approval with auth off only from loopback, ${cfg.adminIpLabels.join(', ')}` : ''),
  );
  return lines;
}

/** Host without port, lowercase (`Kamery.home:8080` -> `kamery.home`, `[::1]:80` -> `[::1]`); undefined when empty. */
export function hostWithoutPort(value: string | null | undefined): string | undefined {
  const v = value?.trim().toLowerCase();
  if (!v) return undefined;
  if (v.startsWith('[')) {
    const end = v.indexOf(']');
    return end > 0 ? v.slice(0, end + 1) : undefined;
  }
  const colon = v.indexOf(':');
  return colon < 0 ? v : v.slice(0, colon) || undefined;
}

/**
 * Whether `host` (lowercase, no port) is a service host: `<x>.<domain>` for one of the device domains, and not the
 * portal host itself.
 */
export function isServiceHost(cfg: DeviceConfig, host: string | undefined, portalHost: string | undefined): boolean {
  if (!host || !isHostName(host)) return false;
  if (portalHost !== undefined && host === hostWithoutPort(portalHost)) return false;
  return cfg.domains.some((d) => host.length > d.length + 1 && host.endsWith(`.${d}`));
}

/**
 * The `rd` URL when it is an absolute `http:` / `https:` URL without userinfo whose host is a service host; else
 * null. Never redirect to anything else (no open redirect).
 */
export function validRd(cfg: DeviceConfig, rd: string | undefined, portalHost: string | undefined): URL | null {
  if (!rd) return null;
  let url: URL;
  try {
    url = new URL(rd);
  } catch {
    return null;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
  if (url.username || url.password) return null;
  // `new URL` accepts `http:kamery.home` and backslashes; only take what was written as `scheme://`.
  if (!/^https?:\/\//i.test(rd)) return null;
  return isServiceHost(cfg, url.hostname.toLowerCase(), portalHost) ? url : null;
}
