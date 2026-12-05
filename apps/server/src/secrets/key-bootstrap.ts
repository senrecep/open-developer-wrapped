import { randomBytes } from 'node:crypto';
import {
  closeSync,
  fchmodSync,
  fsyncSync,
  linkSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  statSync,
  unlinkSync,
  writeSync,
} from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { createKeyring, type Keyring } from './aead.js';
import { generateKeyMaterial, InvalidKeyFormatError, MasterKey, parseKeyFile, parseKeyText } from './master-key.js';

export type KeyBootstrapErrorCode = 'ODW_KEY_MISSING' | 'ODW_KEY_INVALID' | 'ODW_KEY_IO';

/** Fatal key bootstrap error. The message names paths and keyIds only, never key material. */
export class KeyBootstrapError extends Error {
  constructor(
    readonly code: KeyBootstrapErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'KeyBootstrapError';
  }
}

export interface KeyBootstrapOptions {
  /** Absolute path of APP_ENCRYPTION_KEY_FILE. */
  keyFile: string;
  /** APP_ENCRYPTION_KEY (base64), if set. */
  envKey?: string | undefined;
  /** Distinct keyIds of every stored `provider_credential` ciphertext, read from the DB before this call. */
  storedKeyIds: readonly string[];
}

export interface KeyBootstrapResult {
  keyring: Keyring;
  /** Key that encrypts new data. */
  active: MasterKey;
  /** Source of the active key. */
  source: 'file' | 'env';
  /** Key file path when the active key comes from a file, else null. */
  path: string | null;
  /** True when this call generated and wrote the key file. */
  generated: boolean;
  /** Operator-facing warnings (paths and keyIds only). */
  warnings: string[];
}

export function keyMissingMessage(keyId: string, keyFile: string): string {
  return `ODW_KEY_MISSING: credentials use keyId ${keyId}; mount the key file at ${keyFile}, or run 'odw credentials purge' to delete them and reconnect`;
}

function errnoCode(err: unknown): string | undefined {
  return typeof err === 'object' && err !== null && 'code' in err ? String((err as { code: unknown }).code) : undefined;
}

/** A key loaded from a file, with the file's modification time (used to find the newest key). */
interface FileKey {
  key: MasterKey;
  mtimeMs: number;
}

/** Reads a key file. Returns null only when the file does not exist; every other problem is fatal. */
function readKeyFile(path: string, source: 'file' | 'rotation', warnings: string[]): FileKey | null {
  let content: Buffer;
  let mtimeMs: number;
  try {
    const st = statSync(path);
    mtimeMs = st.mtimeMs;
    if (!st.isFile()) throw new KeyBootstrapError('ODW_KEY_INVALID', `ODW_KEY_INVALID: ${path} is not a regular file`);
    if ((st.mode & 0o077) !== 0) {
      warnings.push(`key file ${path} is readable by group or others (mode ${(st.mode & 0o777).toString(8)}); chmod 600 it`);
    }
    content = readFileSync(path);
  } catch (err) {
    if (err instanceof KeyBootstrapError) throw err;
    if (errnoCode(err) === 'ENOENT') return null;
    throw new KeyBootstrapError('ODW_KEY_IO', `ODW_KEY_IO: cannot read key file ${path} (${errnoCode(err) ?? 'error'})`);
  }
  try {
    return { key: new MasterKey(parseKeyFile(content, `key file ${path}`), source, path), mtimeMs };
  } catch (err) {
    if (err instanceof InvalidKeyFormatError) throw new KeyBootstrapError('ODW_KEY_INVALID', `ODW_KEY_INVALID: ${err.message}`);
    throw err;
  } finally {
    content.fill(0);
  }
}

/**
 * Rotation key files sit next to the key file and are named `<stem>.<label>.key`, where `<stem>` is the key file
 * name without its `.key` extension (`odw.key` -> `odw.<label>.key`). The label is informational: each file's keyId
 * is computed from its content. Every loaded key decrypts; the newest file key encrypts (see {@link bootstrapKeys}).
 */
