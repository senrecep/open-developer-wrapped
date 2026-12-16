// ODW_PRIVACY_FILE end to end: GET /privacy through the whole app (security headers included), and the startup
// validation of the variable.
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ConfigError, loadConfig } from '../config.js';
import { createP2Harness, type P2Harness } from '../test-support/p2-harness.js';
import { PRIVACY_CONTENT_SECURITY_POLICY } from './security.js';

const BODY = '<!doctype html><html><body><h1>Policy for example.org</h1></body></html>';

let h: P2Harness | undefined;
let dir: string | undefined;
afterEach(() => {
  h?.close();
  h = undefined;
  if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  dir = undefined;
});

describe('GET /privacy', () => {
  it('set: 200 with the file, html content type, its own CSP, short public cache and the standard headers', async () => {
    h = createP2Harness({ privacyHtml: Buffer.from(BODY) });
    const res = await h.get('/privacy');
    expect(res.status).toBe(200);
    expect(await res.text()).toBe(BODY);
    expect(res.headers.get('content-type')).toBe('text/html; charset=utf-8');
    expect(res.headers.get('content-security-policy')).toBe(PRIVACY_CONTENT_SECURITY_POLICY);
    expect(res.headers.get('cache-control')).toBe('public, max-age=300');
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');
    expect(res.headers.get('x-frame-options')).toBe('DENY');
  });

  it('/privacy/erasure keeps going to the SPA with the SPA policy', async () => {
    h = createP2Harness({ privacyHtml: Buffer.from(BODY) });
    const res = await h.get('/privacy/erasure');
    expect(res.status).toBe(200);
    expect(await res.text()).toContain('id="root"');
    expect(res.headers.get('content-security-policy')).not.toBe(PRIVACY_CONTENT_SECURITY_POLICY);
  });

  it('unset: /privacy is the SPA fallback as before', async () => {
    h = createP2Harness();
    const res = await h.get('/privacy');
    expect(await res.text()).toContain('id="root"');
    expect(res.headers.get('cache-control')).toBe('no-cache');
    expect(res.headers.get('content-security-policy')).not.toBe(PRIVACY_CONTENT_SECURITY_POLICY);
  });
});

describe('loadConfig: ODW_PRIVACY_FILE', () => {
  const load = (value: string) => loadConfig({ ODW_PRIVACY_FILE: value }, '/');
  const file = (size: number): string => {
    dir = mkdtempSync(join(tmpdir(), 'odw-privacy-'));
    const path = join(dir, 'privacy.html');
    writeFileSync(path, size === BODY.length ? BODY : 'a'.repeat(size));
    return path;
  };

  it('unset or blank: no privacyHtml', () => {
    expect('privacyHtml' in loadConfig({}, '/').config).toBe(false);
    expect('privacyHtml' in load('  ').config).toBe(false);
  });

  it('reads the file once, as bytes, without ODW_PUBLIC_LOOKUP; 256 KiB exactly is allowed', () => {
    expect(load(file(BODY.length)).config.privacyHtml?.toString('utf8')).toBe(BODY);
    expect(load(file(256 * 1024)).config.privacyHtml?.length).toBe(256 * 1024);
  });

  it('refuses a relative path, a missing file and a file over 256 KiB, naming the variable and not the contents', () => {
    expect(() => load('privacy.html')).toThrow(/ODW_PRIVACY_FILE must be an absolute path/);
    expect(() => load('/nonexistent/odw/privacy.html')).toThrow(ConfigError);
    expect(() => load('/nonexistent/odw/privacy.html')).toThrow(/ODW_PRIVACY_FILE/);
    const big = file(256 * 1024 + 1);
    expect(() => load(big)).toThrow(/ODW_PRIVACY_FILE must be at most 256 KiB/);
    expect(() => load(dir as string)).toThrow(/ODW_PRIVACY_FILE/);
  });
});
