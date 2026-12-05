import type { Availability, Measured, NotCollectedReason, UnavailableReason } from './types.js';

export type Available<T> = Extract<Availability<T>, { status: 'available' }>;
export type Unavailable = Extract<Availability<never>, { status: 'unavailable' }>;
export type NotCollected = Extract<Availability<never>, { status: 'not_collected' }>;

export function available<T>(value: T): Availability<T> {
  return { status: 'available', value };
}

/** `detail` is omitted (not set to undefined) when absent, for exactOptionalPropertyTypes. */
export function unavailable<T = never>(reason: UnavailableReason, detail?: string): Availability<T> {
  return detail === undefined ? { status: 'unavailable', reason } : { status: 'unavailable', reason, detail };
}

export function notCollected<T = never>(reason?: NotCollectedReason): Availability<T> {
  return reason === undefined ? { status: 'not_collected' } : { status: 'not_collected', reason };
}

export function isAvailable<T>(a: Availability<T>): a is Available<T> {
  return a.status === 'available';
}

export function isUnavailable<T>(a: Availability<T>): a is Availability<T> & Unavailable {
  return a.status === 'unavailable';
}

export function isNotCollected<T>(a: Availability<T>): a is Availability<T> & NotCollected {
  return a.status === 'not_collected';
}

/** Maps the value of an available result; other states pass through unchanged. */
export function mapAvailability<T, U>(a: Availability<T>, fn: (value: T) => U): Availability<U> {
  return a.status === 'available' ? { status: 'available', value: fn(a.value) } : a;
}

/** The value when available, else the fallback. Never use 0 as fallback for a metric: unavailable is not zero. */
export function availableOr<T, F>(a: Availability<T>, fallback: F): T | F {
  return a.status === 'available' ? a.value : fallback;
}

/** Sums the available values and records coverage; unavailable and not-collected inputs count only toward `total`. */
export function sumAvailable(items: readonly Availability<number>[]): Measured<number> {
  let value = 0;
  let count = 0;
  for (const item of items) {
    if (item.status === 'available') {
      value += item.value;
      count += 1;
    }
  }
  return { value, coverage: { available: count, total: items.length } };
}

/** True when every input contributed (also true for an empty input set). */
export function isComplete<T>(m: Measured<T>): boolean {
  return m.coverage.available === m.coverage.total;
}
