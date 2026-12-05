import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  addDays,
  daysBetween,
  epochDay,
  fromEpochDay,
  isCivilDate,
  isInstantUtc,
  isValidTimeZone,
  MAX_EPOCH_DAY,
  MAX_INSTANT_UTC_MS,
  MIN_EPOCH_DAY,
  MIN_INSTANT_UTC_MS,
  parseCivilDate,
  parseInstantUtc,
  toInstantUtc,
  toLocalDate,
} from './time.js';
import type { CivilDate, InstantUtc } from './types.js';

const ZONES = ['America/Los_Angeles', 'Europe/Istanbul', 'Australia/Lord_Howe', 'Pacific/Chatham', 'UTC'] as const;

const cd = (s: string): CivilDate => parseCivilDate(s);
const iu = (s: string): InstantUtc => parseInstantUtc(s);

/**
 * Independent oracle: read the zone's UTC offset at the instant (timeZoneName 'longOffset', not the date fields),
 * shift the instant by it and take the UTC calendar date.
 */
function oracleLocalDate(ms: number, timeZone: string): string {
  const name = new Intl.DateTimeFormat('en-US', { timeZone, timeZoneName: 'longOffset' })
    .formatToParts(ms)
    .find((p) => p.type === 'timeZoneName')?.value;
  if (name === undefined) throw new Error('no offset');
  let offsetMin = 0;
  if (name !== 'GMT') {
    const m = /^GMT([+-])(\d{2}):(\d{2})(?::(\d{2}))?$/.exec(name);
    if (!m) throw new Error(`unexpected offset ${name}`);
    offsetMin = (m[1] === '-' ? -1 : 1) * (Number(m[2]) * 60 + Number(m[3]) + Number(m[4] ?? 0) / 60);
  }
  return new Date(ms + offsetMin * 60_000).toISOString().slice(0, 10);
}

