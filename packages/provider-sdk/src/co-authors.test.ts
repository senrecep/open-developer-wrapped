// Co-authored-by trailer parsing and the coAuthors normaliser shared by the adapters (contract 1.2.0).
import type { ContributorRef } from '@odw/domain';
import { describe, expect, it } from 'vitest';
import { MAX_CO_AUTHORS, MAX_CO_AUTHOR_LINE, isPrimaryAuthorEntry, parseCoAuthorTrailers, toCoAuthors } from './co-authors.js';

const base: ContributorRef = { provider: 'fakeprov', instanceBaseUrl: 'https://git.example.com' };

describe('parseCoAuthorTrailers', () => {
  // SEC-P8-1: the parser runs on the full message of every listed commit, including other people's commits in
  // 'graph' walks. Inputs that made the old regexes backtrack quadratically must parse in linear time.
  it('parses pathological trailers in linear time', () => {
    const n = 200_000;
    const cases = [
      `subject\n\nCo-authored-by: x${' '.repeat(n)}y <x@example.com>`,
      `subject\n\nCo-authored-by: <${'a@'.repeat(n / 2)}`,
      `subject\n\nCo-authored-by: ${'<a@'.repeat(n / 3)}`,
      `subject\n\n${'Co-authored-by: \t'.repeat(n / 16)}`,
    ];
    for (const m of cases) {
      const started = performance.now();
      parseCoAuthorTrailers(m);
      expect(performance.now() - started).toBeLessThan(2_000);
    }
  });

  it('parses many pathological trailers just under the line cap in linear time', () => {
    // Each line stays under MAX_CO_AUTHOR_LINE, so the scanner itself (not the length cap) handles it.
    const lines = [
      `Co-authored-by: ${'<a@'.repeat(320)}`,
      `Co-authored-by: x${' '.repeat(960)}y <x@example.com`,
      `Co-authored-by: <${'a@'.repeat(480)}`,
    ];
    for (const line of lines) {
      expect(line.length).toBeLessThan(MAX_CO_AUTHOR_LINE);
      const started = performance.now();
      parseCoAuthorTrailers(`subject\n\n${`${line}\n`.repeat(6_000)}`);
      expect(performance.now() - started).toBeLessThan(2_000);
    }
  });

  it('skips over-long trailer lines but still reads the trailers around them', () => {
    const long = `Co-authored-by: ${'n'.repeat(5_000)} <long@example.com>`;
    expect(parseCoAuthorTrailers(`x\n\n${long}\nCo-authored-by: Ok <ok@example.com>`)).toEqual(['ok@example.com']);
  });

  it('takes the first well-formed <...@...> of a trailer, like the earlier pattern', () => {
    expect(parseCoAuthorTrailers('x\n\nCo-authored-by: A <not an email> <@x> <a@> <b@example.com> <c@example.com>')).toEqual(['b@example.com']);
    expect(parseCoAuthorTrailers('x\n\nCo-authored-by: A <<d@example.com>>')).toEqual(['d@example.com']);
    expect(parseCoAuthorTrailers('x\n\nCo-authored-by: A <e@exa mple.com> <f@example.com')).toEqual([]);
    expect(parseCoAuthorTrailers('x\n\nCo-authored-byX: A <g@example.com>\nCo-authored-by <h@example.com>')).toEqual([]);
  });

  it('returns the normalised emails of every trailer, in order', () => {
    const m = 'feat: pair work\n\nBody.\n\nCo-authored-by: User Two <user2@example.com>\nCo-authored-by: User Three <user3@example.org>\n';
    expect(parseCoAuthorTrailers(m)).toEqual(['user2@example.com', 'user3@example.org']);
  });

  it('matches the key case-insensitively and lower-cases and trims the email', () => {
    const m = 'fix: x\n\nco-authored-by: A <A@Example.COM>\nCO-AUTHORED-BY:B <b@example.com>\nCo-Authored-By:\t C \t<c@example.com>\t';
    expect(parseCoAuthorTrailers(m)).toEqual(['a@example.com', 'b@example.com', 'c@example.com']);
  });

  it('takes only the email inside angle brackets', () => {
    expect(parseCoAuthorTrailers('x\n\nCo-authored-by: Some Name (team) <someone@example.com> extra')).toEqual(['someone@example.com']);
    expect(parseCoAuthorTrailers('x\n\nCo-authored-by: <bare@example.com>')).toEqual(['bare@example.com']);
  });

  it('drops malformed, empty and bracket-less trailers', () => {
    const m = [
      'subject',
      '',
      'Co-authored-by:',
      'Co-authored-by:   ',
      'Co-authored-by: No Email',
      'Co-authored-by: Plain plain@example.com',
      'Co-authored-by: Empty <>',
      'Co-authored-by: Not an email <not-an-email>',
      'Co-authored-by: Spaces <a b@example.com>',
      'Co-authored-by: Nested <<x@example.com>',
      'Coauthored-by: Typo <typo@example.com>',
      'Co-authored-by <missing-colon@example.com>',
      'Signed-off-by: Signer <signer@example.com>',
      'Co-authored-by: Valid <valid@example.com>',
    ].join('\n');
    expect(parseCoAuthorTrailers(m)).toEqual(['x@example.com', 'valid@example.com']);
  });

  it('accepts indented trailer lines (each line is trimmed) but not text before the key', () => {
    expect(parseCoAuthorTrailers('x\n\n   Co-authored-by: A <a@example.com>   ')).toEqual(['a@example.com']);
    expect(parseCoAuthorTrailers('x\n\nSee Co-authored-by: A <a@example.com>')).toEqual([]);
  });

  it('never treats the subject line as a trailer', () => {
    expect(parseCoAuthorTrailers('Co-authored-by: A <a@example.com>')).toEqual([]);
    expect(parseCoAuthorTrailers('Co-authored-by: A <a@example.com>\nCo-authored-by: B <b@example.com>')).toEqual(['b@example.com']);
  });

  it('splits on LF, CRLF and lone CR', () => {
    expect(parseCoAuthorTrailers('x\r\n\r\nCo-authored-by: A <a@example.com>\r\nCo-authored-by: B <b@example.com>')).toEqual(['a@example.com', 'b@example.com']);
    expect(parseCoAuthorTrailers('x\r\rCo-authored-by: C <c@example.com>\rCo-authored-by: D <d@example.com>')).toEqual(['c@example.com', 'd@example.com']);
  });

  it('dedupes after normalisation, keeping the first appearance', () => {
    const m = 'x\n\nCo-authored-by: A <a@example.com>\nCo-authored-by: B <b@example.com>\nCo-authored-by: A again <A@EXAMPLE.com>';
    expect(parseCoAuthorTrailers(m)).toEqual(['a@example.com', 'b@example.com']);
  });

  it('caps the result at 20 distinct emails', () => {
    const lines = Array.from({ length: 25 }, (_, i) => `Co-authored-by: U${i} <user${i}@example.com>`);
    const out = parseCoAuthorTrailers(['x', '', ...lines].join('\n'));
    expect(MAX_CO_AUTHORS).toBe(20);
    expect(out).toHaveLength(20);
    expect(out[0]).toBe('user0@example.com');
    expect(out[19]).toBe('user19@example.com');
  });

  it('counts the cap after dedupe', () => {
    const dup = Array.from({ length: 10 }, () => 'Co-authored-by: Same <same@example.com>');
    const lines = Array.from({ length: 20 }, (_, i) => `Co-authored-by: U${i} <user${i}@example.com>`);
    const out = parseCoAuthorTrailers(['x', '', ...dup, ...lines].join('\n'));
    expect(out).toHaveLength(20);
    expect(out[0]).toBe('same@example.com');
    expect(out).not.toContain('user19@example.com');
  });

  it('returns [] for a message without trailers or an empty message', () => {
    expect(parseCoAuthorTrailers('chore: tidy\n\nNo trailers here.')).toEqual([]);
    expect(parseCoAuthorTrailers('')).toEqual([]);
  });
});

