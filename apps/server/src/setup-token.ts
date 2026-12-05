import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { closeSync, fsyncSync, mkdirSync, openSync, renameSync, unlinkSync, writeSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';

export const SETUP_TOKEN_TTL_MS = 30 * 60 * 1000;

function sha256(s: string): Buffer {
  return createHash('sha256').update(s, 'utf8').digest();
}

/**
 * One-time setup token (report §11.1): 32 random bytes (base64url) written to `$ODW_DATA_DIR/setup-token` with mode
 * 0600 at boot while no admin exists. Only its SHA-256 stays in memory. It expires 30 minutes after issue and is
 * destroyed (memory and file) when the admin is created. The token value is never logged or returned by any API.
 */
export class SetupToken {
  #hash: Buffer | null = null;
  #expiresAt = 0;

  constructor(
    readonly path: string,
    private readonly now: () => number = Date.now,
    readonly ttlMs: number = SETUP_TOKEN_TTL_MS,
  ) {}

  /** Generates a fresh token and atomically (re)writes the token file. Returns the expiry time. */
  issue(): Date {
    const token = randomBytes(32).toString('base64url');
    writeFileAtomic0600(this.path, `${token}\n`);
    this.#hash = sha256(token);
    this.#expiresAt = this.now() + this.ttlMs;
    return new Date(this.#expiresAt);
  }

  /** True while a token is issued and not expired. */
  isActive(): boolean {
    return this.#hash !== null && this.now() < this.#expiresAt;
  }

  /** Constant-time comparison of `candidate` (surrounding whitespace ignored) with the issued token. */
  verify(candidate: unknown): boolean {
    if (typeof candidate !== 'string' || this.#hash === null) return false;
    const ok = timingSafeEqual(sha256(candidate.trim()), this.#hash);
    return ok && this.now() < this.#expiresAt;
  }

  /** Destroys the token: forgets the hash and deletes the file. Idempotent. */
  revoke(): void {
    this.#hash = null;
    this.#expiresAt = 0;
    removeIfExists(this.path);
  }

  toJSON(): { path: string; active: boolean } {
    return { path: this.path, active: this.isActive() };
  }
}

/** Deletes a leftover token file (an admin already exists). */
export function removeIfExists(path: string): boolean {
  try {
    unlinkSync(path);
    return true;
  } catch (err) {
    if ((err as { code?: unknown }).code === 'ENOENT') return false;
    throw err;
  }
}

function writeFileAtomic0600(path: string, content: string): void {
  const dir = dirname(path);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = join(dir, `.${basename(path)}.${randomBytes(6).toString('hex')}.tmp`);
  const fd = openSync(tmp, 'wx', 0o600);
  try {
    const data = Buffer.from(content, 'utf8');
    writeSync(fd, data);
    data.fill(0);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  try {
    renameSync(tmp, path);
  } catch (err) {
    removeIfExists(tmp);
    throw err;
  }
}
