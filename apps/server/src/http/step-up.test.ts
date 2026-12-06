import { describe, expect, it } from 'vitest';
import { STEP_UP_TTL_MS, StepUpStore } from './step-up.js';

function store(max?: number) {
  let t = 1_000_000;
  const s = new StepUpStore(() => t, STEP_UP_TTL_MS, max);
  return { s, advance: (ms: number) => (t += ms) };
}

describe('StepUpStore', () => {
  it('redeems a token once, for its session and purpose, before it expires', () => {
    const { s, advance } = store();
    const token = s.mint('session-a', 'passkey-register', 'data-1');
    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    advance(STEP_UP_TTL_MS - 1);
    expect(s.consume(token, 'session-a', 'passkey-register')).toBe('data-1');
    expect(s.consume(token, 'session-a', 'passkey-register')).toBeNull();
  });

  it('burns a token presented by another session or after expiry', () => {
    const { s, advance } = store();
    const a = s.mint('session-a', 'passkey-register', 'data-a');
    expect(s.consume(a, 'session-b', 'passkey-register')).toBeNull();
    expect(s.consume(a, 'session-a', 'passkey-register')).toBeNull();
    const b = s.mint('session-a', 'passkey-register', 'data-b');
    advance(STEP_UP_TTL_MS);
    expect(s.consume(b, 'session-a', 'passkey-register')).toBeNull();
    expect(s.size()).toBe(0);
  });

  it('refuses malformed tokens, keeps at most the configured number and clears on demand', () => {
    const { s } = store(2);
    for (const bad of [undefined, null, 42, '', 'x'.repeat(129)]) expect(s.consume(bad, 'session-a', 'passkey-register')).toBeNull();
    const first = s.mint('session-a', 'passkey-register', '1');
    const second = s.mint('session-a', 'passkey-register', '2');
    const third = s.mint('session-a', 'passkey-register', '3');
    expect(s.size()).toBe(2);
    expect(s.consume(first, 'session-a', 'passkey-register')).toBeNull();
    s.clear();
    expect(s.consume(second, 'session-a', 'passkey-register')).toBeNull();
    expect(s.consume(third, 'session-a', 'passkey-register')).toBeNull();
  });
});
