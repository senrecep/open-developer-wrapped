/**
 * Encryption at rest and master-key management (report §11.3). Only `connections/`, `cli/`, `main.ts` and
 * `bootstrap.ts` may import this module (dependency rule R11).
 */
export { createKeyring, DecryptError, encodeAad, open, seal, type AadContext, type DecryptFailure, type Keyring, type Sealed } from './aead.js';
export { openCredential, sealCredential, type CredentialExpiry, type CredentialTarget } from './credentials.js';
export {
  bootstrapKeys,
  keyMissingMessage,
  KeyBootstrapError,
  rotationFilePattern,
  writeNewKeyFile,
  type KeyBootstrapErrorCode,
  type KeyBootstrapOptions,
  type KeyBootstrapResult,
} from './key-bootstrap.js';
export {
  computeKeyId,
  generateKeyMaterial,
  HKDF_INFO,
  HKDF_SALT,
  InvalidKeyFormatError,
  KEY_LENGTH,
  MasterKey,
  parseKeyFile,
  parseKeyText,
  type KeyPurpose,
  type KeySource,
} from './master-key.js';

import type { MasterKey } from './master-key.js';

/**
 * Better Auth secret derived from the master key when SESSION_SECRET is unset:
 * base64url(HKDF-SHA256(master, salt "odw/v1", info "odw/v1/session", 32 bytes)). Rotating the master key therefore
 * also invalidates every session.
 */
export function deriveSessionSecret(key: MasterKey): string {
  return key.subKey('session').toString('base64url');
}
export {
  OAUTH_TOKEN_ENVELOPE_PREFIX,
  OAUTH_TOKEN_FIELDS,
  oauthTokenCipher,
  openOAuthToken,
  parseOAuthTokenEnvelope,
  ROTATION_BATCH,
  rotateOAuthTokens,
  sealOAuthToken,
  type OAuthTokenChange,
  type OAuthTokenCipher,
  type OAuthTokenField,
  type OAuthTokenRotationResult,
  type OAuthTokenRow,
  type OAuthTokenStore,
} from './oauth-token.js';
