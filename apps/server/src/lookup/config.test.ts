// ODW_PUBLIC_LOOKUP's own variables: required token and challenge keys, ODW_TURNSTILE=off only on http, the daily
// limit range, and error messages that name the variable but never echo its value.
import { describe, expect, it } from 'vitest';
import { ConfigError } from '../config.js';
import { LOOKUP_DAILY_LIMIT_DEFAULT, LOOKUP_QUOTA_ALARM_DEFAULT, loadLookupConfig } from './config.js';

const TOKEN = 'synthetic-token-value-0123';
const SITE = '1x00000000000000000000AA';
const SECRET = 'synthetic-secret-value-4567';
const full = { ODW_GITHUB_LOOKUP_TOKEN: TOKEN, ODW_TURNSTILE_SITE_KEY: SITE, ODW_TURNSTILE_SECRET_KEY: SECRET };

function error(env: NodeJS.ProcessEnv, secure = true): ConfigError {
  try {
    loadLookupConfig(env, { secure });
  } catch (err) {
    expect(err).toBeInstanceOf(ConfigError);
    return err as ConfigError;
  }
  throw new Error('expected a ConfigError');
}

describe('loadLookupConfig', () => {
  it('reads the token, the Turnstile keys and the default daily limit', () => {
    expect(loadLookupConfig(full, { secure: true })).toEqual({ token: TOKEN, turnstile: { siteKey: SITE, secretKey: SECRET }, dailyLimit: LOOKUP_DAILY_LIMIT_DEFAULT });
    expect(loadLookupConfig({ ...full, ODW_LOOKUP_DAILY_LIMIT: '25' }, { secure: true }).dailyLimit).toBe(25);
  });

  it('requires the token and both Turnstile keys', () => {
    expect(error({ ...full, ODW_GITHUB_LOOKUP_TOKEN: ' ' }).message).toContain('ODW_GITHUB_LOOKUP_TOKEN');
    expect(error({ ODW_GITHUB_LOOKUP_TOKEN: TOKEN, ODW_TURNSTILE_SITE_KEY: SITE }).message).toContain('ODW_TURNSTILE_SECRET_KEY');
    expect(error({ ODW_GITHUB_LOOKUP_TOKEN: TOKEN, ODW_TURNSTILE_SECRET_KEY: SECRET }).message).toContain('ODW_TURNSTILE_SITE_KEY');
  });

  it('allows ODW_TURNSTILE=off only on an http instance and without keys', () => {
    expect(loadLookupConfig({ ODW_GITHUB_LOOKUP_TOKEN: TOKEN, ODW_TURNSTILE: 'off' }, { secure: false }).turnstile).toBeNull();
    expect(error({ ODW_GITHUB_LOOKUP_TOKEN: TOKEN, ODW_TURNSTILE: 'off' }, true).message).toContain('ODW_TURNSTILE=off');
    expect(error({ ...full, ODW_TURNSTILE: 'off' }, false).message).toContain('only valid with ODW_TURNSTILE=on');
    expect(error({ ...full, ODW_TURNSTILE: 'maybe' }).message).toContain('ODW_TURNSTILE must be');
  });

  it('refuses the Cloudflare testing secret keys on an https instance and accepts them on http', () => {
    for (const n of ['1', '2', '3']) {
      const testing = { ...full, ODW_TURNSTILE_SECRET_KEY: `${n}x${'0'.repeat(31)}AA` };
      const msg = error(testing, true).message;
      expect(msg).toContain('ODW_TURNSTILE_SECRET_KEY');
      expect(msg).toContain('testing key');
      expect(msg).not.toContain(testing.ODW_TURNSTILE_SECRET_KEY);
      expect(loadLookupConfig(testing, { secure: false }).turnstile?.secretKey).toBe(testing.ODW_TURNSTILE_SECRET_KEY);
    }
  });

  it('bounds the daily limit', () => {
    for (const bad of ['0', '-1', '1.5', 'many', '100001']) expect(error({ ...full, ODW_LOOKUP_DAILY_LIMIT: bad }).message).toContain('ODW_LOOKUP_DAILY_LIMIT');
  });

  it('adds the gitlab.com lane only with ODW_GITLAB_LOOKUP=on (default off, nothing added)', () => {
    expect(Object.keys(loadLookupConfig(full, { secure: true }))).toEqual(['token', 'turnstile', 'dailyLimit']);
    expect(Object.keys(loadLookupConfig({ ...full, ODW_GITLAB_LOOKUP: 'off' }, { secure: true }))).toEqual(['token', 'turnstile', 'dailyLimit']);
    expect(loadLookupConfig({ ...full, ODW_GITLAB_LOOKUP: 'on' }, { secure: true }).gitlab).toBe(true);
    expect(loadLookupConfig({ ...full, ODW_GITLAB_LOOKUP: ' ON ' }, { secure: true }).gitlab).toBe(true);
    expect(error({ ...full, ODW_GITLAB_LOOKUP: 'yes' }).message).toContain('ODW_GITLAB_LOOKUP must be');
  });

  it('adds Bitbucket sign-in and own-account reports only with ODW_BITBUCKET_LOOKUP=on and both consumer values', () => {
    const ID = 'synthetic-consumer-key-2468';
    const SEC = 'synthetic-consumer-secret-1357';
    expect(Object.keys(loadLookupConfig({ ...full, ODW_BITBUCKET_LOOKUP: 'off', ODW_BITBUCKET_LOGIN_CLIENT_ID: ID }, { secure: true }))).toEqual(['token', 'turnstile', 'dailyLimit']);
    expect(loadLookupConfig({ ...full, ODW_BITBUCKET_LOOKUP: 'on', ODW_BITBUCKET_LOGIN_CLIENT_ID: ID, ODW_BITBUCKET_LOGIN_CLIENT_SECRET: SEC }, { secure: true }).bitbucket).toEqual({ clientId: ID, clientSecret: SEC });
    for (const env of [{ ODW_BITBUCKET_LOGIN_CLIENT_ID: ID }, { ODW_BITBUCKET_LOGIN_CLIENT_SECRET: SEC }, {}]) {
      const msg = error({ ...full, ODW_BITBUCKET_LOOKUP: 'on', ...env }).message;
      expect(msg).toContain('ODW_BITBUCKET_LOGIN_CLIENT_ID and ODW_BITBUCKET_LOGIN_CLIENT_SECRET');
      expect(msg).not.toContain(ID);
      expect(msg).not.toContain(SEC);
    }
    const bad = error({ ...full, ODW_BITBUCKET_LOOKUP: 'on', ODW_BITBUCKET_LOGIN_CLIENT_ID: ID, ODW_BITBUCKET_LOGIN_CLIENT_SECRET: 'has space-1357' }).message;
    expect(bad).toContain('ODW_BITBUCKET_LOGIN_CLIENT_SECRET');
    expect(bad).not.toContain('1357');
    expect(error({ ...full, ODW_BITBUCKET_LOOKUP: 'yes' }).message).toContain('ODW_BITBUCKET_LOOKUP must be');
  });

  it('ODW_LOOKUP_QUOTA_ALARM: unset adds nothing (default 30 %, above the 20 % pause floor); a percentage, a count or off', () => {
    expect(LOOKUP_QUOTA_ALARM_DEFAULT).toEqual({ percent: 30 });
    expect(Object.keys(loadLookupConfig({ ...full, ODW_LOOKUP_QUOTA_ALARM: ' ' }, { secure: true }))).toEqual(['token', 'turnstile', 'dailyLimit']);
    const alarm = (v: string) => loadLookupConfig({ ...full, ODW_LOOKUP_QUOTA_ALARM: v }, { secure: true }).quotaAlarm;
    expect(alarm('25%')).toEqual({ percent: 25 });
    expect(alarm(' 1 % ')).toEqual({ percent: 1 });
    expect(alarm('99%')).toEqual({ percent: 99 });
    expect(alarm('500')).toEqual({ remaining: 500 });
    expect(alarm('1000000')).toEqual({ remaining: 1_000_000 });
    expect(alarm('OFF')).toBeNull();
    for (const bad of ['0%', '100%', '0', '1000001', '-5', '12.5%', '10 percent', 'on', '1e3']) {
      expect(error({ ...full, ODW_LOOKUP_QUOTA_ALARM: bad }).message, bad).toContain('ODW_LOOKUP_QUOTA_ALARM must be');
    }
  });

  it('never echoes a value in an error', () => {
    const odd = { ODW_GITHUB_LOOKUP_TOKEN: 'has space-synthetic-9876', ODW_TURNSTILE_SITE_KEY: 'site key-5432', ODW_TURNSTILE_SECRET_KEY: 'secret key-1098' };
    for (const env of [odd, { ...full, ODW_TURNSTILE_SITE_KEY: 'site key-5432' }, { ...full, ODW_TURNSTILE_SECRET_KEY: 'secret key-1098' }]) {
      const msg = error(env).message;
      expect(msg).not.toContain('synthetic-9876');
      expect(msg).not.toContain('5432');
      expect(msg).not.toContain('1098');
    }
  });
});
