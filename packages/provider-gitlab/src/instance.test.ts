// Instance probe helpers: version parsing, the 16.0 floor and edition detection.
import { describe, expect, it } from 'vitest';
import { instanceInfo, isTooOld, parseGitlabVersion } from './instance.js';
import { isProviderFailure } from './sdk-seam.js';

describe('version parsing', () => {
  it('reads major.minor.patch with any suffix', () => {
    expect(parseGitlabVersion('17.6.1-ee')).toEqual({ major: 17, minor: 6, patch: 1 });
    expect(parseGitlabVersion(' 16.0.0 ')).toEqual({ major: 16, minor: 0, patch: 0 });
    expect(parseGitlabVersion('18.2.0-pre')).toEqual({ major: 18, minor: 2, patch: 0 });
  });

  it('rejects an unreadable version as InvalidResponse', () => {
    try {
      parseGitlabVersion('unknown');
      expect.unreachable();
    } catch (e) {
      expect(isProviderFailure(e) && e.error).toEqual({ kind: 'InvalidResponse', detail: 'schema:version' });
    }
  });

  it('requires GitLab 16.0', () => {
    expect(isTooOld({ major: 15, minor: 11 })).toBe(true);
    expect(isTooOld({ major: 16, minor: 0 })).toBe(false);
    expect(isTooOld({ major: 17, minor: 0 })).toBe(false);
  });

  it('detects the edition from the metadata flag or the -ee suffix', () => {
    expect(instanceInfo('17.6.1', true, 'https://gitlab.com')).toMatchObject({ edition: 'ee', kind: 'cloud', tooOld: false });
    expect(instanceInfo('17.6.1-ee', undefined, 'https://gitlab.example.com')).toMatchObject({ edition: 'ee', kind: 'self_managed' });
    expect(instanceInfo('17.6.1', false, 'https://gitlab.example.com')).toMatchObject({ edition: 'ce' });
    expect(instanceInfo('15.11.13', null, 'https://gitlab.example.com')).toMatchObject({ edition: 'ce', tooOld: true, versionRaw: '15.11.13' });
  });
});
