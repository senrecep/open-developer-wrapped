// Connection base URL screening (§9.5): https only, and every resolved address must be a public unicast address
// (private ranges only with the self-hosted opt-in). The screen covers special-purpose IPv4/IPv6 ranges and every
// standard IPv6 form that carries an IPv4 address (mapped, compatible, SIIT, NAT64, 6to4, ISATAP), so a host cannot
// reach loopback or metadata through a translator. Residual risks: DNS can change between this check and the request
// (the server re-validates on a short TTL, the fetch itself resolves again), and an operator-chosen network-specific
// NAT64 prefix (RFC 6052 section 2.2) cannot be recognised from the address alone.
import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { RouteDeniedError } from './route-denied.js';

export interface ValidateBaseUrlOptions {
  /**
   * Self-hosted opt-in: allow 'private' addresses (RFC 1918, CGNAT 100.64/10, benchmarking 198.18/15, IPv6 ULA
   * fc00::/7, site-local fec0::/10, benchmarking 2001:2::/48, the local-use NAT64 prefix 64:ff9b:1::/48). Never
   * allows a 'forbidden' address.
   */
  allowPrivateNetwork: boolean;
  /** Host -> addresses. Default: node:dns/promises lookup with all: true. */
  resolve?: (host: string) => Promise<string[]>;
}

/** 'forbidden' is never allowed, 'private' only with the self-hosted opt-in. Order: forbidden > private > public. */
export type AddressClass = 'public' | 'private' | 'forbidden';

async function defaultResolve(host: string): Promise<string[]> {
  const records = await lookup(host, { all: true, verbatim: true });
  return records.map((r) => r.address);
}

/**
 * Validates a connection base URL and returns it parsed (a trailing `/` on a non-root path is removed). Throws
 * RouteDeniedError 'insecure_base_url' for a non-https URL, userinfo, a query or a fragment, and 'forbidden_address'
 * when the host is, or resolves to, an address {@link classifyAddress} calls 'forbidden' (loopback, link-local,
 * metadata, unspecified, multicast, reserved, or an IPv6 form carrying one of those), or 'private' without
 * `allowPrivateNetwork`. DNS errors propagate unchanged.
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

/**
 * Classifies an IP literal; anything that does not parse is forbidden. An IPv6 address that carries an IPv4 address
 * (::ffff:a.b.c.d mapped, ::a.b.c.d compatible, ::ffff:0:a.b.c.d SIIT, 64:ff9b::/96 and 64:ff9b:1::/48 NAT64,
 * 2002::/16 6to4, ISATAP interface ids) is at least as bad as that IPv4 address. Every matching rule applies and the
 * worst class wins.
 */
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


const RANK: Record<AddressClass, number> = { public: 0, private: 1, forbidden: 2 };

function worse(a: AddressClass, b: AddressClass): AddressClass {
  return RANK[a] >= RANK[b] ? a : b;
}

/** True when the unsigned 32-bit `addr` lies in base/bits. */
function inV4(addr: number, base: string, bits: number): boolean {
  const b = parseIPv4(base) as number;
  const size = 2 ** (32 - bits);
  return Math.floor(addr / size) === Math.floor(b / size);
}

const V4_FORBIDDEN: ReadonlyArray<readonly [string, number]> = [
  ['0.0.0.0', 8], // unspecified / "this network"
  ['127.0.0.0', 8], // loopback
  ['169.254.0.0', 16], // link-local, incl. 169.254.169.254 metadata
  ['192.0.0.0', 24], // IETF protocol assignments (incl. 192.0.0.170/171 NAT64 discovery)
  ['192.88.99.0', 24], // 6to4 relay anycast (deprecated, RFC 7526)
  ['224.0.0.0', 4], // multicast
  ['240.0.0.0', 4], // reserved + broadcast
];

// TEST-NETs (192.0.2/24, 198.51.100/24, 203.0.113/24) stay public: not Internet-routable, and synthetic tests use them.
const V4_PRIVATE: ReadonlyArray<readonly [string, number]> = [
  ['10.0.0.0', 8],
  ['172.16.0.0', 12],
  ['192.168.0.0', 16],
  ['100.64.0.0', 10], // CGNAT
  ['198.18.0.0', 15], // benchmarking (RFC 2544), also used by fake-IP proxies
];

