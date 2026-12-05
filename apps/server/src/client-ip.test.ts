import { describe, expect, it } from 'vitest';
import { canonicalIp, CidrError, cidrContains, parseCidr, parseCidrList, parseIp, resolveClientIp, throttleKey } from './client-ip.js';

const contains = (cidr: string, ip: string) => {
  const b = parseIp(ip);
  if (!b) throw new Error(`bad test address ${ip}`);
  return cidrContains(parseCidr(cidr), b);
};

describe('parseIp / canonicalIp', () => {
  it.each([
    ['192.0.2.1', '192.0.2.1'],
    ['::ffff:192.0.2.1', '192.0.2.1'],
    ['::FFFF:c000:0201', '192.0.2.1'],
    ['0:0:0:0:0:ffff:192.0.2.1', '192.0.2.1'],
    ['2001:DB8:0:0:0:0:0:1', '2001:db8::1'],
    ['2001:db8:0:0:1:0:0:1', '2001:db8::1:0:0:1'],
    ['::1', '::1'],
    ['::', '::'],
    ['fe80::', 'fe80::'],
    ['2001:db8:1:2:3:4:5:6', '2001:db8:1:2:3:4:5:6'],
    ['2001:db8::', '2001:db8::'],
  ])('%s -> %s', (input, out) => {
    expect(canonicalIp(input)).toBe(out);
  });

  it.each(['', 'unknown', '192.0.2', '192.0.2.256', '192.0.2.1:8080', '[2001:db8::1]', 'fe80::1%eth0', '2001:db8::1::2', '1.2.3.4/32', '01.2.3.4', 'g::1'])(
    'rejects %j',
    (input) => {
      expect(parseIp(input)).toBeNull();
    },
  );
});

describe('parseCidr / cidrContains', () => {
  it('matches IPv4 ranges, including peers reported in IPv4-mapped IPv6 form', () => {
    expect(contains('192.0.2.0/24', '192.0.2.77')).toBe(true);
    expect(contains('192.0.2.0/24', '::ffff:192.0.2.77')).toBe(true);
    expect(contains('192.0.2.0/24', '192.0.3.1')).toBe(false);
    expect(contains('10.0.0.0/8', '10.255.255.255')).toBe(true);
    expect(contains('172.16.0.0/12', '172.31.0.1')).toBe(true);
    expect(contains('172.16.0.0/12', '172.32.0.1')).toBe(false);
    expect(contains('192.0.2.10', '192.0.2.10')).toBe(true);
    expect(contains('192.0.2.10', '192.0.2.11')).toBe(false);
    expect(contains('0.0.0.0/0', '198.51.100.1')).toBe(true);
    // An IPv4 range never matches a native IPv6 address.
    expect(contains('0.0.0.0/0', '2001:db8::1')).toBe(false);
  });

  it('matches IPv6 ranges and IPv4-mapped IPv6 ranges', () => {
    expect(contains('2001:db8::/32', '2001:db8:ffff::1')).toBe(true);
    expect(contains('2001:db8::/32', '2001:db9::1')).toBe(false);
    expect(contains('fd00::/8', 'fdab:cdef::1')).toBe(true);
    expect(contains('::1', '::1')).toBe(true);
    expect(contains('::1', '::2')).toBe(false);
    expect(contains('2001:db8::/127', '2001:db8::1')).toBe(true);
    expect(contains('2001:db8::/127', '2001:db8::2')).toBe(false);
    expect(contains('::ffff:192.0.2.0/120', '192.0.2.5')).toBe(true);
    expect(contains('::ffff:192.0.2.0/120', '192.0.3.5')).toBe(false);
    // Native IPv6 loopback is not the IPv4 loopback.
    expect(contains('127.0.0.1', '::1')).toBe(false);
  });

  it('canonicalises entries', () => {
    expect(parseCidr(' 192.0.2.0/24 ').text).toBe('192.0.2.0/24');
    expect(parseCidr('192.0.2.10').text).toBe('192.0.2.10/32');
    // IPv4-mapped entries (the form Node reports Docker peers in) must round-trip through their own text.
    for (const entry of ['::ffff:192.0.2.3', '::ffff:10.0.0.0/104', '::ffff:0:0/96']) {
      const c = parseCidr(entry);
      expect(parseCidr(c.text)).toEqual(c);
      expect(parseCidrList(c.text)).toEqual([c]);
    }
    expect(parseCidr('::ffff:192.0.2.3').text).toBe('192.0.2.3/32');
    expect(parseCidr('::ffff:10.0.0.0/104').text).toBe('10.0.0.0/8');
    expect(parseCidr('::/80').text).toBe('::/80');
    expect(parseCidr('2001:DB8::/32').text).toBe('2001:db8::/32');
    expect(parseCidr('::1').text).toBe('::1/128');
  });

  it.each(['192.0.2.0/33', '2001:db8::/129', '192.0.2.10/24', '2001:db8::1/32', 'example.com', '192.0.2.0/24/1', '192.0.2.0/', '192.0.2.0/-1', '192.0.2.0/0x1'])(
    'rejects %j',
    (entry) => {
      expect(() => parseCidr(entry)).toThrow(CidrError);
    },
  );

  it('parses a list, skipping empty entries, and names a bad entry by position only', () => {
    expect(parseCidrList('').map((c) => c.text)).toEqual([]);
    expect(parseCidrList(' 10.0.0.0/8 , ,::1').map((c) => c.text)).toEqual(['10.0.0.0/8', '::1/128']);
    let message = '';
    try {
      parseCidrList('10.0.0.0/8,not-a-range-secretish');
    } catch (err) {
      message = (err as Error).message;
    }
    expect(message).toBe('entry 2 is not an IP address or CIDR range');
  });
});

