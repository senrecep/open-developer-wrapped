import { describe, expect, it } from 'vitest';
import { classifyAddress, validateBaseUrl } from './base-url.js';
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

describe('classifyAddress', () => {
  it.each<[string, 'public' | 'private' | 'forbidden']>([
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
    ['fec0::1', 'public'],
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
    ['64:ff9b::203.0.113.10', 'public'],
    ['1:2:3:4:5:6:203.0.113.10', 'public'],
    ['not-an-ip', 'forbidden'],
    ['', 'forbidden'],
    ['1.2.3', 'forbidden'],
  ])('%s is %s', (address, expected) => {
    expect(classifyAddress(address)).toBe(expected);
  });
});
