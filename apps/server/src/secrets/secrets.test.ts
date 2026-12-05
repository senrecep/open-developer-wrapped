import { hkdfSync, randomBytes } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { inspect } from 'node:util';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  bootstrapKeys,
  computeKeyId,
  createKeyring,
  DecryptError,
  generateKeyMaterial,
  KeyBootstrapError,
  MasterKey,
  open,
  openCredential,
  parseKeyText,
  seal,
  sealCredential,
  type Keyring,
} from './index.js';

const CTX = { connectionId: 'conn-1', provider: 'example', field: 'access_token' } as const;

function keyring(material = randomBytes(32)): Keyring {
  return createKeyring(new MasterKey(material, 'file', '/keys/odw.key'));
}

function expectDecryptError(fn: () => unknown, reason: DecryptError['reason']): void {
  let caught: unknown;
  try {
    fn();
  } catch (err) {
    caught = err;
  }
  expect(caught).toBeInstanceOf(DecryptError);
  expect((caught as DecryptError).reason).toBe(reason);
}

function expectBootstrapError(fn: () => unknown, code: KeyBootstrapError['code']): KeyBootstrapError {
  let caught: unknown;
  try {
    fn();
  } catch (err) {
    caught = err;
  }
  expect(caught).toBeInstanceOf(KeyBootstrapError);
  expect((caught as KeyBootstrapError).code).toBe(code);
  return caught as KeyBootstrapError;
}

