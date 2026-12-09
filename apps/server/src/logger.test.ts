import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { createLogger, maskPublicSlug, REDACTED, scrub, scrubString, serializeRequest } from './logger.js';

const TOKEN = 'tok_' + randomBytes(24).toString('base64url');
const KEY_B64 = randomBytes(32).toString('base64');
const HEX = randomBytes(32).toString('hex');
const PASSWORD = 'correct horse battery staple';
const EMAIL = 'you@example.com';
const COOKIE = 'odw.session_token=abc.def123';

function capture(level: 'trace' | 'info' = 'trace') {
  const lines: string[] = [];
  const logger = createLogger({ level, destination: { write: (s: string) => void lines.push(s) } });
  return { logger, raw: () => lines.join(''), parsed: () => lines.map((l) => JSON.parse(l) as Record<string, unknown>) };
}

function expectClean(raw: string): void {
  for (const secret of [TOKEN, KEY_B64, HEX, PASSWORD, EMAIL, 'abc.def123']) expect(raw).not.toContain(secret);
}

describe('scrubString', () => {
  it('removes auth schemes, secret pairs, emails, keys and long tokens', () => {
    const s = scrubString(`Authorization: Bearer ${TOKEN}; Basic dXNlcjpwYXNz; cookie ${COOKIE}; mail ${EMAIL}; key ${KEY_B64}; hex ${HEX}; ?code=xyz123&state=ok`);
    expectClean(s);
    expect(s).not.toContain('dXNlcjpwYXNz');
    expect(s).not.toContain('xyz123');
    expect(s).toContain('Bearer [Redacted]');
    expect(s).toContain('[email]');
    expect(s).toContain('state=ok');
  });

  it('keeps ordinary text, short ids and paths', () => {
    const s = 'master key loaded keyId kid-01AbCdEf from /data/odw.key at 12:00';
    expect(scrubString(s)).toBe(s);
    const prose = 'the one-time setup token was written to the setup-token file in the data directory';
    expect(scrubString(prose)).toBe(prose);
    expect(scrubString('Authorization: Token 9f8e7d6c5b4a')).toBe('Authorization: Token [Redacted]');
  });
});

describe('scrub', () => {
  it('redacts sensitive keys at any depth and handles cycles, buffers, maps and headers', () => {
    const cyclic: Record<string, unknown> = { name: 'ok' };
    cyclic['self'] = cyclic;
    const out = scrub({
      a: { b: { c: { accessToken: TOKEN, password: PASSWORD, keyId: 'kid-1' } } },
      list: [{ client_secret: 'x' }, `see ${EMAIL}`],
      buf: Buffer.from('secret-bytes'),
      map: new Map([['refresh_token', TOKEN]]),
      headers: new Headers({ authorization: `Bearer ${TOKEN}`, 'x-odw-client-ip': '10.0.0.1', accept: 'text/html' }),
      cyclic,
      fn: () => 1,
    }) as Record<string, any>;
    expect(out.a.b.c).toEqual({ accessToken: REDACTED, password: REDACTED, keyId: 'kid-1' });
    expect(out.list).toEqual([{ client_secret: REDACTED }, 'see [email]']);
    expect(out.buf).toBe('[binary]');
    expect(out.map).toEqual({ refresh_token: REDACTED });
    expect(out.headers).toEqual({ authorization: REDACTED, 'x-odw-client-ip': REDACTED, accept: 'text/html' });
    expect(out.cyclic.self).toBe('[circular]');
    expect(out.fn).toBe('[function]');
  });

  it('stops at the depth limit', () => {
    let deep: Record<string, unknown> = { leaf: TOKEN };
    for (let i = 0; i < 12; i++) deep = { next: deep };
    expect(JSON.stringify(scrub(deep))).not.toContain(TOKEN);
  });

  it('keeps a UUID record id only as the whole value of a record-id field', () => {
    const uuid = '0f8fad5b-d9cb-469f-a165-70867728950e';
    const out = scrub({
      connectionId: uuid,
      runId: uuid,
      jobId: uuid,
      aliasId: uuid,
      developerId: uuid,
      id: uuid,
      sessionId: uuid,
      flowId: uuid,
      userId: uuid,
      note: `connection ${uuid}`,
      connectionIdx: uuid,
    }) as Record<string, unknown>;
    expect(out).toEqual({
      connectionId: uuid,
      runId: uuid,
      jobId: uuid,
      aliasId: uuid,
      developerId: uuid,
      id: REDACTED,
      sessionId: REDACTED,
      flowId: REDACTED,
      userId: REDACTED,
      note: `connection ${REDACTED}`,
      connectionIdx: REDACTED,
    });
    // A long token under an id-named field is still redacted.
    expect(scrub({ connectionId: TOKEN })).toEqual({ connectionId: REDACTED });
  });
});

