import { isIPv4, isIPv6 } from 'node:net';

/**
 * Client address resolution (report §11.7) for the login throttle and Better Auth's rate limiter.
 *
 * By default only the TCP peer address counts. Behind a reverse proxy every request arrives from the proxy, so
 * ODW_TRUSTED_PROXIES lists the proxy addresses (IPs or CIDR ranges): only when the peer matches one of them is
 * X-Forwarded-For read, walking from the right and skipping trusted hops. The first untrusted address is the
 * client. Entries left of it were written by the client and are never used. A spoofed header from an untrusted
 * peer is ignored entirely.
 *
 * Addresses are handled as 16 bytes (IPv4 as IPv4-mapped IPv6), so `192.0.2.1` and `::ffff:192.0.2.1` are the same
 * address and an IPv4 range also matches a peer that Node reports in mapped form.
 */

/** A parsed CIDR range: network bytes (16) and prefix length in bits of the 128-bit form. */
export interface Cidr {
  readonly bytes: Uint8Array;
  readonly bits: number;
  /** Canonical text, e.g. `192.0.2.0/24` or `2001:db8::/32`. */
  readonly text: string;
}

const HEX_GROUP = /^[0-9a-f]{1,4}$/;

/** Parses an IPv4 or IPv6 literal (no brackets, port or zone) into 16 bytes; null when it is not one. */
export function parseIp(input: string): Uint8Array | null {
  const s = input.trim().toLowerCase();
  if (isIPv4(s)) {
    const b = new Uint8Array(16);
    b[10] = 0xff;
    b[11] = 0xff;
    s.split('.').forEach((o, i) => (b[12 + i] = Number(o)));
    return b;
  }
  if (!isIPv6(s) || s.includes('%')) return null;
  let text = s;
  const lastColon = text.lastIndexOf(':');
  const tail = text.slice(lastColon + 1);
  if (tail.includes('.')) {
    if (!isIPv4(tail)) return null;
    const o = tail.split('.').map(Number) as [number, number, number, number];
    text = `${text.slice(0, lastColon + 1)}${((o[0] << 8) | o[1]).toString(16)}:${((o[2] << 8) | o[3]).toString(16)}`;
  }
  const halves = text.split('::');
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(':') : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  const fill = halves.length === 2 ? 8 - left.length - right.length : 0;
  if (fill < 0 || (halves.length === 2 && fill === 0)) return null;
  const groups = [...left, ...Array<string>(fill).fill('0'), ...right];
  if (groups.length !== 8 || !groups.every((g) => HEX_GROUP.test(g))) return null;
  const b = new Uint8Array(16);
  groups.forEach((g, i) => {
    const n = Number.parseInt(g, 16);
    b[i * 2] = n >> 8;
    b[i * 2 + 1] = n & 0xff;
  });
  return b;
}

function isV4Mapped(b: Uint8Array): boolean {
  for (let i = 0; i < 10; i++) if (b[i] !== 0) return false;
  return b[10] === 0xff && b[11] === 0xff;
}

/** Canonical text: dotted IPv4 for IPv4 and IPv4-mapped addresses, RFC 5952 compressed lower-case IPv6 otherwise. */
export function formatIp(b: Uint8Array): string {
  if (isV4Mapped(b)) return `${b[12]}.${b[13]}.${b[14]}.${b[15]}`;
  const groups: number[] = [];
  for (let i = 0; i < 16; i += 2) groups.push(((b[i] ?? 0) << 8) | (b[i + 1] ?? 0));
  // Longest run of two or more zero groups (first one on a tie) becomes "::".
  let bestStart = -1;
  let bestLen = 1;
  for (let i = 0; i < 8; ) {
    if (groups[i] !== 0) {
      i++;
      continue;
    }
    let j = i;
    while (j < 8 && groups[j] === 0) j++;
    if (j - i > bestLen) {
      bestStart = i;
      bestLen = j - i;
    }
    i = j;
  }
  const hex = groups.map((g) => g.toString(16));
  if (bestStart < 0) return hex.join(':');
  return `${hex.slice(0, bestStart).join(':')}::${hex.slice(bestStart + bestLen).join(':')}`;
}

/** Canonical form of an address literal, or undefined when it is not one. */
export function canonicalIp(input: string): string | undefined {
  const b = parseIp(input);
  return b ? formatIp(b) : undefined;
}