describe('AES-256-GCM seal/open', () => {
  it('round-trips with a fresh IV each time', () => {
    const kr = keyring();
    const a = seal(kr, CTX, 'token-value-1');
    const b = seal(kr, CTX, 'token-value-1');
    expect(a.nonce).not.toBe(b.nonce);
    expect(a.ciphertext).not.toBe(b.ciphertext);
    expect(Buffer.from(a.nonce, 'base64url')).toHaveLength(12);
    expect(Buffer.from(a.ciphertext, 'base64url')).toHaveLength('token-value-1'.length + 16);
    expect(a.ciphertext).not.toContain(Buffer.from('token-value-1').toString('base64url'));
    expect(open(kr, a, CTX)).toBe('token-value-1');
    expect(open(kr, b, CTX)).toBe('token-value-1');
  });

  it('round-trips empty and unicode plaintexts', () => {
    const kr = keyring();
    for (const p of ['', 'ğüşiöç ✓ 🙂', 'x'.repeat(10_000)]) expect(open(kr, seal(kr, CTX, p), CTX)).toBe(p);
  });

  it('fails when the AAD context differs (connection, provider or field)', () => {
    const kr = keyring();
    const s = seal(kr, CTX, 'secret');
    expectDecryptError(() => open(kr, s, { ...CTX, connectionId: 'conn-2' }), 'aad_mismatch');
    expectDecryptError(() => open(kr, s, { ...CTX, provider: 'other' }), 'aad_mismatch');
    expectDecryptError(() => open(kr, s, { ...CTX, field: 'refresh_token' }), 'aad_mismatch');
    // Without the stored aadContext the GCM tag itself rejects the moved ciphertext.
    const { aadContext: _ignored, ...bare } = s;
    expectDecryptError(() => open(kr, bare, { ...CTX, connectionId: 'conn-2' }), 'auth_failed');
  });

  it('cannot be confused by AAD component boundaries', () => {
    const kr = keyring();
    const s = seal(kr, { connectionId: 'a|b', provider: 'c', field: 'access_token' }, 'v');
    const { aadContext: _ignored, ...bare } = s;
    expectDecryptError(() => open(kr, bare, { connectionId: 'a', provider: 'b|c', field: 'access_token' }), 'auth_failed');
  });

  it('fails closed with a wrong key that claims the right keyId', () => {
    const right = new MasterKey(randomBytes(32), 'file', null);
    const s = seal(createKeyring(right), CTX, 'secret');
    const wrong = new MasterKey(randomBytes(32), 'file', null);
    // Forge a keyring that maps the original keyId to different material.
    const forged: Keyring = { active: wrong, byId: new Map([[right.keyId, wrong]]) };
    expectDecryptError(() => open(forged, s, CTX), 'auth_failed');
  });

  it('fails closed for an unknown keyId, tampering and malformed input', () => {
    const kr = keyring();
    const s = seal(kr, CTX, 'secret');
    expectDecryptError(() => open(keyring(), s, CTX), 'unknown_key');
    const body = Buffer.from(s.ciphertext, 'base64url');
    body[0] = (body[0] ?? 0) ^ 1;
    expectDecryptError(() => open(kr, { ...s, ciphertext: body.toString('base64url') }, CTX), 'auth_failed');
    const tag = Buffer.from(s.ciphertext, 'base64url');
    tag[tag.length - 1] = (tag[tag.length - 1] ?? 0) ^ 1;
    expectDecryptError(() => open(kr, { ...s, ciphertext: tag.toString('base64url') }, CTX), 'auth_failed');
    expectDecryptError(() => open(kr, { ...s, nonce: 'AAAA' }, CTX), 'malformed');
    expectDecryptError(() => open(kr, { ...s, ciphertext: 'not base64!' }, CTX), 'malformed');
    expectDecryptError(() => open(kr, { ...s, ciphertext: 'AAAA' }, CTX), 'malformed');
  });

  it('uses a purpose-specific sub-key', () => {
    const kr = keyring();
    const s = seal(kr, CTX, 'secret', 'providerToken');
    expectDecryptError(() => open(kr, s, CTX, 'session'), 'auth_failed');
  });

  it('decrypts rows sealed under a rotation key', () => {
    const old = new MasterKey(randomBytes(32), 'rotation', '/keys/odw.old.key');
    const s = seal(createKeyring(old), CTX, 'legacy');
    const current = new MasterKey(randomBytes(32), 'file', '/keys/odw.key');
    const kr = createKeyring(current, [old]);
    expect(open(kr, s, CTX)).toBe('legacy');
    expect(seal(kr, CTX, 'new').keyId).toBe(current.keyId);
  });

  it('seals credential rows and checks the requested identity', () => {
    const kr = keyring();
    const row = sealCredential(kr, CTX, 'pat-value', { expiresAt: '2030-01-01T00:00:00.000Z' });
    expect(row).toMatchObject({ connectionId: 'conn-1', field: 'access_token', provider: 'example', keyId: kr.active.keyId, refreshExpiresAt: null });
    expect(JSON.stringify(row)).not.toContain('pat-value');
    expect(openCredential(kr, row, CTX)).toBe('pat-value');
    expectDecryptError(() => openCredential(kr, row, { ...CTX, field: 'api_token' }), 'aad_mismatch');
    expectDecryptError(() => openCredential(kr, { ...row, connectionId: 'conn-9' }, { ...CTX, connectionId: 'conn-9' }), 'aad_mismatch');
  });
});

describe('MasterKey', () => {
  it('keyId is an HKDF fingerprint, not the key', () => {
    const material = Buffer.alloc(32, 7);
    const expected = Buffer.from(hkdfSync('sha256', material, 'odw/v1', 'odw/key-id/v1', 8)).toString('base64url');
    expect(computeKeyId(material)).toBe(expected);
    expect(expected).toHaveLength(11);
    expect(material.toString('base64')).not.toContain(expected);
  });

  it('never exposes the material through JSON, inspect or string conversion', () => {
    const material = randomBytes(32);
    const k = new MasterKey(material, 'env', null);
    const b64 = material.toString('base64');
    for (const out of [JSON.stringify(k), inspect(k, { showHidden: true, depth: 5 }), String(k), `${k}`]) {
      expect(out).not.toContain(b64);
      expect(out).not.toContain(material.toString('hex'));
      expect(out).toContain(k.keyId);
    }
  });

  it('parses base64 and base64url text of exactly 32 bytes', () => {
    const material = randomBytes(32);
    expect(Buffer.from(parseKeyText(material.toString('base64'), 'k')).equals(material)).toBe(true);
    expect(Buffer.from(parseKeyText(` ${material.toString('base64url')}\n`, 'k')).equals(material)).toBe(true);
    expect(() => parseKeyText(randomBytes(16).toString('base64'), 'k')).toThrow();
    expect(() => parseKeyText('not a key', 'k')).toThrow();
  });
});