describe('serializeRequest', () => {
  it('keeps method, path, status and duration and drops the query string and headers', () => {
    expect(
      serializeRequest({ method: 'GET', url: `http://x.test/api/auth/callback?code=${TOKEN}`, status: 302, ms: 4, headers: { cookie: COOKIE } }),
    ).toEqual({ method: 'GET', path: '/api/auth/callback', status: 302, ms: 4 });
  });

  it('masks public page slugs in both the route and the path branch', () => {
    const slug = 'Zy3_synthetic-slug-0001';
    for (const [raw, masked] of [
      [`/p/${slug}`, '/p/:slug'],
      [`/embed/${slug}/card.png`, '/embed/:slug/card.png'],
      [`/api/public/${slug}`, '/api/public/:slug'],
      ['/embed/:slug/card.svg', '/embed/:slug/card.svg'],
      ['/api/publications/:reportId', '/api/publications/:reportId'],
      ['/people/x', '/people/x'],
    ] as const) {
      expect(serializeRequest({ method: 'GET', route: raw })).toEqual({ method: 'GET', route: masked });
      expect(serializeRequest({ method: 'GET', path: `${raw}?size=square` })).toEqual({ method: 'GET', path: masked });
      expect(serializeRequest({ method: 'GET', url: `http://x.test${raw}` })).toEqual({ method: 'GET', path: masked });
    }
    expect(maskPublicSlug(`/p/${slug}`)).not.toContain(slug);
    for (const path of [`/u/${slug}`, `/api/u/${slug}`]) expect(maskPublicSlug(path)).not.toContain(slug);
    expect(maskPublicSlug(`/api/u/${slug}`)).toBe('/api/u/:slug');
  });
});

describe('createLogger raw output', () => {
  it('never writes secrets from merge objects, messages, interpolation args or nested fields', () => {
    const { logger, raw } = capture();
    logger.info({ event: 'x', user: { profile: { contact: { email: EMAIL, auth: { token: TOKEN } } } } }, 'login');
    logger.info({ headers: { cookie: COOKIE, authorization: `Bearer ${TOKEN}` } }, 'request');
    logger.warn(`user ${EMAIL} sent Bearer ${TOKEN} and password=${PASSWORD}`);
    logger.info('loaded %s and %s', KEY_B64, HEX);
    logger.debug({ body: { name: 'n', password: PASSWORD, setupToken: TOKEN } }, 'body');
    logger.info({ note: `exported ${KEY_B64}` });
    expectClean(raw());
  });

  it('scrubs Errors passed first or under err, keeping type and code', () => {
    const { logger, raw, parsed } = capture();
    const err = Object.assign(new Error(`upstream rejected Bearer ${TOKEN} for ${EMAIL}`), { code: 'E_UPSTREAM', token: TOKEN, config: { headers: { authorization: TOKEN } } });
    logger.error(err);
    logger.error({ err }, 'failed');
    logger.error(err, `while handling ${EMAIL}`);
    expectClean(raw());
    const [first] = parsed();
    expect((first?.['err'] as Record<string, unknown>)['type']).toBe('Error');
    expect((first?.['err'] as Record<string, unknown>)['code']).toBe('E_UPSTREAM');
  });

  it('scrubs child bindings', () => {
    const { logger, raw, parsed } = capture();
    logger.child({ component: 'auth', apiKey: TOKEN, owner: EMAIL }).info('hello');
    logger.child({ component: 'sync' }).child({ note: `Bearer ${TOKEN}` }).info('grandchild');
    expectClean(raw());
    expect(parsed()[0]).toMatchObject({ component: 'auth', apiKey: REDACTED, msg: 'hello' });
  });

  it('writes structured JSON with a level label, an ISO time and no pid or hostname', () => {
    const { logger, parsed } = capture('info');
    logger.debug('hidden');
    logger.info({ event: 'server.listening', port: 3000 }, 'listening');
    const lines = parsed();
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ level: 'info', event: 'server.listening', port: 3000, msg: 'listening' });
    expect(typeof lines[0]?.['time']).toBe('string');
    expect(lines[0]).not.toHaveProperty('pid');
    expect(lines[0]).not.toHaveProperty('hostname');
  });
});
