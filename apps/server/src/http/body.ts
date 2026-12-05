import type { Context } from 'hono';

export function isJson(c: Context): boolean {
  const ct = c.req.header('content-type') ?? '';
  return /^application\/json\s*(?:;|$)/i.test(ct);
}

/** A body that is not JSON (415) or not parseable (400). */
export class BadBody extends Error {
  constructor(readonly status: 400 | 415) {
    super('bad body');
  }
}

/** Reads a JSON object body. Returns undefined for an empty body; throws BadBody for anything else that is not JSON. */
export async function readJson(c: Context): Promise<unknown> {
  // Reading the text (bounded by bodyLimit) is the only reliable emptiness check: a bodyless POST may arrive
  // without Content-Length, or as an empty stream.
  const text = await c.req.text();
  if (text === '') return undefined;
  if (!isJson(c)) throw new BadBody(415);
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new BadBody(400);
  }
}

export function badBodyResponse(c: Context, err: BadBody) {
  return err.status === 415 ? c.json({ error: 'unsupported_media_type' }, 415) : c.json({ error: 'invalid_json' }, 400);
}