/** `a` is an unsigned 32-bit IPv4 address. */
function classifyIPv4(a: number): AddressClass {
  if (V4_FORBIDDEN.some(([b, n]) => inV4(a, b, n))) return 'forbidden';
  return V4_PRIVATE.some(([b, n]) => inV4(a, b, n)) ? 'private' : 'public';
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

/**
 * The unsigned IPv4 address built from four octets. Multiplication, not `<<`, so a first octet >= 128 stays positive
 * (a signed result would match no range and read as public).
 */
function v4FromOctets(o1: number, o2: number, o3: number, o4: number): number {
  return ((o1 * 256 + o2) * 256 + o3) * 256 + o4;
}

const hi = (group: number): number => group >> 8;
const lo = (group: number): number => group & 0xff;

/**
 * The IPv4 address embedded in a 64:ff9b:1::/48 address under each RFC 6052 section 2.2 layout whose prefix fits in
 * the /48 (prefix lengths /48, /56, /64, /96). Bits 64-71 (the u-octet) are never part of the IPv4 address.
 */
function localUseNat64Candidates(g: readonly number[]): number[] {
  const [, , , g3 = 0, g4 = 0, g5 = 0, g6 = 0, g7 = 0] = g;
  return [
    v4FromOctets(hi(g3), lo(g3), lo(g4), hi(g5)), // /48: bits 48-63 + 72-87
    v4FromOctets(lo(g3), lo(g4), hi(g5), lo(g5)), // /56: bits 56-63 + 72-95
    v4FromOctets(lo(g4), hi(g5), lo(g5), hi(g6)), // /64: bits 72-103
    v4FromOctets(hi(g6), lo(g6), hi(g7), lo(g7)), // /96: bits 96-127
  ];
}

/** Classifies eight 16-bit groups: every matching rule applies, the worst class wins. */
function classifyIPv6(g: readonly number[]): AddressClass {
  const [g0 = 0, g1 = 0, g2 = 0, g3 = 0, g4 = 0, g5 = 0, g6 = 0, g7 = 0] = g;
  const low32 = g6 * 65536 + g7; // bits 96-127, unsigned
  const first64Zero = g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0;
  let cls: AddressClass = 'public';
  const apply = (c: AddressClass): void => {
    cls = worse(cls, c);
  };

  // ::/96 family: unspecified, loopback, and the forms that carry an IPv4 address in bits 96-127.
  if (first64Zero && g4 === 0) {
    if (g5 === 0 && g6 === 0 && g7 <= 1) return 'forbidden'; // :: and ::1
    if (g5 === 0xffff || g5 === 0) apply(classifyIPv4(low32)); // ::ffff:a.b.c.d mapped, ::a.b.c.d compatible
  }
  if (first64Zero && g4 === 0xffff && g5 === 0) apply(classifyIPv4(low32)); // ::ffff:0:a.b.c.d IPv4-translated (SIIT)

  if (g0 === 0x0100 && g1 === 0 && g2 === 0 && g3 === 0) apply('forbidden'); // 100::/64 discard-only

  // NAT64. Well-known 64:ff9b::/96: the IPv4 address in bits 96-127.
  if (g0 === 0x0064 && g1 === 0xff9b && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0) apply(classifyIPv4(low32));
  // Local-use 64:ff9b:1::/48 (RFC 8215): never public, and as bad as the IPv4 address under any layout.
  if (g0 === 0x0064 && g1 === 0xff9b && g2 === 0x0001) {
    apply('private');
    for (const v4 of localUseNat64Candidates(g)) apply(classifyIPv4(v4));
  }

  if (g0 === 0x2001 && g1 === 0) apply('forbidden'); // 2001::/32 Teredo
  if (g0 === 0x2001 && g1 === 0x0002 && g2 === 0) apply('private'); // 2001:2::/48 benchmarking
  if (g0 === 0x2001 && (g1 & 0xfff0) === 0x0010) apply('forbidden'); // 2001:10::/28 ORCHID (deprecated)
  if (g0 === 0x2001 && (g1 & 0xfff0) === 0x0020) apply('forbidden'); // 2001:20::/28 ORCHIDv2

  if (g0 === 0x2002) apply(classifyIPv4(g1 * 65536 + g2)); // 2002::/16 6to4: the IPv4 address in bits 16-47

  if ((g0 & 0xffc0) === 0xfe80) apply('forbidden'); // fe80::/10 link-local
  if ((g0 & 0xffc0) === 0xfec0) apply('private'); // fec0::/10 site-local (deprecated)
  if ((g0 & 0xff00) === 0xff00) apply('forbidden'); // ff00::/8 multicast
  if ((g0 & 0xfe00) === 0xfc00) apply('private'); // fc00::/7 unique local
  // fd00:ec2::254 (EC2 IMDS over IPv6)
  if (g0 === 0xfd00 && g1 === 0x0ec2 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0 && g6 === 0 && g7 === 0x254) {
    apply('forbidden');
  }

  // ISATAP (RFC 5214): interface id 0000:5efe or 0200:5efe (the u/g bits are ignored) carries an IPv4 address in
  // bits 96-127; the prefix keeps its own class from the rules above.
  if ((g4 & 0xfcff) === 0 && g5 === 0x5efe) apply(classifyIPv4(low32));

  return cls;
}