describe('toLocalDate across DST transitions (expectations checked against the system tz database)', () => {
  it.each([
    // America/Los_Angeles: spring forward 2026-03-08 (local day is 23h), fall back 2026-11-01 (25h).
    ['America/Los_Angeles', '2026-03-08T07:59:59Z', '2026-03-07'],
    ['America/Los_Angeles', '2026-03-08T08:00:00Z', '2026-03-08'],
    ['America/Los_Angeles', '2026-03-09T06:59:59Z', '2026-03-08'],
    ['America/Los_Angeles', '2026-03-09T07:00:00Z', '2026-03-09'],
    ['America/Los_Angeles', '2026-11-01T06:59:59Z', '2026-10-31'],
    ['America/Los_Angeles', '2026-11-01T07:00:00Z', '2026-11-01'],
    ['America/Los_Angeles', '2026-11-02T07:59:59Z', '2026-11-01'],
    ['America/Los_Angeles', '2026-11-02T08:00:00Z', '2026-11-02'],
    // Europe/Istanbul: no DST since 2016 (fixed +03); historical spring-forward 2016-03-27 and the
    // 2016-09-07 switch to permanent +03 (at local midnight).
    ['Europe/Istanbul', '2016-03-26T21:59:59Z', '2016-03-26'],
    ['Europe/Istanbul', '2016-03-26T22:00:00Z', '2016-03-27'],
    ['Europe/Istanbul', '2016-03-27T20:59:59Z', '2016-03-27'],
    ['Europe/Istanbul', '2016-03-27T21:00:00Z', '2016-03-28'],
    ['Europe/Istanbul', '2016-09-06T20:59:59Z', '2016-09-06'],
    ['Europe/Istanbul', '2016-09-06T21:00:00Z', '2016-09-07'],
    ['Europe/Istanbul', '2026-12-31T20:59:59Z', '2026-12-31'],
    ['Europe/Istanbul', '2026-12-31T21:00:00Z', '2027-01-01'],
    // Australia/Lord_Howe: 30-minute DST (+11 <-> +10:30), 2026-04-05 and 2026-10-04.
    ['Australia/Lord_Howe', '2026-04-04T12:59:59Z', '2026-04-04'],
    ['Australia/Lord_Howe', '2026-04-04T13:00:00Z', '2026-04-05'],
    ['Australia/Lord_Howe', '2026-04-05T13:29:59Z', '2026-04-05'],
    ['Australia/Lord_Howe', '2026-04-05T13:30:00Z', '2026-04-06'],
    ['Australia/Lord_Howe', '2026-10-03T13:29:59Z', '2026-10-03'],
    ['Australia/Lord_Howe', '2026-10-03T13:30:00Z', '2026-10-04'],
    ['Australia/Lord_Howe', '2026-10-04T12:59:59Z', '2026-10-04'],
    ['Australia/Lord_Howe', '2026-10-04T13:00:00Z', '2026-10-05'],
    // Pacific/Chatham: +13:45 <-> +12:45, 2026-04-05 and 2026-09-27.
    ['Pacific/Chatham', '2026-04-04T10:14:59Z', '2026-04-04'],
    ['Pacific/Chatham', '2026-04-04T10:15:00Z', '2026-04-05'],
    ['Pacific/Chatham', '2026-04-05T11:14:59Z', '2026-04-05'],
    ['Pacific/Chatham', '2026-04-05T11:15:00Z', '2026-04-06'],
    ['Pacific/Chatham', '2026-09-26T11:14:59Z', '2026-09-26'],
    ['Pacific/Chatham', '2026-09-26T11:15:00Z', '2026-09-27'],
    ['Pacific/Chatham', '2026-09-27T10:14:59Z', '2026-09-27'],
    ['Pacific/Chatham', '2026-09-27T10:15:00Z', '2026-09-28'],
  ])('%s %s -> %s', (zone, instant, expected) => {
    expect(toLocalDate(iu(instant), zone)).toBe(expected);
  });

  it('accepts Date and epoch-millisecond inputs', () => {
    const ms = Date.parse('2026-03-08T08:00:00Z');
    expect(toLocalDate(ms, 'America/Los_Angeles')).toBe('2026-03-08');
    expect(toLocalDate(new Date(ms), 'America/Los_Angeles')).toBe('2026-03-08');
    expect(toLocalDate(iu('2026-03-08T08:00:00.000Z'), 'America/Los_Angeles')).toBe('2026-03-08');
  });

  it('matches an offset-based oracle for random instants in every test zone (2000-2040)', () => {
    const min = Date.parse('2000-01-01T00:00:00Z');
    const max = Date.parse('2040-12-31T23:59:59Z');
    fc.assert(
      fc.property(fc.integer({ min, max }), fc.constantFrom(...ZONES), (ms, zone) => {
        expect(toLocalDate(ms, zone)).toBe(oracleLocalDate(ms, zone));
      }),
      { numRuns: 2000 },
    );
  });

  it('is monotonic: a later instant never maps to an earlier local date', () => {
    const min = Date.parse('2010-01-01T00:00:00Z');
    const max = Date.parse('2035-12-31T00:00:00Z');
    fc.assert(
      fc.property(
        fc.integer({ min, max }),
        fc.integer({ min: 0, max: 3 * 86_400_000 }),
        fc.constantFrom(...ZONES),
        (ms, delta, zone) => {
          const a = epochDay(toLocalDate(ms, zone));
          const b = epochDay(toLocalDate(ms + delta, zone));
          expect(b).toBeGreaterThanOrEqual(a);
          // A 0..3-day step moves the local date by at most 4 days (offset changes are < 1 day).
          expect(b - a).toBeLessThanOrEqual(4);
        },
      ),
    );
  });

  it('handles early years without the two-digit-year remap', () => {
    expect(toLocalDate(iu('1850-06-15T12:00:00Z'), 'UTC')).toBe('1850-06-15');
    expect(toLocalDate(iu('0099-03-01T00:00:00Z'), 'UTC')).toBe('0099-03-01');
    expect(toLocalDate(iu('9999-12-30T12:00:00Z'), 'UTC')).toBe('9999-12-30');
  });

  it('rejects invalid time zones and instants', () => {
    expect(() => toLocalDate(iu('2026-01-01T00:00:00Z'), 'Not/AZone')).toThrow(RangeError);
    expect(() => toLocalDate(iu('2026-01-01T00:00:00Z'), '+01:00')).toThrow(RangeError);
    expect(() => toLocalDate(Number.NaN, 'UTC')).toThrow(RangeError);
    expect(() => toLocalDate(new Date(Number.NaN), 'UTC')).toThrow(RangeError);
    expect(() => toLocalDate('2026-01-01T00:00:00+03:00' as InstantUtc, 'UTC')).toThrow(RangeError);
    expect(() => toLocalDate(Date.parse('0000-06-01T00:00:00Z'), 'UTC')).toThrow(RangeError);
  });
});

