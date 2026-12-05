import { randomBytes } from 'node:crypto';

const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';

/**
 * A ULID (26 Crockford base32 characters: 48-bit millisecond time, 80 random bits). Domain IDs are local ULIDs
 * (schema conventions); lexical order follows creation time at millisecond resolution.
 */
export function newId(nowMs: number = Date.now()): string {
  let time = Math.max(0, Math.trunc(nowMs));
  const out: string[] = new Array<string>(26);
  for (let i = 9; i >= 0; i--) {
    out[i] = CROCKFORD[time % 32] as string;
    time = Math.floor(time / 32);
  }
  const rnd = randomBytes(16);
  for (let i = 0; i < 16; i++) {
    out[10 + i] = CROCKFORD[(rnd[i] as number) % 32] as string;
  }
  return out.join('');
}
