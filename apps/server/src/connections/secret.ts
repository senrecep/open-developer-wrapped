import { inspect } from 'node:util';
import type { Secret } from '@odw/provider-sdk';

const PLACEHOLDER = '[Redacted]';

/**
 * In-memory secret (report §11.3): printing, JSON-encoding or inspecting it yields a placeholder. Only `reveal()`
 * returns the value, and only provider auth code calls it.
 */
class RedactedSecret implements Secret {
  readonly #value: string;

  constructor(value: string) {
    this.#value = value;
  }

  reveal(): string {
    return this.#value;
  }

  toString(): string {
    return PLACEHOLDER;
  }

  toJSON(): string {
    return PLACEHOLDER;
  }

  [inspect.custom](): string {
    return PLACEHOLDER;
  }
}

export function createSecret(value: string): Secret {
  return new RedactedSecret(value);
}
