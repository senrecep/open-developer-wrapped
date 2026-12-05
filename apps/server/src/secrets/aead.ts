import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import type { KeyPurpose, MasterKey } from './master-key.js';

/** AES-256-GCM parameters (report §11.3). */
const ALGORITHM = 'aes-256-gcm';
const IV_LENGTH = 12;
const TAG_LENGTH = 16;
const AAD_VERSION = 'odw-aad/v1';

/** The key set the server holds: `active` encrypts, every entry of `byId` decrypts. */
export interface Keyring {
  readonly active: MasterKey;
  readonly byId: ReadonlyMap<string, MasterKey>;
}

export function createKeyring(active: MasterKey, others: readonly MasterKey[] = []): Keyring {
  const byId = new Map<string, MasterKey>();
  for (const k of [active, ...others]) {
    const existing = byId.get(k.keyId);
    // Two different keys can only share a keyId through an HKDF collision; refuse rather than guess.
    if (existing && !existing.sameMaterial(k)) throw new Error(`two different keys share keyId ${k.keyId}`);
    if (!existing) byId.set(k.keyId, k);
  }
  return { active, byId };
}

/**
 * Binding context of a ciphertext. The AAD is `connection_id ‖ provider ‖ field ‖ keyId`, encoded as a JSON array
 * so that no choice of component values can produce the same bytes for a different tuple.
 */
export interface AadContext {
  connectionId: string;
  provider: string;
  field: string;
}

export function encodeAad(ctx: AadContext, keyId: string): string {
  return JSON.stringify([AAD_VERSION, ctx.connectionId, ctx.provider, ctx.field, keyId]);
}

export interface Sealed {
  keyId: string;
  /** base64url 12-byte IV. */
  nonce: string;
  /** base64url(ciphertext ‖ 16-byte tag). */
  ciphertext: string;
  /** Textual AAD used at encryption. Informational: {@link open} rebuilds the AAD from its caller's context. */
  aadContext: string;
}

export type DecryptFailure = 'unknown_key' | 'aad_mismatch' | 'malformed' | 'auth_failed';

/** Decryption failed. Carries only a reason code: never key material, plaintext or ciphertext. */
export class DecryptError extends Error {
  constructor(readonly reason: DecryptFailure) {
    super(`decryption failed: ${reason}`);
    this.name = 'DecryptError';
  }
}

/** Encrypts `plaintext` with the keyring's active key under `ctx`. A fresh random IV is used for every call. */
export function seal(keyring: Keyring, ctx: AadContext, plaintext: string, purpose: KeyPurpose = 'providerToken'): Sealed {
  const key = keyring.active;
  const aad = encodeAad(ctx, key.keyId);
  const iv = randomBytes(IV_LENGTH);
  const cipher = createCipheriv(ALGORITHM, key.subKey(purpose), iv, { authTagLength: TAG_LENGTH });
  cipher.setAAD(Buffer.from(aad, 'utf8'));
  const ct = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return {
    keyId: key.keyId,
    nonce: iv.toString('base64url'),
    ciphertext: Buffer.concat([ct, tag]).toString('base64url'),
    aadContext: aad,
  };
}

const B64URL = /^[A-Za-z0-9_-]*$/;

/**
 * Decrypts `sealed`, which must have been produced for exactly `ctx`. Fails closed with {@link DecryptError}
 * when the keyId is unknown, the stored AAD disagrees with `ctx`, the encoding is malformed or the GCM tag does
 * not verify (wrong key, tampering, or a ciphertext moved to another row).
 */
export function open(keyring: Keyring, sealed: Omit<Sealed, 'aadContext'> & { aadContext?: string }, ctx: AadContext, purpose: KeyPurpose = 'providerToken'): string {
  const key = keyring.byId.get(sealed.keyId);
  if (!key) throw new DecryptError('unknown_key');
  const aad = encodeAad(ctx, sealed.keyId);
  if (sealed.aadContext !== undefined && sealed.aadContext !== aad) throw new DecryptError('aad_mismatch');
  if (!B64URL.test(sealed.nonce) || !B64URL.test(sealed.ciphertext)) throw new DecryptError('malformed');
  const iv = Buffer.from(sealed.nonce, 'base64url');
  const body = Buffer.from(sealed.ciphertext, 'base64url');
  if (iv.length !== IV_LENGTH || body.length < TAG_LENGTH) throw new DecryptError('malformed');
  const ct = body.subarray(0, body.length - TAG_LENGTH);
  const tag = body.subarray(body.length - TAG_LENGTH);
  try {
    const decipher = createDecipheriv(ALGORITHM, key.subKey(purpose), iv, { authTagLength: TAG_LENGTH });
    decipher.setAAD(Buffer.from(aad, 'utf8'));
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(ct), decipher.final()]).toString('utf8');
  } catch {
    throw new DecryptError('auth_failed');
  }
}
