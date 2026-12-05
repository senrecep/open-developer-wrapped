import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  available,
  availableOr,
  isAvailable,
  isComplete,
  isNotCollected,
  isUnavailable,
  mapAvailability,
  notCollected,
  sumAvailable,
  unavailable,
} from './availability.js';
import {
  DEFAULT_SENSITIVE_FIELD_SETTINGS,
  isSha,
  normalizeEmail,
  toSensitiveText,
  toSha,
} from './identifiers.js';
import type { Availability } from './types.js';

describe('Availability constructors', () => {
  it('builds the three states without undefined optional keys', () => {
    expect(available(0)).toEqual({ status: 'available', value: 0 });
    const u = unavailable('provider_does_not_support');
    expect(u).toEqual({ status: 'unavailable', reason: 'provider_does_not_support' });
    expect(Object.hasOwn(u, 'detail')).toBe(false);
    expect(unavailable('provider_error', 'HTTP 500')).toEqual({
      status: 'unavailable',
      reason: 'provider_error',
      detail: 'HTTP 500',
    });
    const n = notCollected();
    expect(n).toEqual({ status: 'not_collected' });
    expect(Object.hasOwn(n, 'reason')).toBe(false);
    expect(notCollected('disabled_by_user')).toEqual({ status: 'not_collected', reason: 'disabled_by_user' });
  });

  it('keeps open-union reasons', () => {
    expect(unavailable('some_new_reason')).toEqual({ status: 'unavailable', reason: 'some_new_reason' });
  });
});

describe('Availability guards and helpers', () => {
  const a: Availability<number> = available(0);
  const u: Availability<number> = unavailable('insufficient_permission');
  const n: Availability<number> = notCollected('not_synced_yet');

  it('narrows exactly one state each', () => {
    expect([isAvailable(a), isUnavailable(a), isNotCollected(a)]).toEqual([true, false, false]);
    expect([isAvailable(u), isUnavailable(u), isNotCollected(u)]).toEqual([false, true, false]);
    expect([isAvailable(n), isUnavailable(n), isNotCollected(n)]).toEqual([false, false, true]);
    if (isAvailable(a)) expect(a.value).toBe(0);
  });

  it('maps only available values and passes other states through', () => {
    expect(mapAvailability(available(2), (x) => x * 10)).toEqual(available(20));
    expect(mapAvailability(u, (x) => x * 10)).toBe(u);
    expect(mapAvailability(n, (x) => x * 10)).toBe(n);
  });

  it('availableOr distinguishes zero from unavailable', () => {
    expect(availableOr(a, null)).toBe(0);
    expect(availableOr(u, null)).toBeNull();
    expect(availableOr(n, null)).toBeNull();
  });

  it('sumAvailable sums available values and reports coverage', () => {
    const m = sumAvailable([available(3), u, available(0), n, available(4)]);
    expect(m).toEqual({ value: 7, coverage: { available: 3, total: 5 } });
    expect(isComplete(m)).toBe(false);
    expect(sumAvailable([])).toEqual({ value: 0, coverage: { available: 0, total: 0 } });
    expect(isComplete(sumAvailable([available(1)]))).toBe(true);
  });

  it('sumAvailable: coverage.available equals the number of available inputs (property)', () => {
    const arb = fc.oneof(
      fc.integer({ min: 0, max: 1000 }).map((v) => available(v)),
      fc.constant(unavailable<number>('provider_error')),
      fc.constant(notCollected<number>()),
    );
    fc.assert(
      fc.property(fc.array(arb), (items) => {
        const m = sumAvailable(items);
        const avail = items.filter(isAvailable);
        expect(m.coverage.total).toBe(items.length);
        expect(m.coverage.available).toBe(avail.length);
        expect(m.value).toBe(avail.reduce((s, x) => s + x.value, 0));
      }),
    );
  });
});

describe('identifiers', () => {
  it('accepts full lowercase SHA-1 and SHA-256 only', () => {
    expect(isSha('a'.repeat(40))).toBe(true);
    expect(isSha('0'.repeat(64))).toBe(true);
    expect(isSha('abc1234')).toBe(false);
    expect(isSha('A'.repeat(40))).toBe(false);
    expect(toSha('ABCDEF'.repeat(6) + 'abcd')).toBe('abcdef'.repeat(6) + 'abcd');
    expect(() => toSha('abc1234')).toThrow(RangeError);
  });

  it('normalizes email aliases', () => {
    expect(normalizeEmail('  You@Example.COM ')).toBe('you@example.com');
  });

  it('applies §11.4 sensitive-field defaults', () => {
    expect(DEFAULT_SENSITIVE_FIELD_SETTINGS.commitMessage).toBe('not_collected');
    expect(toSensitiveText('feat: x', DEFAULT_SENSITIVE_FIELD_SETTINGS.commitMessage)).toEqual({ mode: 'not_collected' });
    expect(toSensitiveText('Add x', DEFAULT_SENSITIVE_FIELD_SETTINGS.prTitle)).toEqual({ mode: 'stored', text: 'Add x' });
    expect(toSensitiveText(null, 'store')).toEqual({ mode: 'not_collected' });
  });
});