export function rotationFilePattern(keyFile: string): RegExp {
  const name = basename(keyFile);
  const stem = name.endsWith('.key') ? name.slice(0, -4) : name;
  const escaped = stem.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`^${escaped}\\.[A-Za-z0-9_-]+\\.key$`);
}

function readRotationKeys(keyFile: string, warnings: string[]): FileKey[] {
  const dir = dirname(keyFile);
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch (err) {
    if (errnoCode(err) === 'ENOENT') return [];
    throw new KeyBootstrapError('ODW_KEY_IO', `ODW_KEY_IO: cannot list key directory ${dir} (${errnoCode(err) ?? 'error'})`);
  }
  const pattern = rotationFilePattern(keyFile);
  const own = basename(keyFile);
  const keys: FileKey[] = [];
  for (const name of names.sort()) {
    if (name === own || !pattern.test(name)) continue;
    const k = readKeyFile(join(dir, name), 'rotation', warnings);
    if (k) keys.push(k);
  }
  return keys;
}

/**
 * Publishes a fresh key at `keyFile` without ever overwriting an existing file: write a 0600 temp file, fsync,
 * then hard-link it into place (link fails with EEXIST if someone else got there first).
 * Returns false when the file already existed.
 */
export function writeNewKeyFile(keyFile: string, key: MasterKey): boolean {
  const dir = dirname(keyFile);
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  } catch (err) {
    throw new KeyBootstrapError('ODW_KEY_IO', `ODW_KEY_IO: cannot create key directory ${dir} (${errnoCode(err) ?? 'error'})`);
  }
  const tmp = join(dir, `.${basename(keyFile)}.${randomBytes(6).toString('hex')}.tmp`);
  let fd: number | undefined;
  try {
    fd = openSync(tmp, 'wx', 0o600);
    fchmodSync(fd, 0o600);
    const data = Buffer.from(`${key.exportBase64()}\n`, 'utf8');
    writeSync(fd, data);
    data.fill(0);
    fsyncSync(fd);
    closeSync(fd);
    fd = undefined;
    try {
      linkSync(tmp, keyFile);
    } catch (err) {
      if (errnoCode(err) === 'EEXIST') return false;
      throw err;
    }
    try {
      const dfd = openSync(dir, 'r');
      try {
        fsyncSync(dfd);
      } finally {
        closeSync(dfd);
      }
    } catch {
      // Directory fsync is not supported everywhere; the file itself is already durable.
    }
    return true;
  } catch (err) {
    if (err instanceof KeyBootstrapError) throw err;
    throw new KeyBootstrapError('ODW_KEY_IO', `ODW_KEY_IO: cannot write key file ${keyFile} (${errnoCode(err) ?? 'error'})`);
  } finally {
    if (fd !== undefined) closeSync(fd);
    try {
      unlinkSync(tmp);
    } catch {
      // already gone
    }
  }
}

/**
 * Picks the encrypting key among the file keys (key file and rotation files): the newest file by modification time
 * (report §11.3 step 4, "the newest encrypts, all decrypt"). Ties go to the key file, then to the rotation file whose
 * name sorts last, so the choice is deterministic.
 */
function newestFileKey(fileKey: FileKey | null, rotationKeys: readonly FileKey[]): FileKey | null {
  const byName = [...rotationKeys].sort((a, b) => ((a.key.path ?? '') < (b.key.path ?? '') ? 1 : -1));
  const candidates = [...(fileKey ? [fileKey] : []), ...byName];
  let best: FileKey | null = null;
  for (const c of candidates) if (best === null || c.mtimeMs > best.mtimeMs) best = c;
  return best;
}