function maskBits(b: Uint8Array, bits: number): Uint8Array {
  const out = new Uint8Array(16);
  for (let i = 0; i < 16; i++) {
    const keep = Math.max(0, Math.min(8, bits - i * 8));
    out[i] = (b[i] ?? 0) & ((0xff << (8 - keep)) & 0xff);
  }
  return out;
}

/** Thrown by {@link parseCidr} for an entry that is not an address or range; the message names the problem only. */
export class CidrError extends Error {}

/**
 * Parses `address` or `address/prefix`. IPv4 prefixes are 0-32, IPv6 0-128; an address without a prefix is a single
 * host. Host bits after the prefix must be zero (`192.0.2.10/24` is refused: it is ambiguous).
 */
export function parseCidr(entry: string): Cidr {
  const [addr = '', prefix, extra] = entry.trim().split('/');
  if (extra !== undefined) throw new CidrError('has more than one "/"');
  const bytes = parseIp(addr);
  if (!bytes) throw new CidrError('is not an IP address or CIDR range');
  const v4 = isIPv4(addr.trim());
  const max = v4 ? 32 : 128;
  let len = max;
  if (prefix !== undefined) {
    if (!/^\d{1,3}$/.test(prefix) || Number(prefix) > max) throw new CidrError(`has an invalid prefix length (0-${max})`);
    len = Number(prefix);
  }
  const bits = v4 ? 96 + len : len;
  const network = maskBits(bytes, bits);
  if (!network.every((v, i) => v === bytes[i])) throw new CidrError('has host bits set after the prefix');
  // formatIp prints IPv4-mapped networks as dotted IPv4, so the text prefix must be in IPv4 terms too; otherwise
  // `::ffff:192.0.2.1` would round-trip as `192.0.2.1/128` and fail to parse again.
  const shown = formatIp(network);
  return { bytes: network, bits, text: `${shown}/${shown.includes('.') ? bits - 96 : bits}` };
}

/**
 * Parses a comma-separated list; empty entries are skipped. Throws {@link CidrError} naming the bad entry by its
 * 1-based position only, so the message never echoes configuration text.
 */
export function parseCidrList(raw: string): Cidr[] {
  const out: Cidr[] = [];
  raw.split(',').forEach((part, i) => {
    const entry = part.trim();
    if (entry === '') return;
    try {
      out.push(parseCidr(entry));
    } catch (err) {
      if (err instanceof CidrError) throw new CidrError(`entry ${i + 1} ${err.message}`);
      throw err;
    }
  });
  return out;
}

export function cidrContains(cidr: Cidr, ip: Uint8Array): boolean {
  const full = cidr.bits >> 3;
  for (let i = 0; i < full; i++) if (cidr.bytes[i] !== ip[i]) return false;
  const rest = cidr.bits & 7;
  if (rest === 0) return true;
  const mask = (0xff << (8 - rest)) & 0xff;
  return ((ip[full] ?? 0) & mask) === cidr.bytes[full];
}

/**
 * The client address for a request: the canonical peer address, or, when the peer is a trusted proxy, the rightmost
 * X-Forwarded-For entry that is not itself trusted. Walking stops at an entry that is not a plain address (port,
 * brackets, zone, garbage): the hop to its right is used, never anything further left. When every entry is trusted
 * the leftmost one is used. Undefined only when the peer address is unknown.
 */
export function resolveClientIp(peer: string | undefined, forwardedFor: string | undefined, trusted: readonly Cidr[]): string | undefined {
  const peerBytes = peer === undefined ? null : parseIp(peer);
  if (!peerBytes) return undefined;
  const isTrusted = (b: Uint8Array) => trusted.some((c) => cidrContains(c, b));
  if (trusted.length === 0 || forwardedFor === undefined || !isTrusted(peerBytes)) return formatIp(peerBytes);
  const entries = forwardedFor.split(',');
  let client = peerBytes;
  for (let i = entries.length - 1; i >= 0; i--) {
    const hop = parseIp(entries[i] ?? '');
    if (!hop) break;
    client = hop;
    if (!isTrusted(hop)) break;
  }
  return formatIp(client);
}

/**
 * Throttle key for a canonical client address: the address itself for IPv4, the /64 prefix for IPv6 (one host
 * usually owns a whole /64, so per-address keys would be trivial to rotate; Better Auth's limiter does the same).
 */
export function throttleKey(ip: string): string {
  const b = parseIp(ip);
  if (!b || isV4Mapped(b)) return ip;
  return `${formatIp(maskBits(b, 64))}/64`;
}