describe('resolveClientIp', () => {
  const proxies = parseCidrList('192.0.2.10, 10.0.0.0/8');

  it('uses the peer address when nothing is trusted, ignoring any X-Forwarded-For', () => {
    expect(resolveClientIp('::ffff:198.51.100.7', '203.0.113.9', [])).toBe('198.51.100.7');
    expect(resolveClientIp('198.51.100.7', undefined, [])).toBe('198.51.100.7');
  });

  it('ignores X-Forwarded-For from a peer that is not a trusted proxy (spoofing attempt)', () => {
    expect(resolveClientIp('198.51.100.7', '203.0.113.9', proxies)).toBe('198.51.100.7');
  });

  it('takes the rightmost untrusted address through a trusted proxy', () => {
    expect(resolveClientIp('::ffff:192.0.2.10', '203.0.113.9', proxies)).toBe('203.0.113.9');
    // Two proxies: the inner one (10.1.2.3) is trusted and skipped.
    expect(resolveClientIp('192.0.2.10', '203.0.113.9, 10.1.2.3', proxies)).toBe('203.0.113.9');
    // Repeated headers arrive joined with ", ".
    expect(resolveClientIp('192.0.2.10', '2001:DB8::5,  10.1.2.3', proxies)).toBe('2001:db8::5');
  });

  it('ignores a spoofed leftmost entry passed along by a trusted proxy that appends', () => {
    // The client sent "X-Forwarded-For: 198.51.100.1"; the proxy appended the real peer.
    expect(resolveClientIp('192.0.2.10', '198.51.100.1, 203.0.113.9', proxies)).toBe('203.0.113.9');
    expect(resolveClientIp('192.0.2.10', '10.9.9.9, 203.0.113.9', proxies)).toBe('203.0.113.9');
  });

  it('never walks past an entry that is not a plain address', () => {
    expect(resolveClientIp('192.0.2.10', '203.0.113.9, garbage', proxies)).toBe('192.0.2.10');
    expect(resolveClientIp('192.0.2.10', '203.0.113.9, garbage, 10.1.2.3', proxies)).toBe('10.1.2.3');
    expect(resolveClientIp('192.0.2.10', '203.0.113.9:4711', proxies)).toBe('192.0.2.10');
    expect(resolveClientIp('192.0.2.10', '', proxies)).toBe('192.0.2.10');
    expect(resolveClientIp('192.0.2.10', '203.0.113.9,', proxies)).toBe('192.0.2.10');
  });

  it('uses the peer when a trusted proxy sends no header, and the leftmost hop when every hop is trusted', () => {
    expect(resolveClientIp('192.0.2.10', undefined, proxies)).toBe('192.0.2.10');
    expect(resolveClientIp('192.0.2.10', '10.0.0.5, 10.0.0.6', proxies)).toBe('10.0.0.5');
  });

  it('returns undefined only for an unknown or unparsable peer', () => {
    expect(resolveClientIp(undefined, '203.0.113.9', proxies)).toBeUndefined();
    expect(resolveClientIp('not-an-ip', '203.0.113.9', proxies)).toBeUndefined();
  });
});

describe('throttleKey', () => {
  it('keys IPv4 by address and IPv6 by /64', () => {
    expect(throttleKey('203.0.113.9')).toBe('203.0.113.9');
    expect(throttleKey('2001:db8:1:2:aaaa::1')).toBe('2001:db8:1:2::/64');
    expect(throttleKey('2001:db8:1:2:bbbb::9')).toBe(throttleKey('2001:db8:1:2:aaaa::1'));
    expect(throttleKey('2001:db8:1:3::1')).not.toBe(throttleKey('2001:db8:1:2::1'));
  });
});
