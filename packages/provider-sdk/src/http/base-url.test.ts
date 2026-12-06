import { describe, expect, it } from 'vitest';
import { classifyAddress, validateBaseUrl, type AddressClass } from './base-url.js';
import { isRouteDeniedError, type RouteDeniedCode } from './route-denied.js';

type Outcome = RouteDeniedCode | string;

async function outcome(raw: string, allowPrivateNetwork = false, resolve?: (h: string) => Promise<string[]>): Promise<Outcome> {
  const noDns = async (): Promise<string[]> => {
    throw new Error('unexpected DNS lookup');
  };
  try {
    return (await validateBaseUrl(raw, { allowPrivateNetwork, resolve: resolve ?? noDns })).href;
  } catch (e) {
    if (isRouteDeniedError(e)) return e.code;
    throw e;
  }
}

describe('validateBaseUrl', () => {
  it.each<[string, Outcome]>([
    ['https://203.0.113.10', 'https://203.0.113.10/'],
    ['https://203.0.113.10/api/v3/', 'https://203.0.113.10/api/v3'],
    ['https://198.51.100.7:8443/api', 'https://198.51.100.7:8443/api'],
    ['https://[2001:db8::1]/', 'https://[2001:db8::1]/'],
    ['http://203.0.113.10', 'insecure_base_url'],
    ['ftp://203.0.113.10', 'insecure_base_url'],
    ['not a url', 'insecure_base_url'],
    ['https://user:pw@203.0.113.10', 'insecure_base_url'],
    ['https://user@203.0.113.10', 'insecure_base_url'],
    ['https://203.0.113.10/?x=1', 'insecure_base_url'],
    ['https://203.0.113.10/?', 'insecure_base_url'],
    ['https://203.0.113.10/#', 'insecure_base_url'],
    ['https://203.0.113.10/#frag', 'insecure_base_url'],
    ['https://127.0.0.1', 'forbidden_address'],
    ['https://127.1.2.3', 'forbidden_address'],
    ['https://0.0.0.0', 'forbidden_address'],
    ['https://169.254.169.254', 'forbidden_address'],
    ['https://224.0.0.1', 'forbidden_address'],
    ['https://255.255.255.255', 'forbidden_address'],
    ['https://[::1]', 'forbidden_address'],
    ['https://[::]', 'forbidden_address'],
    ['https://[::ffff:127.0.0.1]', 'forbidden_address'],
    ['https://[::ffff:169.254.169.254]', 'forbidden_address'],
    ['https://[fe80::1]', 'forbidden_address'],
    ['https://[ff02::1]', 'forbidden_address'],
    ['https://[fd00:ec2::254]', 'forbidden_address'],
    ['https://10.1.2.3', 'forbidden_address'],
    ['https://172.16.0.1', 'forbidden_address'],
    ['https://192.168.1.1', 'forbidden_address'],
    ['https://100.64.0.1', 'forbidden_address'],
    ['https://[fd12:3456::1]', 'forbidden_address'],
    ['https://[::ffff:10.0.0.1]', 'forbidden_address'],
    // WHATWG URL parsing turns these alternative IPv4 spellings into dotted form before the check.
    ['https://2130706433', 'forbidden_address'],
    ['https://0x7f.1', 'forbidden_address'],
  ])('%s -> %s', async (raw, expected) => {
    expect(await outcome(raw)).toBe(expected);
  });

  it.each([
    'https://10.1.2.3',
    'https://172.31.255.255',
    'https://192.168.1.1',
    'https://100.127.0.1',
    'https://[fd12:3456::1]',
  ])('allows the private address %s with the self-hosted opt-in', async (raw) => {
    expect(await outcome(raw, true)).toBe(new URL(raw).href);
  });

  it.each(['https://127.0.0.1', 'https://169.254.169.254', 'https://[::1]', 'https://[fd00:ec2::254]'])(
    'never allows %s, even with the opt-in',
    async (raw) => {
      expect(await outcome(raw, true)).toBe('forbidden_address');
    },
  );

  it('checks every resolved address of a host name', async () => {
    const hosts: string[] = [];
    const resolver = (answer: string[]) => async (h: string) => {
      hosts.push(h);
      return answer;
    };
    expect(await outcome('https://git.example.com/api/', false, resolver(['203.0.113.10']))).toBe('https://git.example.com/api');
    expect(await outcome('https://git.example.com', false, resolver(['203.0.113.10', '127.0.0.1']))).toBe('forbidden_address');
    expect(await outcome('https://git.example.com', false, resolver(['2001:db8::5', '::ffff:192.168.0.4']))).toBe('forbidden_address');
    expect(await outcome('https://git.example.com', true, resolver(['2001:db8::5', '::ffff:192.168.0.4']))).toBe('https://git.example.com/');
    expect(await outcome('https://git.example.com', false, resolver([]))).toBe('forbidden_address');
    expect(await outcome('https://git.example.com', false, resolver(['not-an-ip']))).toBe('forbidden_address');
    expect(hosts).toEqual(Array(6).fill('git.example.com'));
  });

  it('propagates DNS errors', async () => {
    const failing = async (): Promise<string[]> => {
      throw new Error('ENOTFOUND');
    };
    await expect(validateBaseUrl('https://git.example.com', { allowPrivateNetwork: false, resolve: failing })).rejects.toThrow('ENOTFOUND');
  });
});