describe('key bootstrap', () => {
  let dir: string;
  let keyFile: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'odw-key-test-'));
    keyFile = join(dir, 'secrets', 'odw.key');
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('generates a 0600 key file in a 0700 directory when the DB has no ciphertexts', () => {
    const r = bootstrapKeys({ keyFile, storedKeyIds: [] });
    expect(r.generated).toBe(true);
    expect(r.source).toBe('file');
    expect(r.path).toBe(keyFile);
    expect(statSync(keyFile).mode & 0o777).toBe(0o600);
    expect(statSync(join(dir, 'secrets')).mode & 0o777).toBe(0o700);
    expect(readdirSync(join(dir, 'secrets'))).toEqual(['odw.key']);
    const material = parseKeyText(readFileSync(keyFile, 'utf8'), 'file');
    expect(computeKeyId(material)).toBe(r.active.keyId);

    // Second start loads the same key and writes nothing.
    const before = readFileSync(keyFile);
    const again = bootstrapKeys({ keyFile, storedKeyIds: [r.active.keyId] });
    expect(again.generated).toBe(false);
    expect(again.active.keyId).toBe(r.active.keyId);
    expect(readFileSync(keyFile).equals(before)).toBe(true);
  });

  it('fails with ODW_KEY_MISSING and writes nothing when ciphertexts use an unknown keyId', () => {
    const err = expectBootstrapError(() => bootstrapKeys({ keyFile, storedKeyIds: ['AAAAAAAAAAA'] }), 'ODW_KEY_MISSING');
    expect(err.message).toBe(
      `ODW_KEY_MISSING: credentials use keyId AAAAAAAAAAA; mount the key file at ${keyFile}, or run 'odw credentials purge' to delete them and reconnect`,
    );
    expect(() => statSync(join(dir, 'secrets'))).toThrow();
  });

  it('fails with ODW_KEY_MISSING when the key file holds other material (rev4) and leaves it untouched', () => {
    const stored = new MasterKey(randomBytes(32), 'file', null);
    mkdirSync(join(dir, 'secrets'), { mode: 0o700 });
    const other = `${randomBytes(32).toString('base64')}\n`;
    writeFileSync(keyFile, other, { mode: 0o600 });
    expectBootstrapError(() => bootstrapKeys({ keyFile, storedKeyIds: [stored.keyId] }), 'ODW_KEY_MISSING');
    expect(readFileSync(keyFile, 'utf8')).toBe(other);
    expect(readdirSync(join(dir, 'secrets'))).toEqual(['odw.key']);
  });

  it('uses APP_ENCRYPTION_KEY when no key file exists, without writing a file', () => {
    const material = randomBytes(32);
    const keyId = computeKeyId(material);
    const r = bootstrapKeys({ keyFile, envKey: material.toString('base64'), storedKeyIds: [keyId] });
    expect(r).toMatchObject({ source: 'env', path: null, generated: false });
    expect(r.active.keyId).toBe(keyId);
    expect(() => statSync(keyFile)).toThrow();
    // Also on an empty DB: the env key is used, not a generated file.
    expect(bootstrapKeys({ keyFile, envKey: material.toString('base64'), storedKeyIds: [] }).source).toBe('env');
    expect(() => statSync(keyFile)).toThrow();
  });

  it('prefers the key file over a different env key and keeps the env key for decryption', () => {
    const fileMaterial = randomBytes(32);
    const envMaterial = randomBytes(32);
    mkdirSync(join(dir, 'secrets'), { mode: 0o700 });
    writeFileSync(keyFile, fileMaterial.toString('base64'), { mode: 0o600 });
    const r = bootstrapKeys({ keyFile, envKey: envMaterial.toString('base64'), storedKeyIds: [computeKeyId(envMaterial)] });
    expect(r.active.keyId).toBe(computeKeyId(fileMaterial));
    expect(r.keyring.byId.has(computeKeyId(envMaterial))).toBe(true);
    expect(r.warnings.join('\n')).toContain('differs from the key file');
    expect(r.warnings.join('\n')).not.toContain(envMaterial.toString('base64'));
  });

  /** Writes a key file with an explicit modification time (seconds since the epoch), so "newest" is deterministic. */
  function writeKey(path: string, text: string, mtime: number): void {
    writeFileSync(path, text, { mode: 0o600 });
    utimesSync(path, mtime, mtime);
  }

  it('keeps an older rotation key for decryption while the newer key file encrypts (report §11.3 step 4)', () => {
    const current = randomBytes(32);
    const old = randomBytes(32);
    mkdirSync(join(dir, 'secrets'), { mode: 0o700 });
    writeKey(keyFile, current.toString('base64'), 2_000_000_000);
    writeKey(join(dir, 'secrets', 'odw.2025.key'), old.toString('base64url'), 1_900_000_000);
    const r = bootstrapKeys({ keyFile, storedKeyIds: [computeKeyId(old), computeKeyId(current)] });
    expect(r.active.keyId).toBe(computeKeyId(current));
    expect(r.path).toBe(keyFile);
    expect([...r.keyring.byId.keys()].sort()).toEqual([computeKeyId(current), computeKeyId(old)].sort());
  });

  it('lets the newest rotation key encrypt; every loaded key still decrypts (report §11.3 step 4)', () => {
    const base = randomBytes(32);
    const rotated = randomBytes(32);
    const rotatedFile = join(dir, 'secrets', 'odw.next.key');
    mkdirSync(join(dir, 'secrets'), { mode: 0o700 });
    writeKey(keyFile, base.toString('base64'), 1_900_000_000);
    writeKey(rotatedFile, rotated.toString('base64'), 2_000_000_000);
    const r = bootstrapKeys({ keyFile, storedKeyIds: [computeKeyId(base)] });
    expect(r.active.keyId).toBe(computeKeyId(rotated));
    expect(r.source).toBe('file');
    expect(r.path).toBe(rotatedFile);
    expect(r.generated).toBe(false);
    expect([...r.keyring.byId.keys()].sort()).toEqual([computeKeyId(base), computeKeyId(rotated)].sort());
    expect(seal(r.keyring, CTX, 'value').keyId).toBe(computeKeyId(rotated));
  });

  it('treats a loaded rotation key as present: no ODW_KEY_MISSING and no new key file when odw.key is absent', () => {
    const old = randomBytes(32);
    const rotationFile = join(dir, 'secrets', 'odw.old.key');
    mkdirSync(join(dir, 'secrets'), { mode: 0o700 });
    writeKey(rotationFile, old.toString('base64'), 1_900_000_000);
    const r = bootstrapKeys({ keyFile, storedKeyIds: [computeKeyId(old)] });
    expect(r.active.keyId).toBe(computeKeyId(old));
    expect(r.path).toBe(rotationFile);
    expect(r.generated).toBe(false);
    expect(() => statSync(keyFile)).toThrow();
  });

  it('generates no key when only a rotation key exists and the DB is empty', () => {
    const only = randomBytes(32);
    mkdirSync(join(dir, 'secrets'), { mode: 0o700 });
    writeKey(join(dir, 'secrets', 'odw.K.key'), only.toString('base64'), 1_900_000_000);
    const r = bootstrapKeys({ keyFile, storedKeyIds: [] });
    expect(r.generated).toBe(false);
    expect(r.active.keyId).toBe(computeKeyId(only));
    expect(readdirSync(join(dir, 'secrets')).sort()).toEqual(['odw.K.key']);
  });

  it('still fails with ODW_KEY_MISSING when a stored keyId matches no loaded key, and writes nothing', () => {
    const old = randomBytes(32);
    mkdirSync(join(dir, 'secrets'), { mode: 0o700 });
    writeKey(join(dir, 'secrets', 'odw.old.key'), old.toString('base64'), 1_900_000_000);
    const err = expectBootstrapError(() => bootstrapKeys({ keyFile, storedKeyIds: ['unknownKid01'] }), 'ODW_KEY_MISSING');
    expect(err.message).toContain('unknownKid01');
    expect(() => statSync(keyFile)).toThrow();
  });

  it.each([
    ['24-byte base64 (32 characters)', () => randomBytes(24).toString('base64')],
    ['hex of 16 bytes (32 characters)', () => randomBytes(16).toString('hex')],
    ['a 32-character passphrase', () => 'correct horse battery staple 123'],
  ])('rejects a 32-byte key file that is printable text: %s', (_label, make) => {
    const text = make();
    expect(Buffer.byteLength(text)).toBe(32);
    mkdirSync(join(dir, 'secrets'), { mode: 0o700 });
    writeFileSync(keyFile, text, { mode: 0o600 });
    const err = expectBootstrapError(() => bootstrapKeys({ keyFile, storedKeyIds: [] }), 'ODW_KEY_INVALID');
    expect(err.message).toContain('base64');
    expect(err.message).not.toContain(text);
  });

  it('accepts the key text that odw keygen and the generator write (base64 and base64url)', () => {
    const material = generateKeyMaterial();
    const key = new MasterKey(material, 'file', null);
    mkdirSync(join(dir, 'secrets'), { mode: 0o700 });
    writeFileSync(keyFile, `${key.exportBase64()}\n`, { mode: 0o600 });
    expect(bootstrapKeys({ keyFile, storedKeyIds: [] }).active.keyId).toBe(key.keyId);
    writeFileSync(keyFile, material.toString('base64url'), { mode: 0o600 });
    expect(bootstrapKeys({ keyFile, storedKeyIds: [] }).active.keyId).toBe(key.keyId);
  });

  it('rejects malformed key files and env keys without echoing them', () => {
    mkdirSync(join(dir, 'secrets'), { mode: 0o700 });
    writeFileSync(keyFile, 'definitely-not-a-key-value', { mode: 0o600 });
    const err = expectBootstrapError(() => bootstrapKeys({ keyFile, storedKeyIds: [] }), 'ODW_KEY_INVALID');
    expect(err.message).not.toContain('definitely-not-a-key-value');
    rmSync(keyFile);
    const env = expectBootstrapError(() => bootstrapKeys({ keyFile, envKey: 'short-secret-value', storedKeyIds: [] }), 'ODW_KEY_INVALID');
    expect(env.message).not.toContain('short-secret-value');
    writeFileSync(keyFile, '', { mode: 0o600 });
    expectBootstrapError(() => bootstrapKeys({ keyFile, storedKeyIds: [] }), 'ODW_KEY_INVALID');
  });

  it('accepts a raw 32-byte key file and warns about loose permissions', () => {
    const material = randomBytes(32);
    mkdirSync(join(dir, 'secrets'), { mode: 0o700 });
    writeFileSync(keyFile, material);
    chmodSync(keyFile, 0o644);
    const r = bootstrapKeys({ keyFile, storedKeyIds: [] });
    expect(r.active.keyId).toBe(computeKeyId(material));
    expect(r.warnings.join('\n')).toContain('chmod 600');
  });

  it('reports an unreadable key file as ODW_KEY_IO, not as missing', () => {
    if (process.getuid?.() === 0) return; // root ignores file modes
    mkdirSync(join(dir, 'secrets'), { mode: 0o700 });
    writeFileSync(keyFile, randomBytes(32).toString('base64'), { mode: 0o000 });
    expectBootstrapError(() => bootstrapKeys({ keyFile, storedKeyIds: [] }), 'ODW_KEY_IO');
  });
});
