import type { CredentialField, EncryptedCredential } from '@odw/db';
import { DecryptError, open, seal, type Keyring } from './aead.js';

export interface CredentialTarget {
  connectionId: string;
  provider: string;
  field: CredentialField;
}

export interface CredentialExpiry {
  expiresAt?: string | null;
  refreshExpiresAt?: string | null;
}

/** Encrypts one per-connection secret into a `provider_credential` row (report §11.3). */
export function sealCredential(
  keyring: Keyring,
  target: CredentialTarget,
  plaintext: string,
  expiry: CredentialExpiry = {},
): EncryptedCredential {
  const s = seal(keyring, target, plaintext);
  return {
    connectionId: target.connectionId,
    field: target.field,
    provider: target.provider,
    keyId: s.keyId,
    nonce: s.nonce,
    ciphertext: s.ciphertext,
    aadContext: s.aadContext,
    expiresAt: expiry.expiresAt ?? null,
    refreshExpiresAt: expiry.refreshExpiresAt ?? null,
  };
}

/**
 * Decrypts a credential row the caller asked for by `(connectionId, provider, field)`. The AAD is rebuilt from the
 * caller's target, so a row whose ciphertext was copied from another connection or field fails to decrypt.
 */
export function openCredential(keyring: Keyring, row: EncryptedCredential, expected: CredentialTarget): string {
  if (row.connectionId !== expected.connectionId || row.field !== expected.field || row.provider !== expected.provider) {
    throw new DecryptError('aad_mismatch');
  }
  return open(keyring, row, expected);
}
