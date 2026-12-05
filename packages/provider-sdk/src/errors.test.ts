import { describe, expect, it } from 'vitest';
import type { ProviderError } from './errors.js';
import { isProviderFailure, isRetryableProviderError, ProviderFailure } from './errors.js';
import { PROVIDER_CONTRACT_VERSION } from './contract.js';

describe('ProviderError taxonomy', () => {
  it.each<[ProviderError, boolean]>([
    [{ kind: 'AuthExpired', refreshable: true }, true],
    [{ kind: 'AuthExpired', refreshable: false }, false],
    [{ kind: 'Forbidden', cause: 'missing_scope' }, false],
    [{ kind: 'NotFound', resource: 'repository' }, false],
    [{ kind: 'RateLimited', scope: 'secondary', retryAfterMs: 60_000 }, true],
    [{ kind: 'Transient', status: 502, retryable: true }, true],
    [{ kind: 'PartialFailure', succeeded: 3, failed: [] }, false],
    [{ kind: 'InvalidResponse', detail: 'schema mismatch' }, false],
    [{ kind: 'Unsupported', capability: 'languages' }, false],
  ])('%j retryable=%s', (error, retryable) => {
    expect(isRetryableProviderError(error)).toBe(retryable);
  });

  it('ProviderFailure carries the error and keeps details out of the message', () => {
    const error: ProviderError = { kind: 'Forbidden', cause: 'sso_required', detail: 'org policy text' };
    const f = new ProviderFailure(error);
    expect(f).toBeInstanceOf(Error);
    expect(f.name).toBe('ProviderFailure');
    expect(f.error).toBe(error);
    expect(f.message).toBe('Forbidden (sso_required)');
    expect(f.message).not.toContain('org policy text');
    expect(isProviderFailure(f)).toBe(true);
    expect(isProviderFailure(new Error('x'))).toBe(false);
  });

  it('describes every kind', () => {
    expect(new ProviderFailure({ kind: 'Transient', retryable: true }).message).toBe('Transient');
    expect(new ProviderFailure({ kind: 'InvalidResponse', detail: 'secret-ish body' }).message).toBe('InvalidResponse');
    expect(
      new ProviderFailure({
        kind: 'PartialFailure',
        succeeded: 2,
        failed: [{ item: 'a', error: { kind: 'NotFound', resource: 'commit' } }],
      }).message,
    ).toBe('PartialFailure (2 ok, 1 failed)');
  });

  it('pins the contract version as semver', () => {
    expect(PROVIDER_CONTRACT_VERSION).toMatch(/^\d+\.\d+\.\d+$/);
  });
});
