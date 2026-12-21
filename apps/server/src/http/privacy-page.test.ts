// The built-in privacy policy: operator values escaped, sections that follow the configuration, and the
// ODW_OPERATOR_NAME validation.
import { describe, expect, it } from 'vitest';
import { loadLookupConfig } from '../config.js';
import { SYNTHETIC_LOOKUP_TOKEN } from '../test-support/fixtures/lookup.js';
import { renderPrivacyPage, type PrivacyPageInput } from './privacy-page.js';

const BASE: PrivacyPageInput = {
  publicOrigin: 'https://odw.example.org',
  signInProviders: [],
  gitlab: false,
  bitbucket: false,
  turnstile: false,
  analytics: false,
  auditRawIp: false,
  backupRetentionDays: null,
};

describe('renderPrivacyPage', () => {
  it('escapes the operator name and contact; an email becomes a mailto link', () => {
    const html = renderPrivacyPage({ ...BASE, operatorName: '<b>Octo</b> "Cat"', operatorContact: { kind: 'email', value: 'privacy@example.org' } });
    expect(html).toContain('run by &lt;b&gt;Octo&lt;/b&gt; &quot;Cat&quot;');
    expect(html).not.toContain('<b>Octo');
    expect(html).toContain('<a href="mailto:privacy@example.org">privacy@example.org</a>');
    expect(html).toContain('<a href="https://odw.example.org/privacy/erasure">');
  });

  it('a URL contact is linked as is (escaped); without a contact no address is named', () => {
    const url = renderPrivacyPage({ ...BASE, operatorContact: { kind: 'url', value: 'https://example.org/contact?a=1&b=2' } });
    expect(url).toContain('<a href="https://example.org/contact?a=1&amp;b=2">');
    const none = renderPrivacyPage(BASE);
    expect(none).toContain('run by the operator of this instance');
    expect(none).toContain('contact the operator of this instance.');
    expect(none).not.toContain('mailto:');
  });

  it('states the retention of the code: 24 hours for the current year, 30 days for a past year', () => {
    const html = renderPrivacyPage(BASE);
    expect(html).toContain('Current year: 24 hours. A past year: up to 30 days.');
    expect(html).toContain('12 months.');
  });

  it('minimal configuration: no sign-in, Turnstile, analytics, GitLab, Bitbucket, raw IP or backups', () => {
    const html = renderPrivacyPage(BASE);
    expect(html).toContain('This service sets no cookie for visitors.');
    expect(html).not.toMatch(/session cookie|Cloudflare|analytics service|gitlab|Bitbucket|Raw IP|backups|Sign-in providers/i);
    expect(html).not.toMatch(/<script/i);
  });

  it('each feature adds its own paragraph', () => {
    const html = renderPrivacyPage({
      ...BASE,
      signInProviders: ['GitHub'],
      gitlab: true,
      bitbucket: true,
      turnstile: true,
      analytics: true,
      auditRawIp: true,
      backupRetentionDays: 7,
    });
    expect(html).toContain('session cookie');
    expect(html).toContain('Sign-in providers (GitHub)');
    expect(html).toContain('Cloudflare Turnstile');
    expect(html).toContain('The analytics service chosen by the operator');
    expect(html).toContain('GitLab (gitlab.com)');
    expect(html).toContain('Bitbucket Cloud');
    expect(html).toContain('Raw IP address');
    expect(html).toContain('<td>Database backups</td><td>All of the above</td><td>Recovery after a failure</td><td>The last 7 backups (at most one per day).</td>');
    expect(html).toContain('Tokens unused for 90 days are deleted.');
  });
});

describe('loadLookupConfig: ODW_OPERATOR_NAME', () => {
  const load = (name: string) =>
    loadLookupConfig({ ODW_GITHUB_LOOKUP_TOKEN: SYNTHETIC_LOOKUP_TOKEN, ODW_TURNSTILE: 'off', ODW_OPERATOR_NAME: name }, { secure: false });

  it('unset or blank: absent; set: trimmed', () => {
    expect('operatorName' in load('  ')).toBe(false);
    expect(load(' Example Operator ').operatorName).toBe('Example Operator');
    expect(load('a'.repeat(120)).operatorName).toHaveLength(120);
  });

  it('refuses control characters and more than 120 characters, naming the variable', () => {
    expect(() => load('a'.repeat(121))).toThrow(/ODW_OPERATOR_NAME must be printable text of at most 120 characters/);
    expect(() => load('Example\nOperator')).toThrow(/ODW_OPERATOR_NAME/);
    expect(() => load('Example\u202eOperator')).toThrow(/ODW_OPERATOR_NAME/);
  });
});