describe('isValidTimeZone', () => {
  it.each(['America/Los_Angeles', 'Europe/Istanbul', 'Australia/Lord_Howe', 'Pacific/Chatham', 'UTC', 'Etc/UTC'])(
    'accepts %s',
    (tz) => expect(isValidTimeZone(tz)).toBe(true),
  );
  it.each(['', 'Not/AZone', '+01:00', '-0500', 'Europe/Istanbul '])('rejects %j', (tz) =>
    expect(isValidTimeZone(tz)).toBe(false),
  );
});

describe('epochDay', () => {
  it('anchors 1970-01-01 at 0', () => {
    expect(epochDay(cd('1970-01-01'))).toBe(0);
    expect(epochDay(cd('1969-12-31'))).toBe(-1);
    expect(epochDay(cd('2000-03-01'))).toBe(11_017);
  });

  it.each([
    ['2028-02-28', '2028-02-29'], // leap year
    ['2028-02-29', '2028-03-01'],
    ['2026-02-28', '2026-03-01'], // common year
    ['2025-12-31', '2026-01-01'],
    ['2026-12-31', '2027-01-01'],
    ['1999-12-31', '2000-01-01'],
    ['2026-03-07', '2026-03-08'], // US DST start: civil adjacency ignores instants
    ['2026-11-01', '2026-11-02'], // US DST end
  ])('%s and %s are adjacent', (a, b) => {
    expect(epochDay(cd(b)) - epochDay(cd(a))).toBe(1);
    expect(addDays(cd(a), 1)).toBe(b);
    expect(addDays(cd(b), -1)).toBe(a);
    expect(daysBetween(cd(a), cd(b))).toBe(1);
  });

  it('agrees with Date.UTC for years 1970-2100', () => {
    fc.assert(
      fc.property(fc.integer({ min: 0, max: epochDay(cd('2100-12-31')) }), (day) => {
        const iso = new Date(day * 86_400_000).toISOString().slice(0, 10);
        expect(fromEpochDay(day)).toBe(iso);
        expect(epochDay(cd(iso))).toBe(day);
      }),
    );
  });

  it('round-trips fromEpochDay(epochDay(d)) and epochDay(fromEpochDay(n)) over the full range', () => {
    fc.assert(
      fc.property(fc.integer({ min: MIN_EPOCH_DAY, max: MAX_EPOCH_DAY }), (n) => {
        const d = fromEpochDay(n);
        expect(isCivilDate(d)).toBe(true);
        expect(epochDay(d)).toBe(n);
        expect(fromEpochDay(epochDay(d))).toBe(d);
      }),
    );
  });

  it('maps consecutive epoch days to consecutive, strictly increasing civil dates', () => {
    fc.assert(
      fc.property(fc.integer({ min: MIN_EPOCH_DAY, max: MAX_EPOCH_DAY - 1 }), (n) => {
        const a = fromEpochDay(n);
        const b = fromEpochDay(n + 1);
        expect(b > a).toBe(true);
        expect(addDays(a, 1)).toBe(b);
      }),
    );
  });

  it('covers years 1 and 9999 without the Date two-digit-year remap', () => {
    expect(fromEpochDay(MIN_EPOCH_DAY)).toBe('0001-01-01');
    expect(fromEpochDay(MAX_EPOCH_DAY)).toBe('9999-12-31');
    expect(epochDay(cd('0050-06-15')) - epochDay(cd('0050-06-14'))).toBe(1);
    expect(() => fromEpochDay(MIN_EPOCH_DAY - 1)).toThrow(RangeError);
    expect(() => fromEpochDay(MAX_EPOCH_DAY + 1)).toThrow(RangeError);
    expect(() => fromEpochDay(1.5)).toThrow(RangeError);
  });

  it.each(['2026-02-29', '2026-02-30', '2026-13-01', '2026-00-10', '2026-1-01', '0000-01-01', '2026-04-31', ''])(
    'rejects invalid civil date %j',
    (s) => {
      expect(isCivilDate(s)).toBe(false);
      expect(() => epochDay(s as CivilDate)).toThrow(RangeError);
      expect(() => parseCivilDate(s)).toThrow(RangeError);
    },
  );
});