describe('validateBaseUrl with embedded and special-purpose forms', () => {
  /** A resolver that answers every host with `addresses`. No real DNS. */
  const resolvingTo =
    (...addresses: string[]) =>
    async (): Promise<string[]> =>
      addresses;

  // Each address is forbidden in itself or carries a forbidden IPv4 address: the opt-in never admits it.
  it.each([
    '192.0.0.170', // IETF protocol assignments (NAT64 discovery)
    '192.88.99.1', // 6to4 relay anycast
    '100::1', // discard-only
    '2001::1', // Teredo
    '2001:10::1', // ORCHID
    '2001:20::1', // ORCHIDv2
    '64:ff9b::7f00:1', // well-known NAT64 carrying 127.0.0.1
    '64:ff9b::a9fe:a9fe', // well-known NAT64 carrying 169.254.169.254
    '64:ff9b:1:7f00:0:100::', // local-use NAT64, /48 layout carrying 127.0.0.1
    '64:ff9b:1:17f:1:203:101:101', // local-use NAT64, /56 layout carrying 127.1.2.3
    '64:ff9b:1:101:7f:0:101:101', // local-use NAT64, /64 layout carrying 127.0.0.1
    '64:ff9b:1::7f00:1', // local-use NAT64, /96 layout carrying 127.0.0.1
    '64:ff9b:1:101:1:101:a9fe:a9fe', // local-use NAT64, /96 layout carrying 169.254.169.254
    '2002:7f00:1::', // 6to4 carrying 127.0.0.1
    '2002:a9fe:a9fe::1', // 6to4 carrying 169.254.169.254
    '::ffff:0:127.0.0.1', // SIIT carrying 127.0.0.1
    '::ffff:0:a9fe:a9fe', // SIIT carrying 169.254.169.254
    '::ffff:192.0.0.170', // mapped, carrying an IETF protocol assignment
    '2001:db8::5efe:7f00:1', // ISATAP carrying 127.0.0.1
    '2001:db8::200:5efe:a9fe:a9fe', // ISATAP (u bit) carrying 169.254.169.254
  ])('refuses a host resolving to %s, even with the opt-in', async (address) => {
    expect(await outcome('https://forge.example.com', false, resolvingTo(address))).toBe('forbidden_address');
    expect(await outcome('https://forge.example.com', true, resolvingTo(address))).toBe('forbidden_address');
    expect(await outcome('https://forge.example.com', true, resolvingTo('203.0.113.20', address))).toBe('forbidden_address');
  });

  it.each([
    '198.18.0.1',
    '198.19.255.254',
    '2001:2::1',
    'fec0::1',
    '64:ff9b::a14:1e28', // well-known NAT64 carrying 10.20.30.40
    '64:ff9b:1:101:c6:3364:701:101', // local-use NAT64 carrying 198.51.100.7 (/64 layout)
    '2002:c0a8:101::1', // 6to4 carrying 192.168.1.1
    '::ffff:0:10.0.0.1', // SIIT carrying 10.0.0.1
    '2001:db8::5efe:c0a8:101', // ISATAP carrying 192.168.1.1
  ])('treats a host resolving to %s as private: allowed only with the opt-in', async (address) => {
    expect(await outcome('https://forge.example.com', false, resolvingTo(address))).toBe('forbidden_address');
    expect(await outcome('https://forge.example.com', true, resolvingTo(address))).toBe('https://forge.example.com/');
  });

  it.each([
    'https://[64:ff9b:1:7f00:0:100::]',
    'https://[64:ff9b::7f00:1]',
    'https://[2002:7f00:1::]/gitlab',
    'https://[2002:a9fe:a9fe::]',
    'https://[100::1]',
    'https://[::ffff:0:7f00:1]',
    'https://192.0.0.170',
    'https://[2001::1]',
  ])('refuses the literal host %s with and without the opt-in, without a DNS lookup', async (raw) => {
    expect(await outcome(raw, false)).toBe('forbidden_address');
    expect(await outcome(raw, true)).toBe('forbidden_address');
  });

  it.each(['https://198.18.0.1', 'https://[fec0::1]', 'https://[2001:2::1]'])('allows the private literal host %s only with the opt-in', async (raw) => {
    expect(await outcome(raw, false)).toBe('forbidden_address');
    expect(await outcome(raw, true)).toBe(new URL(raw).href);
  });

  it.each(['https://192.0.2.1', 'https://198.51.100.7', 'https://203.0.113.20', 'https://[64:ff9b::cb00:7114]', 'https://[2002:cb00:7114::]'])(
    'keeps documentation and public carried addresses public: %s',
    async (raw) => {
      expect(await outcome(raw, false)).toBe(new URL(raw).href);
    },
  );
});