/**
 * Key bootstrap (report §11.3, rev3/rev4):
 *
 * 1. Load the key file (APP_ENCRYPTION_KEY_FILE), the rotation files next to it (`odw.<label>.key`) and
 *    APP_ENCRYPTION_KEY. A missing key file is fine; an unreadable, empty or malformed one is fatal
 *    (`ODW_KEY_INVALID` / `ODW_KEY_IO`).
 * 2. Every keyId referenced by stored ciphertexts must match a loaded key (key file, rotation files or env), else
 *    `ODW_KEY_MISSING`. This runs before anything is written, so a lost key is never silently replaced. A key file
 *    holding other material has another keyId and fails the same way (rev4). A loaded rotation key is not missing.
 * 3. Step 4 of §11.3, "the newest encrypts, all decrypt": the newest file key (key file or rotation file, by
 *    modification time) encrypts. Only when there is no file key at all does the env key encrypt. Every other loaded
 *    key, the env key included, decrypts.
 * 4. Only when no key exists at all (no key file, no rotation file, no env key) and the DB holds no ciphertext:
 *    generate 32 random bytes and write the key file (mode 0600, parent directory 0700).
 */
export function bootstrapKeys(options: KeyBootstrapOptions, attempt = 0): KeyBootstrapResult {
  const { keyFile, storedKeyIds } = options;
  const warnings: string[] = [];

  const fileKey = readKeyFile(keyFile, 'file', warnings);
  const rotationKeys = readRotationKeys(keyFile, warnings);
  let envKey: MasterKey | null = null;
  if (options.envKey !== undefined && options.envKey.trim() !== '') {
    try {
      envKey = new MasterKey(parseKeyText(options.envKey, 'APP_ENCRYPTION_KEY'), 'env', null);
    } catch (err) {
      if (err instanceof InvalidKeyFormatError) throw new KeyBootstrapError('ODW_KEY_INVALID', `ODW_KEY_INVALID: ${err.message}`);
      throw err;
    }
  }

  const newest = newestFileKey(fileKey, rotationKeys);
  const active = newest?.key ?? envKey;
  const loaded = [...(fileKey ? [fileKey.key] : []), ...rotationKeys.map((k) => k.key), ...(envKey ? [envKey] : [])];
  const available = new Set(loaded.map((k) => k.keyId));
  const sortedStored = [...new Set(storedKeyIds)].sort();
  const missing = sortedStored.filter((id) => !available.has(id));
  if (missing.length > 0) throw new KeyBootstrapError('ODW_KEY_MISSING', keyMissingMessage(missing[0] as string, keyFile));

  if (active) {
    if (newest && envKey && !newest.key.sameMaterial(envKey)) {
      warnings.push(`APP_ENCRYPTION_KEY (keyId ${envKey.keyId}) differs from the key file (keyId ${newest.key.keyId}); the key file encrypts, the env key only decrypts`);
    }
    if (newest && newest.key.source === 'rotation') {
      warnings.push(`rotation key file ${newest.key.path ?? ''} (keyId ${newest.key.keyId}) is the newest key file and encrypts new data; all loaded keys decrypt`);
    }
    // createKeyring keeps one entry per keyId and refuses two different keys that share one.
    const others = loaded.filter((k) => k !== active);
    return {
      keyring: createKeyring(active, others),
      active,
      source: active.source === 'env' ? 'env' : 'file',
      path: active.path,
      generated: false,
      warnings,
    };
  }

  // No key of any kind is loaded. Stored ciphertexts were caught above as ODW_KEY_MISSING, so the DB is empty here.
  const fresh = new MasterKey(generateKeyMaterial(), 'file', keyFile);
  if (!writeNewKeyFile(keyFile, fresh)) {
    // Another process created the key file between our read and our write: start over with what is on disk.
    if (attempt > 0) throw new KeyBootstrapError('ODW_KEY_IO', `ODW_KEY_IO: key file ${keyFile} keeps changing during startup`);
    return bootstrapKeys(options, attempt + 1);
  }
  const written = readKeyFile(keyFile, 'file', [])?.key;
  if (!written || !written.sameMaterial(fresh)) {
    throw new KeyBootstrapError('ODW_KEY_IO', `ODW_KEY_IO: key file ${keyFile} does not hold the key that was just written`);
  }
  const mode = statSync(keyFile).mode & 0o777;
  if (mode !== 0o600) warnings.push(`key file ${keyFile} has mode ${mode.toString(8)} after creation; expected 600`);
  return {
    keyring: createKeyring(written, []),
    active: written,
    source: 'file',
    path: keyFile,
    generated: true,
    warnings,
  };
}
