import { describe, expect, it } from 'vitest';
import { parseCommitMessage } from './message.js';
import { initialRangeStart, localYearWindow } from './time.js';

describe('parseCommitMessage', () => {
  it('extracts the conventional type, length and normalised co-authors', () => {
    const m = 'Feat(ui)!: add x\n\nCo-authored-by: A <A@Example.test>\nCo-authored-by: B <a@example.test>';
    expect(parseCommitMessage(m)).toEqual({
      length: m.length,
      conventionalType: 'feat',
      coAuthors: ['a@example.test'],
    });
  });

  it('returns no type for a plain subject', () => {
    expect(parseCommitMessage('update readme').conventionalType).toBeNull();
  });
});

describe('parseCommitMessage co-author trailers (SEC-P8-1)', () => {
  it('parses pathological trailers in linear time', () => {
    const n = 200_000;
    for (const m of [
      `subject\n\nCo-authored-by: x${' '.repeat(n)}y <x@example.com>`,
      `subject\n\nCo-authored-by: <${'a@'.repeat(n / 2)}`,
    ]) {
      const started = performance.now();
      parseCommitMessage(m);
      expect(performance.now() - started).toBeLessThan(2_000);
    }
  });

  it('keeps more than 20 co-authors (no adapter cap here)', () => {
    const trailers = Array.from({ length: 25 }, (_, i) => `Co-authored-by: U${i} <u${i}@example.com>`).join('\n');
    expect(parseCommitMessage(`feat: x\n\n${trailers}`).coAuthors).toHaveLength(25);
  });
});

describe('time', () => {
  it('starts the initial range on 1 January of the previous local year', () => {
    expect(initialRangeStart(new Date('2026-06-01T00:00:00.000Z'), 'UTC')).toBe('2025-01-01T00:00:00.000Z');
    expect(initialRangeStart(new Date('2026-06-01T00:00:00.000Z'), 'Europe/Istanbul')).toBe('2024-12-31T21:00:00.000Z');
  });

  it('builds a local year window', () => {
    expect(localYearWindow(2025, 'UTC')).toEqual({
      from: '2025-01-01T00:00:00.000Z',
      to: '2026-01-01T00:00:00.000Z',
    });
  });
});