type Row = [string, AddressClass];

describe('classifyAddress', () => {
  it.each<Row>([
    ['203.0.113.10', 'public'],
    ['8.8.8.8', 'public'],
    ['172.15.255.255', 'public'],
    ['172.32.0.0', 'public'],
    ['100.63.255.255', 'public'],
    ['100.128.0.0', 'public'],
    ['169.253.255.255', 'public'],
    ['223.255.255.255', 'public'],
    ['10.0.0.0', 'private'],
    ['172.16.0.0', 'private'],
    ['192.168.255.255', 'private'],
    ['100.64.0.0', 'private'],
    ['0.1.2.3', 'forbidden'],
    ['127.0.0.1', 'forbidden'],
    ['169.254.0.1', 'forbidden'],
    ['239.255.255.255', 'forbidden'],
    ['240.0.0.1', 'forbidden'],
    ['2001:db8::1', 'public'],
    ['2606:4700::1111', 'public'],
    ['::1', 'forbidden'],
    ['::', 'forbidden'],
    ['0:0:0:0:0:0:0:1', 'forbidden'],
    ['fe80::1%en0', 'forbidden'],
    ['febf::1', 'forbidden'],
    ['ff00::', 'forbidden'],
    ['fd00:ec2::254', 'forbidden'],
    ['fd00:ec2::255', 'private'],
    ['fc00::1', 'private'],
    ['fdff:ffff::1', 'private'],
    ['::ffff:203.0.113.10', 'public'],
    ['::ffff:7f00:1', 'forbidden'],
    ['::ffff:10.0.0.1', 'private'],
    ['::127.0.0.1', 'forbidden'],
    ['::203.0.113.10', 'public'],
    ['::0.0.0.2', 'forbidden'],
    ['64:ff9b::203.0.113.10', 'public'],
    ['1:2:3:4:5:6:203.0.113.10', 'public'],
    ['not-an-ip', 'forbidden'],
    ['', 'forbidden'],
    ['1.2.3', 'forbidden'],
  ])('%s is %s', (address, expected) => {
    expect(classifyAddress(address)).toBe(expected);
  });

  // The ranges of the former server-side special-purpose screen, now part of the SDK screen.
  it.each<Row>([
    ['192.0.0.170', 'forbidden'],
    ['192.0.0.8', 'forbidden'],
    ['198.18.0.1', 'private'],
    ['198.19.255.254', 'private'],
    ['100::1', 'forbidden'],
    ['64:ff9b::7f00:1', 'forbidden'],
    ['64:ff9b::127.0.0.1', 'forbidden'],
    ['64:ff9b::a9fe:a9fe', 'forbidden'],
    ['64:ff9b::a14:1e28', 'private'],
    ['64:ff9b::c000:aa', 'forbidden'],
    ['2002:7f00:1::', 'forbidden'],
    ['2002:c0a8:101::1', 'private'],
    ['2002:a9fe:a9fe::', 'forbidden'],
    ['::ffff:192.0.0.170', 'forbidden'],
    ['203.0.113.20', 'public'],
    ['198.51.100.7', 'public'],
    ['198.20.0.1', 'public'],
    ['192.0.2.1', 'public'],
    ['64:ff9b::cb00:7114', 'public'],
    ['2002:cb00:7114::', 'public'],
    ['101::1', 'public'],
  ])('special-purpose: %s is %s', (address, expected) => {
    expect(classifyAddress(address)).toBe(expected);
  });

  // Boundary addresses just inside and just outside each range.
  it.each<Row>([
    // 192.0.0.0/24 IETF protocol assignments: forbidden
    ['191.255.255.255', 'public'],
    ['192.0.0.0', 'forbidden'],
    ['192.0.0.255', 'forbidden'],
    ['192.0.1.0', 'public'],
    // TEST-NET-1 next to it stays public
    ['192.0.2.0', 'public'],
    ['192.0.2.255', 'public'],
    // 192.88.99.0/24 6to4 relay anycast: forbidden
    ['192.88.98.255', 'public'],
    ['192.88.99.0', 'forbidden'],
    ['192.88.99.255', 'forbidden'],
    ['192.88.100.0', 'public'],
    // 198.18.0.0/15 benchmarking: private
    ['198.17.255.255', 'public'],
    ['198.18.0.0', 'private'],
    ['198.19.255.255', 'private'],
    ['198.20.0.0', 'public'],
    // TEST-NET-2 and TEST-NET-3 stay public
    ['198.51.100.0', 'public'],
    ['198.51.100.255', 'public'],
    ['203.0.113.0', 'public'],
    ['203.0.113.255', 'public'],
  ])('IPv4 boundary: %s is %s', (address, expected) => {
    expect(classifyAddress(address)).toBe(expected);
  });

  it.each<Row>([
    // 100::/64 discard-only: forbidden
    ['ff:ffff:ffff:ffff:ffff:ffff:ffff:ffff', 'public'],
    ['100::', 'forbidden'],
    ['100::ffff:ffff:ffff:ffff', 'forbidden'],
    ['100:0:0:1::', 'public'],
    // 2001::/32 Teredo: forbidden
    ['2000:ffff:ffff:ffff:ffff:ffff:ffff:ffff', 'public'],
    ['2001::', 'forbidden'],
    ['2001:0:4136:e378:8000:63bf:3fff:fdd2', 'forbidden'],
    ['2001:0:ffff:ffff:ffff:ffff:ffff:ffff', 'forbidden'],
    ['2001:1::', 'public'],
    // 2001:2::/48 benchmarking: private
    ['2001:1:ffff:ffff:ffff:ffff:ffff:ffff', 'public'],
    ['2001:2::', 'private'],
    ['2001:2:0:ffff:ffff:ffff:ffff:ffff', 'private'],
    ['2001:2:1::', 'public'],
    // 2001:10::/28 ORCHID and 2001:20::/28 ORCHIDv2 (adjacent): forbidden
    ['2001:f:ffff:ffff:ffff:ffff:ffff:ffff', 'public'],
    ['2001:10::', 'forbidden'],
    ['2001:1f:ffff:ffff:ffff:ffff:ffff:ffff', 'forbidden'],
    ['2001:20::', 'forbidden'],
    ['2001:2f:ffff:ffff:ffff:ffff:ffff:ffff', 'forbidden'],
    ['2001:30::', 'public'],
    // 2001:db8::/32 documentation stays public
    ['2001:db8::', 'public'],
    ['2001:db8:ffff:ffff:ffff:ffff:ffff:ffff', 'public'],
    // fec0::/10 site-local: private (neighbours are link-local and multicast)
    ['febf:ffff:ffff:ffff:ffff:ffff:ffff:ffff', 'forbidden'],
    ['fec0::', 'private'],
    ['fec0::1', 'private'],
    ['feff:ffff:ffff:ffff:ffff:ffff:ffff:ffff', 'private'],
    ['ff00::', 'forbidden'],
    // fc00::/7 unique local: private
    ['fbff:ffff:ffff:ffff:ffff:ffff:ffff:ffff', 'public'],
    ['fe00::', 'public'],
  ])('IPv6 boundary: %s is %s', (address, expected) => {
    expect(classifyAddress(address)).toBe(expected);
  });

  it.each<Row>([
    // 64:ff9b::/96 well-known NAT64: the class of the IPv4 address in bits 96-127
    ['64:ff9b::', 'forbidden'], // carries 0.0.0.0
    ['64:ff9b::c633:6407', 'public'], // 198.51.100.7
    ['64:ff9b::c0a8:709', 'private'], // 192.168.7.9
    ['64:ff9b::e001:203', 'forbidden'], // 224.1.2.3
    ['64:ff9b::ffff:ffff', 'forbidden'], // 255.255.255.255
    // just outside the /96 (bits 64-95 not zero): not NAT64, the carried bits mean nothing
    ['64:ff9b::1:7f00:1', 'public'],
    ['64:ff9b:0:0:1::7f00:1', 'public'],
    ['64:ff9a:ffff:ffff:ffff:ffff:7f00:1', 'public'],
    // 2002::/16 6to4: the class of the IPv4 address in bits 16-47
    ['2001:ffff:7f00:1::', 'public'],
    ['2002:c633:6407::1', 'public'],
    ['2002:a01:203::', 'private'],
    ['2002:c058:6301::', 'forbidden'], // carries the 6to4 relay anycast 192.88.99.1
    ['2002:e001:203:ffff:ffff:ffff:ffff:ffff', 'forbidden'],
    ['2003:7f00:1::', 'public'],
    // ::ffff:0:0/96 IPv4-translated (SIIT): the carried IPv4 address
    ['::ffff:0:203.0.113.10', 'public'],
    ['::ffff:0:c633:6407', 'public'],
    ['::ffff:0:10.0.0.1', 'private'],
    ['::ffff:0:127.0.0.1', 'forbidden'],
    ['::ffff:0:a9fe:a9fe', 'forbidden'],
    ['::ffff:0:0:0', 'forbidden'],
    ['::fffe:0:7f00:1', 'public'],
    ['::1:ffff:0:7f00:1', 'public'],
    ['::ffff:1:7f00:1', 'public'],
    // ISATAP: worse(prefix class, class of the IPv4 address in bits 96-127)
    ['2001:db8::5efe:c633:6407', 'public'],
    ['2001:db8::200:5efe:c633:6407', 'public'],
    ['2001:db8::5efe:c0a8:701', 'private'],
    ['2001:db8::5efe:7f00:1', 'forbidden'],
    ['2001:db8::200:5efe:a9fe:a9fe', 'forbidden'],
    ['2001:db8::100:5efe:7f00:1', 'forbidden'],
    ['fd12:3456::5efe:c633:6407', 'private'], // ULA prefix keeps its class
    ['fe80::5efe:c633:6407', 'forbidden'], // link-local prefix keeps its class
    ['2002:c633:6407::5efe:7f00:1', 'forbidden'], // 6to4 prefix with an ISATAP interface id: both apply
    ['2001:db8::400:5efe:7f00:1', 'public'], // not an ISATAP interface id
    ['2001:db8::5eff:7f00:1', 'public'],
  ])('embedded IPv4: %s is %s', (address, expected) => {
    expect(classifyAddress(address)).toBe(expected);
  });

  describe('local-use NAT64 64:ff9b:1::/48 (RFC 8215), decoded under every RFC 6052 layout', () => {
    // RFC 6052 section 2.4 example (192.0.2.33), with the local-use prefix in place of 2001:db8:122::. Zero padding of
    // one layout decodes to 0.x.x.x under another, so most well-formed vectors come out forbidden: the screen keeps
    // the worst decoding on purpose.
    it.each<Row>([
      ['64:ff9b:1:c000:2:2100::', 'forbidden'], // /48 192.0.2.33; /56 decodes 0.2.33.0
      ['64:ff9b:1:3c0:0:221::', 'forbidden'], // /56 192.0.2.33; /64 decodes 0.2.33.0
      ['64:ff9b:1:344:c0:2:2100::', 'private'], // /64 192.0.2.33; others 3.68.192.0, 68.192.0.2, 33.0.0.0
      ['64:ff9b:1:344::192.0.2.33', 'forbidden'], // /96 192.0.2.33; /64 decodes 0.0.0.192
      ['64:ff9b:1:344::c000:221', 'forbidden'],
    ])('RFC 6052 vector %s is %s', (address, expected) => {
      expect(classifyAddress(address)).toBe(expected);
    });

    // Filler octets 0x01 keep every other layout's decoding public, so each row isolates one layout.
    const isolated: Array<[layout: string, carried: string, address: string, expected: AddressClass]> = [
      ['/48', '198.51.100.7', '64:ff9b:1:c633:64:701:101:101', 'private'],
      ['/56', '198.51.100.7', '64:ff9b:1:1c6:33:6407:101:101', 'private'],
      ['/64', '198.51.100.7', '64:ff9b:1:101:c6:3364:701:101', 'private'],
      ['/96', '198.51.100.7', '64:ff9b:1:101:1:101:c633:6407', 'private'],
      ['/48', '192.168.7.9', '64:ff9b:1:c0a8:7:901:101:101', 'private'],
      ['/96', '192.168.7.9', '64:ff9b:1:101:1:101:c0a8:709', 'private'],
      ['/48', '127.1.2.3', '64:ff9b:1:7f01:2:301:101:101', 'forbidden'],
      ['/56', '127.1.2.3', '64:ff9b:1:17f:1:203:101:101', 'forbidden'],
      ['/64', '127.1.2.3', '64:ff9b:1:101:7f:102:301:101', 'forbidden'],
      ['/96', '127.1.2.3', '64:ff9b:1:101:1:101:7f01:203', 'forbidden'],
      ['/64', '127.0.0.1', '64:ff9b:1:101:7f:0:101:101', 'forbidden'],
      ['/96', '127.0.0.1', '64:ff9b:1:101:1:101:7f00:1', 'forbidden'],
      // First octet >= 128: the decoding must stay unsigned to match a range.
      ['/48', '224.1.2.3', '64:ff9b:1:e001:2:301:101:101', 'forbidden'],
      ['/56', '224.1.2.3', '64:ff9b:1:1e0:1:203:101:101', 'forbidden'],
      ['/64', '224.1.2.3', '64:ff9b:1:101:e0:102:301:101', 'forbidden'],
      ['/96', '224.1.2.3', '64:ff9b:1:101:1:101:e001:203', 'forbidden'],
      ['/96', '169.254.169.254', '64:ff9b:1:101:1:101:a9fe:a9fe', 'forbidden'],
      ['/64', '192.0.0.170', '64:ff9b:1:101:c0:0:aa01:101', 'forbidden'],
      ['/96', '192.0.0.170', '64:ff9b:1:101:1:101:c000:aa', 'forbidden'],
    ];
    it.each(isolated)('%s layout carrying %s (%s) is %s', (_layout, _carried, address, expected) => {
      expect(classifyAddress(address)).toBe(expected);
    });

    it('never classifies a carried public IPv4 address better than private, under any layout', () => {
      for (const [, carried, address] of isolated.filter(([, c]) => c === '198.51.100.7')) {
        expect(classifyAddress(carried)).toBe('public');
        expect(classifyAddress(address)).toBe('private');
      }
      for (const address of ['64:ff9b:1:344:c0:2:2100::', '64:ff9b:1:c000:2:2100::', '64:ff9b:1:3c0:0:221::', '64:ff9b:1:344::c000:221']) {
        expect(classifyAddress(address)).not.toBe('public');
      }
    });

    it.each<Row>([
      ['64:ff9b:1:7f00:0:100::', 'forbidden'], // /48 layout carrying 127.0.0.1
      ['64:ff9b:1:7f:0:1::', 'forbidden'], // /56 layout carrying 127.0.0.1
      ['64:ff9b:1:0:7f:0:100::', 'forbidden'], // /64 layout carrying 127.0.0.1
      ['64:ff9b:1::7f00:1', 'forbidden'], // /96 layout carrying 127.0.0.1
      ['64:ff9b:1::', 'forbidden'],
      ['64:ff9b:1:ffff:ffff:ffff:ffff:ffff', 'forbidden'],
      // just outside the /48
      ['64:ff9b:0:ffff:ffff:ffff:c633:6407', 'public'],
      ['64:ff9b:2::c633:6407', 'public'],
      ['64:ff9b:2:101:1:101:7f00:1', 'public'],
    ])('loopback and boundaries: %s is %s', (address, expected) => {
      expect(classifyAddress(address)).toBe(expected);
    });
  });
});
