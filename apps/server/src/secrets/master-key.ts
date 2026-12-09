import { hkdfSync, randomBytes, timingSafeEqual } from 'node:crypto';
import { inspect } from 'node:util';

/** Length of the master key and of every derived AES-256 key, in bytes. */
export const KEY_LENGTH = 32;

/** Constant HKDF salt for every ODW sub-key (report §11.3). */
export const HKDF_SALT = 'odw/v1';

/**
 * HKDF `info` strings, one per purpose. Changing any of them makes existing data unreadable
 * (credentials) or invalidates sessions, so they are part of the on-disk format.
 */
export const HKDF_INFO = {
  /** keyId fingerprint (rev4): first 8 bytes, base64url. */
  keyId: 'odw/key-id/v1',
  /** AES-256-GCM key for `provider_credential` ciphertexts. */
  providerToken: 'odw/provider-token/v1',
  /** Better Auth secret when SESSION_SECRET is unset (docs/env-reference.md). */
  session: 'odw/v1/session',
  /** HMAC key for the audit log's `ip_hash` (client addresses are never stored in clear unless ODW_AUDIT_RAW_IP=on). */
  auditIp: 'odw/v1/audit-ip',
  /** HMAC key for audit tombstones: the id of an erased account, replaced by a keyed hash. */
  auditTombstone: 'odw/v1/audit-tombstone',
  /** AES-256-GCM key for the OAuth login tokens Better Auth stores in `account` (secrets/oauth-token.ts). */
  oauthToken: 'odw/v1/oauth-token',
  /** HMAC key for the public lookup's per-client daily quota keys (client addresses are never stored in clear). */
  lookupClient: 'odw/v1/lookup-client',
} as const;

export type KeyPurpose = Exclude<keyof typeof HKDF_INFO, 'keyId'>;

/** Where a key was loaded from. `rotation` keys only decrypt. */
export type KeySource = 'file' | 'env' | 'rotation';

const KEY_ID_LENGTH = 8;

function hkdf(material: Uint8Array, info: string, length: number): Buffer {
  return Buffer.from(hkdfSync('sha256', material, HKDF_SALT, info, length));
}

/** keyId = base64url(HKDF-SHA256(master, salt "odw/v1", info "odw/key-id/v1")[0..8]). Never the key itself. */
export function computeKeyId(material: Uint8Array): string {
  if (material.length !== KEY_LENGTH) throw new RangeError('master key must be 32 bytes');
  return hkdf(material, HKDF_INFO.keyId, KEY_ID_LENGTH).toString('base64url');
}

/**
 * A loaded master key. The raw material is held in a private field and never appears in JSON,
 * `util.inspect` or string conversion, so an accidental log line cannot leak it.
 */
export class MasterKey {
  readonly #material: Buffer;
  readonly #subKeys = new Map<KeyPurpose, Buffer>();
  readonly keyId: string;
  readonly source: KeySource;
  /** Absolute file path for file/rotation keys, null for the env key. */
  readonly path: string | null;

  constructor(material: Uint8Array, source: KeySource, path: string | null) {
    if (material.length !== KEY_LENGTH) throw new RangeError('master key must be 32 bytes');
    this.#material = Buffer.from(material);
    this.keyId = computeKeyId(this.#material);
    this.source = source;
    this.path = path;
  }

  /** HKDF-SHA256 sub-key for `purpose` (cached). */
  subKey(purpose: KeyPurpose): Buffer {
    let k = this.#subKeys.get(purpose);
    if (!k) {
      k = hkdf(this.#material, HKDF_INFO[purpose], KEY_LENGTH);
      this.#subKeys.set(purpose, k);
    }
    return k;
  }

  /** True when both keys hold the same material. */
  sameMaterial(other: MasterKey): boolean {
    return this.keyId === other.keyId && timingSafeEqual(this.#material, other.#material);
  }

  /** Base64 text of the material, only for writing the key file. */
  exportBase64(): string {
    return this.#material.toString('base64');
  }

  toJSON(): { keyId: string; source: KeySource; path: string | null } {
    return { keyId: this.keyId, source: this.source, path: this.path };
  }

  toString(): string {
    return `MasterKey(${this.keyId})`;
  }

  [inspect.custom](): string {
    return this.toString();
  }
}

/** 32 fresh random bytes. */
export function generateKeyMaterial(): Buffer {
  return randomBytes(KEY_LENGTH);
}

/** Thrown for malformed key text; the message never contains the input. */
export class InvalidKeyFormatError extends Error {
  constructor(what: string) {
    super(`${what} is not a valid key: expected 32 bytes encoded as base64 or base64url (as written by 'odw keygen')`);
    this.name = 'InvalidKeyFormatError';
  }
}

const BASE64ISH = /^[A-Za-z0-9+/_-]+={0,2}$/;

/**
 * Parses key text: base64 or base64url of exactly 32 bytes, surrounding whitespace ignored.
 * Key files may alternatively hold the raw 32 bytes (see {@link parseKeyFile}).
 */
export function parseKeyText(text: string, what: string): Buffer {
  const t = text.trim();
  if (!BASE64ISH.test(t)) throw new InvalidKeyFormatError(what);
  const urlSafe = /[-_]/.test(t);
  const stdSafe = /[+/]/.test(t);
  if (urlSafe && stdSafe) throw new InvalidKeyFormatError(what);
  const buf = Buffer.from(t, urlSafe ? 'base64url' : 'base64');
  // Round-trip check rejects non-canonical input that Buffer.from would silently truncate.
  const canonical = buf.toString(urlSafe ? 'base64url' : 'base64').replace(/=+$/, '');
  if (buf.length !== KEY_LENGTH || canonical !== t.replace(/=+$/, '')) throw new InvalidKeyFormatError(what);
  return buf;
}

/** True when every byte is printable ASCII or whitespace, i.e. the content is text, not random key material. */
function isPrintableText(content: Uint8Array): boolean {
  return content.every((b) => (b >= 0x20 && b <= 0x7e) || b === 0x09 || b === 0x0a || b === 0x0d);
}

/**
 * Key file contents: base64/base64url text (what `odw keygen` and the generator write), or exactly 32 raw binary
 * bytes. A 32-byte file made only of printable characters is text, never raw material: 32 base64 characters encode
 * only 24 bytes, 32 hex characters only 16, and a passphrase is not a key. Such a file is rejected with the
 * expected-format message instead of silently becoming a low-entropy master key. Random 32 bytes are all printable
 * with probability (98/256)^32 < 1e-13.
 */
export function parseKeyFile(content: Buffer, what: string): Buffer {
  if (content.length === KEY_LENGTH && !isPrintableText(content)) return Buffer.from(content);
  return parseKeyText(content.toString('utf8'), what);
}