describe('InstantUtc helpers', () => {
  it('isInstantUtc accepts only the canonical YYYY-MM-DDTHH:MM:SS.sssZ form', () => {
    expect(isInstantUtc('2026-03-08T10:00:00.000Z')).toBe(true);
    expect(isInstantUtc('2026-03-08T10:00:00.123Z')).toBe(true);
    // Valid ISO forms, but not canonical: parseInstantUtc normalises them, the type guard rejects them.
    expect(isInstantUtc('2026-03-08T10:00:00Z')).toBe(false);
    expect(isInstantUtc('2026-03-08T10:00:00.5Z')).toBe(false);
    expect(isInstantUtc('2026-03-08T10:00:00.123456Z')).toBe(false);
    expect(isInstantUtc('2026-03-08T10:00:00.000+00:00')).toBe(false);
    expect(isInstantUtc('2026-02-30T10:00:00.000Z')).toBe(false);
    expect(isInstantUtc('2026-03-08 10:00:00.000Z')).toBe(false);
  });

  it('parseInstantUtc normalises other ISO-8601 forms to the canonical form', () => {
    expect(parseInstantUtc('2026-03-08T10:00:00Z')).toBe('2026-03-08T10:00:00.000Z');
    expect(parseInstantUtc('2026-03-08T10:00:00.5Z')).toBe('2026-03-08T10:00:00.500Z');
    expect(parseInstantUtc('2026-03-08T10:00:00.12Z')).toBe('2026-03-08T10:00:00.120Z');
    // Sub-millisecond digits are truncated (never rounded up into the next millisecond/second).
    expect(parseInstantUtc('2026-03-08T10:00:00.123999999Z')).toBe('2026-03-08T10:00:00.123Z');
    expect(parseInstantUtc('2026-12-31T23:59:59.9999Z')).toBe('2026-12-31T23:59:59.999Z');
    expect(parseInstantUtc('2026-03-08t10:00:00z')).toBe('2026-03-08T10:00:00.000Z');
    expect(parseInstantUtc('2026-03-08T13:00:00+03:00')).toBe('2026-03-08T10:00:00.000Z');
    expect(parseInstantUtc('2026-03-08T05:15:00.25-04:45')).toBe('2026-03-08T10:00:00.250Z');
    expect(parseInstantUtc('2026-01-01T01:00:00+01:00')).toBe('2026-01-01T00:00:00.000Z');
    expect(parseInstantUtc('2025-12-31T23:00:00-01:00')).toBe('2026-01-01T00:00:00.000Z');
    // Canonical input is returned unchanged.
    expect(parseInstantUtc('2026-03-08T10:00:00.123Z')).toBe('2026-03-08T10:00:00.123Z');
  });

  it('parseInstantUtc rejects strings without an explicit zone and malformed values', () => {
    for (const s of [
      '2026-03-08T10:00:00',
      '2026-03-08',
      '2026-03-08T10:00Z',
      '2026-03-08T10:00:00.Z',
      '2026-03-08T10:00:00.1234567890Z',
      '2026-03-08T10:00:00+3:00',
      '2026-03-08T10:00:00+24:00',
      '2026-02-29T00:00:00Z',
      '+002026-03-08T10:00:00Z',
      ' 2026-03-08T10:00:00Z',
      '',
    ]) {
      expect(() => parseInstantUtc(s), s).toThrow(RangeError);
    }
  });

  it('rejects hour 24, minute 60 and second 60 (no aliases of another instant)', () => {
    for (const s of [
      '2026-12-31T24:00:00Z',
      '2026-12-31T24:00:00.000Z',
      '9999-12-31T24:00:00Z',
      '2026-12-31T23:60:00Z',
      '2026-12-31T23:59:60Z',
    ]) {
      expect(isInstantUtc(s), s).toBe(false);
      expect(() => parseInstantUtc(s), s).toThrow(RangeError);
    }
  });

  it('rejects instants that normalise outside years 0001..9999', () => {
    expect(() => parseInstantUtc('0001-01-01T00:30:00+01:00')).toThrow(RangeError);
    expect(() => parseInstantUtc('9999-12-31T23:30:00-01:00')).toThrow(RangeError);
    expect(() => parseInstantUtc('0000-12-31T23:59:59Z')).toThrow(RangeError);
    expect(parseInstantUtc('0001-01-01T00:00:00Z')).toBe('0001-01-01T00:00:00.000Z');
    expect(parseInstantUtc('9999-12-31T23:59:59.999Z')).toBe('9999-12-31T23:59:59.999Z');
  });

  it('brands Date and epoch ms, rejecting invalid values', () => {
    expect(toInstantUtc(0)).toBe('1970-01-01T00:00:00.000Z');
    expect(toInstantUtc(new Date('2028-02-29T12:00:00Z'))).toBe('2028-02-29T12:00:00.000Z');
    expect(() => toInstantUtc(Number.NaN)).toThrow(RangeError);
  });

  it('toInstantUtc rejects year 0000 and stays inside the range isInstantUtc accepts', () => {
    expect(() => toInstantUtc(-62_135_596_800_001)).toThrow(RangeError); // 0000-12-31T23:59:59.999Z
    expect(toInstantUtc(-62_135_596_800_000)).toBe('0001-01-01T00:00:00.000Z');
    expect(toInstantUtc(MAX_INSTANT_UTC_MS)).toBe('9999-12-31T23:59:59.999Z');
    expect(() => toInstantUtc(MAX_INSTANT_UTC_MS + 1)).toThrow(RangeError);
    expect(toInstantUtc(MIN_INSTANT_UTC_MS)).toBe('0001-01-01T00:00:00.000Z');
  });

  it('property: toInstantUtc either throws or returns a canonical value that round-trips', () => {
    fc.assert(
      fc.property(fc.integer({ min: -8_640_000_000_000_000, max: 8_640_000_000_000_000 }), (ms) => {
        let out: InstantUtc;
        try {
          out = toInstantUtc(ms);
        } catch (err) {
          expect(err).toBeInstanceOf(RangeError);
          expect(ms < MIN_INSTANT_UTC_MS || ms > MAX_INSTANT_UTC_MS).toBe(true);
          return;
        }
        expect(isInstantUtc(out)).toBe(true);
        expect(parseInstantUtc(out)).toBe(out);
        expect(Date.parse(out)).toBe(ms);
        expect(out).toHaveLength(24);
      }),
      { numRuns: 5000 },
    );
  });

  it('property: text order of canonical instants equals time order', () => {
    const arbMs = fc.integer({ min: MIN_INSTANT_UTC_MS, max: MAX_INSTANT_UTC_MS });
    fc.assert(
      fc.property(arbMs, arbMs, (a, b) => {
        const sa = toInstantUtc(a);
        const sb = toInstantUtc(b);
        expect(Math.sign(sa < sb ? -1 : sa > sb ? 1 : 0)).toBe(Math.sign(a - b));
      }),
      { numRuns: 5000 },
    );
    // The counterexample from the verification run: '.5Z' used to sort before 'Z' although it is 500 ms later.
    expect(parseInstantUtc('2026-01-01T00:00:00.5Z') > parseInstantUtc('2026-01-01T00:00:00Z')).toBe(true);
  });

  it('property: any ISO spelling of an instant parses to the one canonical key', () => {
    const min = Date.parse('0002-01-01T00:00:00Z');
    const max = Date.parse('9998-12-31T23:59:59.999Z');
    fc.assert(
      fc.property(
        fc.integer({ min, max }),
        fc.integer({ min: 0, max: 9 }),
        fc.array(fc.integer({ min: 0, max: 9 }), { minLength: 6, maxLength: 6 }),
        fc.integer({ min: -(23 * 60 + 59), max: 23 * 60 + 59 }),
        fc.boolean(),
        (rawMs, digits, extra, offsetMin, useZ) => {
          // Keep only the precision `digits` can express (0 digits = whole seconds).
          const unit = digits >= 3 ? 1 : 10 ** (3 - digits);
          const ms = Math.floor(rawMs / unit) * unit;
          const offset = useZ ? 0 : offsetMin;
          const local = new Date(ms + offset * 60_000).toISOString(); // YYYY-MM-DDTHH:MM:SS.sssZ in local wall time
          const millis = local.slice(20, 23);
          const frac = digits === 0 ? '' : `.${(millis + extra.join('')).slice(0, digits)}`;
          const sign = offset < 0 ? '-' : '+';
          const abs = Math.abs(offset);
          const zone =
            useZ ? 'Z' : `${sign}${String(Math.trunc(abs / 60)).padStart(2, '0')}:${String(abs % 60).padStart(2, '0')}`;
          const spelled = `${local.slice(0, 19)}${frac}${zone}`;
          const parsed = parseInstantUtc(spelled);
          expect(parsed).toBe(toInstantUtc(ms));
          expect(isInstantUtc(parsed)).toBe(true);
          expect(parseInstantUtc(parsed)).toBe(parsed);
        },
      ),
      { numRuns: 5000 },
    );
  });
});
