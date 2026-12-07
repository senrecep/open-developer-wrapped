import type { Context } from 'hono';
import { ConnectionError } from '../../connections/ports.js';
import { BadBody, badBodyResponse, readJson } from '../body.js';

/** `{error: code}` for the API's expected failures; anything else propagates to the app's 500 handler. */
export function errorResponse(c: Context, err: unknown): Response {
  if (err instanceof ConnectionError) return c.json({ ...err.details, error: err.code }, err.status);
  if (err instanceof BadBody) return badBodyResponse(c, err);
  throw err;
}

/** Runs `fn` and maps expected failures with {@link errorResponse}. */
export async function handle(c: Context, fn: () => Promise<Response> | Response): Promise<Response> {
  try {
    return await fn();
  } catch (err) {
    return errorResponse(c, err);
  }
}

/** The JSON body, or an empty object for a bodyless request (validated by the service). */
export async function jsonBody(c: Context): Promise<unknown> {
  return (await readJson(c)) ?? {};
}
