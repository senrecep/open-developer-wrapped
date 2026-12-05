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
