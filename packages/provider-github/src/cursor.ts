// Opaque cursors: `v1.` + base64url(JSON). Sync stores them verbatim; only this adapter reads them back, and every
// decode is schema-checked so a tampered or foreign cursor fails as InvalidResponse instead of steering requests.
import type { z } from 'zod';
import { ProviderFailure, type Cursor } from './sdk-seam.js';

const PREFIX = 'v1.';

export function encodeCursor(value: unknown): Cursor {
  return (PREFIX + Buffer.from(JSON.stringify(value), 'utf8').toString('base64url')) as Cursor;
}

export function decodeCursor<S extends z.ZodType>(cursor: Cursor, schema: S): z.infer<S> {
  const raw: string = cursor;
  if (!raw.startsWith(PREFIX)) throw badCursor();
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(raw.slice(PREFIX.length), 'base64url').toString('utf8'));
  } catch {
    throw badCursor();
  }
  const r = schema.safeParse(parsed);
  if (!r.success) throw badCursor();
  return r.data;
}

function badCursor(): ProviderFailure {
  return new ProviderFailure({ kind: 'InvalidResponse', detail: 'cursor' });
}