describe('isPrimaryAuthorEntry', () => {
  const author: ContributorRef = { ...base, externalUserId: 'U_1', email: 'User1@Example.com' };

  it('matches the same account id or the same normalised email', () => {
    expect(isPrimaryAuthorEntry({ email: null, externalUserId: 'U_1' }, author)).toBe(true);
    expect(isPrimaryAuthorEntry({ email: ' user1@example.COM ', externalUserId: null }, author)).toBe(true);
    expect(isPrimaryAuthorEntry({ email: 'user1@example.com', externalUserId: 'U_9' }, author)).toBe(true);
  });

  it('does not match other people or an author without identifiers', () => {
    expect(isPrimaryAuthorEntry({ email: 'user2@example.com', externalUserId: 'U_2' }, author)).toBe(false);
    expect(isPrimaryAuthorEntry({ email: 'user2@example.com', externalUserId: null }, base)).toBe(false);
    expect(isPrimaryAuthorEntry({ email: null, externalUserId: 'U_2' }, base)).toBe(false);
  });
});

describe('toCoAuthors', () => {
  const author: ContributorRef = { ...base, externalUserId: 'U_1', email: 'user1@example.com' };

  it('drops the primary author, empty entries and duplicates; normalises emails', () => {
    expect(
      toCoAuthors(
        [
          { email: 'user1@example.com', externalUserId: 'U_1' },
          { email: 'User2@Example.com ', externalUserId: 'U_2' },
          { email: null, externalUserId: null },
          { email: '  ', externalUserId: '' },
          { email: 'user2@example.com', externalUserId: 'U_2' },
          { email: 'user3@example.com', externalUserId: null },
          { email: null, externalUserId: 'U_1' },
          { email: 'USER1@example.com', externalUserId: null },
        ],
        author,
      ),
    ).toEqual([
      { email: 'user2@example.com', externalUserId: 'U_2' },
      { email: 'user3@example.com', externalUserId: null },
    ]);
  });

  it('caps the list at 20 entries', () => {
    const many = Array.from({ length: 30 }, (_, i) => ({ email: `user${i + 2}@example.com`, externalUserId: null }));
    expect(toCoAuthors(many, author)).toHaveLength(20);
  });

  it('returns [] when nothing remains', () => {
    expect(toCoAuthors([{ email: 'user1@example.com', externalUserId: null }], author)).toEqual([]);
    expect(toCoAuthors([], author)).toEqual([]);
  });
});
