// Connection base URL screening (§9.5): https only, and every resolved address must be a public unicast address
// (private ranges only with the self-hosted opt-in). DNS rebinding between this check and the request is an accepted
// v1 risk: cloud providers use fixed hosts, self-managed hosts arrive in P7.
import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { RouteDeniedError } from './route-denied.js';

export interface ValidateBaseUrlOptions {
  /** Self-hosted opt-in: allow RFC 1918, CGNAT (100.64/10) and IPv6 ULA (fc00::/7) addresses. */
  allowPrivateNetwork: boolean;
  /** Host -> addresses. Default: node:dns/promises lookup with all: true. */
  resolve?: (host: string) => Promise<string[]>;
}

type AddressClass = 'public' | 'private' | 'forbidden';

async function defaultResolve(host: string): Promise<string[]> {
  const records = await lookup(host, { all: true, verbatim: true });
  return records.map((r) => r.address);
}

/**
 * Validates a connection base URL and returns it parsed (a trailing `/` on a non-root path is removed). Throws
 * RouteDeniedError 'insecure_base_url' for a non-https URL, userinfo, a query or a fragment, and 'forbidden_address'
 * when the host is, or resolves to, a loopback, link-local, metadata, unspecified, multicast or reserved address, or a
 * private address without `allowPrivateNetwork`. DNS errors propagate unchanged.
 */
export async function validateBaseUrl(raw: string, o: ValidateBaseUrlOptions): Promise<URL> {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new RouteDeniedError('insecure_base_url');
  }
  if (url.protocol !== 'https:') throw new RouteDeniedError('insecure_base_url');
  if (url.username !== '' || url.password !== '') throw new RouteDeniedError('insecure_base_url');
  if (url.search !== '' || url.hash !== '' || raw.includes('?') || raw.includes('#')) {
    throw new RouteDeniedError('insecure_base_url');
  }
  if (url.hostname === '') throw new RouteDeniedError('insecure_base_url');

  const host = url.hostname.startsWith('[') ? url.hostname.slice(1, -1) : url.hostname;
  const addresses = isIP(host) !== 0 ? [host] : await (o.resolve ?? defaultResolve)(host);
  if (addresses.length === 0) throw new RouteDeniedError('forbidden_address');
  for (const address of addresses) {
    const cls = classifyAddress(address);
    if (cls === 'forbidden' || (cls === 'private' && !o.allowPrivateNetwork)) {
      throw new RouteDeniedError('forbidden_address');
    }
  }
  if (url.pathname.length > 1 && url.pathname.endsWith('/')) url.pathname = url.pathname.slice(0, -1);
  return url;
}

/** Classifies an IP literal; anything that does not parse is forbidden. */
export function classifyAddress(address: string): AddressClass {
  const family = isIP(address);
  if (family === 4) {
    const v4 = parseIPv4(address);
    return v4 === null ? 'forbidden' : classifyIPv4(v4);
  }
  if (family === 6) {
    const v6 = parseIPv6(address);
    return v6 === null ? 'forbidden' : classifyIPv6(v6);
  }
  return 'forbidden';
}

function parseIPv4(s: string): number | null {
  const parts = s.split('.');
  if (parts.length !== 4) return null;
  let n = 0;
  for (const p of parts) {
    if (!/^\d{1,3}$/.test(p)) return null;
    const v = Number(p);
    if (v > 255) return null;
    n = n * 256 + v;
  }
  return n;
}

function inV4(addr: number, base: string, bits: number): boolean {
  const b = parseIPv4(base) as number;
  const size = 2 ** (32 - bits);
  return Math.floor(addr / size) === Math.floor(b / size);
}

function classifyIPv4(a: number): AddressClass {
  const forbidden: Array<[string, number]> = [
    ['0.0.0.0', 8], // unspecified / "this network"
    ['127.0.0.0', 8], // loopback
    ['169.254.0.0', 16], // link-local, incl. 169.254.169.254 metadata
    ['224.0.0.0', 4], // multicast
    ['240.0.0.0', 4], // reserved + broadcast
  ];
  if (forbidden.some(([b, n]) => inV4(a, b, n))) return 'forbidden';
  const priv: Array<[string, number]> = [
    ['10.0.0.0', 8],
    ['172.16.0.0', 12],
    ['192.168.0.0', 16],
    ['100.64.0.0', 10],
  ];
  return priv.some(([b, n]) => inV4(a, b, n)) ? 'private' : 'public';
}

/** Eight 16-bit groups, or null. Accepts `::` compression, an embedded dotted IPv4 tail and a `%zone` suffix. */
function parseIPv6(input: string): number[] | null {
  let s = input;
  const zone = s.indexOf('%');
  if (zone >= 0) s = s.slice(0, zone);
  let tail: number[] = [];
  const lastColon = s.lastIndexOf(':');
  if (s.slice(lastColon + 1).includes('.')) {
    const v4 = parseIPv4(s.slice(lastColon + 1));
    if (v4 === null) return null;
    tail = [Math.floor(v4 / 65536), v4 % 65536];
    s = s.slice(0, lastColon + 1);
    if (!s.endsWith('::')) s = s.slice(0, -1);
  }
  const halves = s.split('::');
  if (halves.length > 2) return null;
  const toGroups = (part: string): number[] | null => {
    if (part === '') return [];
    const out: number[] = [];
    for (const g of part.split(':')) {
      if (!/^[0-9a-fA-F]{1,4}$/.test(g)) return null;
      out.push(parseInt(g, 16));
    }
    return out;
  };
  const head = toGroups(halves[0] as string);
  const rest = halves.length === 2 ? toGroups(halves[1] as string) : [];
  if (head === null || rest === null) return null;
  const want = 8 - tail.length;
  let groups: number[];
  if (halves.length === 2) {
    const fill = want - head.length - rest.length;
    if (fill < 0) return null;
    groups = [...head, ...new Array<number>(fill).fill(0), ...rest];
  } else {
    if (head.length !== want) return null;
    groups = head;
  }
  return [...groups, ...tail];
}

function classifyIPv6(g: number[]): AddressClass {
  const [g0 = 0, g1 = 0, g2 = 0, g3 = 0, g4 = 0, g5 = 0, g6 = 0, g7 = 0] = g;
  const firstSixZero = g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0;
  // ::ffff:a.b.c.d (mapped) and ::a.b.c.d (deprecated compatible) carry an IPv4 address.
  if (firstSixZero && (g5 === 0xffff || (g5 === 0 && (g6 !== 0 || g7 > 1)))) {
    return classifyIPv4(g6 * 65536 + g7);
  }
  if (g.every((x) => x === 0)) return 'forbidden'; // ::
  if (firstSixZero && g5 === 0 && g6 === 0 && g7 === 1) return 'forbidden'; // ::1
  if ((g0 & 0xffc0) === 0xfe80) return 'forbidden'; // fe80::/10 link-local
  if ((g0 & 0xff00) === 0xff00) return 'forbidden'; // ff00::/8 multicast
  // fd00:ec2::254 (EC2 IMDS over IPv6)
  if (g0 === 0xfd00 && g1 === 0x0ec2 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0 && g6 === 0 && g7 === 0x254) {
    return 'forbidden';
  }
  if ((g0 & 0xfe00) === 0xfc00) return 'private'; // fc00::/7 unique local
  return 'public';
}
