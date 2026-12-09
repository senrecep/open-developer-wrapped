import { resolve } from 'node:path';
import { createInterface } from 'node:readline/promises';
import type { Readable, Writable } from 'node:stream';
import { parseArgs } from 'node:util';
import {
  checkpointTruncate,
  createLookupStore,
  credentials,
  openDatabase,
  runMigrations,
  walCheckpointStatus,
  type DatabaseHandle,
  type WalCheckpointStatus,
} from '@odw/db';
import { ZodError } from 'zod';
import { createAdmin, invalidAdminFields } from '../admin.js';
import { AuditUnavailableError, createAuditLog, type AuditEntry } from '../audit/audit-log.js';
import { ConfigError, loadConfig } from '../config.js';
import { createLogger } from '../logger.js';
import { LOOKUP_ADAPTERS, lookupAdapter, type LookupAdapter } from '../lookup/adapters.js';
import { ProviderConfigError } from '../providers.js';
import { generateKeyMaterial, KeyBootstrapError, MasterKey, writeNewKeyFile } from '../secrets/index.js';
import { backupNow, backupVerify, LifecycleCliError, restore } from './lifecycle.js';

/** Streams and environment the CLI uses; tests pass their own. */
export interface CliIo {
  stdin: Readable & { isTTY?: boolean; setRawMode?: (mode: boolean) => unknown };
  stdout: Writable;
  stderr: Writable;
  env: NodeJS.ProcessEnv;
  cwd: string;
  /** Clock for backup file names (default: the system clock). */
  now?: () => Date;
}

class CliError extends Error {
  constructor(
    message: string,
    readonly exitCode = 1,
  ) {
    super(message);
  }
}

const USAGE = `Usage: odw <command>

Commands:
  admin create [--name <name> --email <email>]
      Create the admin account. Without flags, prompts for name, email and password.
      With --name and --email, the password is read from stdin (piped) or prompted without echo.
  keygen [--out <path>] [--stdout]
      Generate a new 32-byte master key. Writes it (mode 0600) to --out or APP_ENCRYPTION_KEY_FILE and refuses
      to overwrite an existing file. --stdout prints the base64 key instead (for APP_ENCRYPTION_KEY).
  credentials purge [--yes]
      Delete every stored provider credential and mark those connections needs_reauth. Use this only when the
      master key is lost; you must reconnect each provider afterwards.
  backup now [--dir <dir>]
      Write a consistent copy of the database to --dir or ODW_BACKUP_DIR as odw-YYYY-MM-DD.db (mode 0600).
      Safe while the server is running.
  backup verify <file>
      Check a backup: SQLite integrity, migrations this build can run, and that a master key (key file, rotation
      files or APP_ENCRYPTION_KEY) exists for every stored credential. Missing key ids are listed. Exit 0 or 1.
  lookup block <login> | --id <id> | <provider>:<id> [--reason subject_request|operator] [--provider <id>]
      Public lookup opt-out: delete every stored snapshot of the account and refuse future lookups of it (they
      answer "not found"). <login> works while the server still maps it to an account id (as long as a stored
      report of that login is kept: up to 24 hours after a lookup of the current year, up to 30 days for a past
      year) and, for block, only when it was resolved in the last 10 minutes; otherwise give the numeric account
      id with --id. The default reason is subject_request. --provider picks the lookup lane (${LOOKUP_ADAPTERS.map((a) => a.provider).join(', ')};
      default ${LOOKUP_ADAPTERS[0]!.provider}): account ids are numbers of that provider only.
      <provider>:<id> names the lane and the account id in one argument (no --id or --provider), for example
      ${LOOKUP_ADAPTERS[0]!.provider}:583231 or bitbucket:{uuid}. A Bitbucket account (own-token reports, ODW_BITBUCKET_LOOKUP)
      is blocked only this way, by its account UUID: a blocked account cannot generate or keep its own report.
  lookup unblock <login> | --id <id> | <provider>:<id> [--provider <id>]
      Lift a block set with lookup block.
  lookup list [--provider <id>]
      Print the block list, one account per line: provider, account id, reason, time blocked (tab-separated).
  restore <file> [--yes]
      Verify <file>, then replace the database with it. Without --yes, prints the plan and changes nothing.
      Stop the server first:
        docker compose -f docker/compose.yaml -f docker/compose.backup.yaml stop odw
        docker compose -f docker/compose.yaml -f docker/compose.backup.yaml run --rm odw odw restore /backups/odw-YYYY-MM-DD.db --yes
        docker compose -f docker/compose.yaml -f docker/compose.backup.yaml start odw
`;

function write(stream: Writable, text: string): void {
  stream.write(text);
}

async function readAll(stream: Readable): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : (chunk as Buffer));
  const buf = Buffer.concat(chunks);
  const text = buf.toString('utf8');
  buf.fill(0);
  return text;
}

async function promptVisible(io: CliIo, question: string): Promise<string> {
  const rl = createInterface({ input: io.stdin, output: io.stderr, terminal: io.stdin.isTTY === true });
  try {
    return (await rl.question(question)).trim();
  } finally {
    rl.close();
  }
}

/** Reads one line from a TTY in raw mode without echoing it. */
function promptHidden(io: CliIo, question: string): Promise<string> {
  const { stdin, stderr } = io;
  if (stdin.isTTY !== true || typeof stdin.setRawMode !== 'function') {
    return Promise.reject(new CliError('a terminal is required to type a password; pipe it on stdin instead'));
  }
  const setRaw = stdin.setRawMode.bind(stdin);
  write(stderr, question);
  return new Promise((resolve, reject) => {
    let value = '';
    const finish = (err?: Error) => {
      stdin.off('data', onData);
      setRaw(false);
      stdin.pause();
      write(stderr, '\n');
      if (err) reject(err);
      else resolve(value);
    };
    const onData = (chunk: Buffer | string) => {
      for (const ch of chunk.toString('utf8')) {
        if (ch === '\r' || ch === '\n' || ch === '\u0004') return finish();
        if (ch === '\u0003') return finish(new CliError('aborted', 130));
        if (ch === '\u007f' || ch === '\b') value = value.slice(0, -1);
        else if (ch >= ' ') value += ch;
      }
    };
    setRaw(true);
    stdin.resume();
    stdin.on('data', onData);
  });
}

function stripOneNewline(s: string): string {
  return s.replace(/\r?\n$/, '');
}

function openDb(io: CliIo): DatabaseHandle {
  const { config } = loadConfig(io.env, io.cwd);
  const handle = openDatabase(config.databasePath);
  try {
    runMigrations(handle.db);
  } catch (err) {
    handle.close();
    throw err;
  }
  return handle;
}

async function adminCreate(args: string[], io: CliIo): Promise<number> {
  const { values } = parseArgs({ args, options: { name: { type: 'string' }, email: { type: 'string' } }, strict: true });
  let name = values.name;
  let email = values.email;
  let password: string;
  if (name === undefined && email === undefined) {
    if (io.stdin.isTTY !== true) throw new CliError('interactive mode needs a terminal; use --name and --email and pipe the password on stdin');
    name = await promptVisible(io, 'Name: ');
    email = await promptVisible(io, 'Email: ');
    password = await promptHidden(io, 'Password (min 12 characters): ');
    const again = await promptHidden(io, 'Repeat password: ');
    if (again !== password) throw new CliError('passwords do not match');
  } else {
    if (name === undefined || email === undefined) throw new CliError('--name and --email must be given together');
    password = io.stdin.isTTY === true ? await promptHidden(io, 'Password (min 12 characters): ') : stripOneNewline(await readAll(io.stdin));
  }

  const input = { name, email, password };
  const invalid = invalidAdminFields(input);
  if (invalid.length > 0) throw new CliError(`invalid ${invalid.join(', ')} (name 1-100 chars, valid email, password 12-128 chars)`);

  const handle = openDb(io);
  try {
    // Fail-closed audit (plan §11) with ODW_AUDIT=on: the row is written first (actor `system`: no request context);
    // without it no account is created. No client address exists here, so the audit log needs no key from the key file.
    const logger = createLogger({ level: 'error', destination: { write: (s: string) => write(io.stderr, s) } });
    const audit = createAuditLog({ sqlite: handle.sqlite, logger, enabled: loadConfig(io.env, io.cwd).config.capabilities.audit });
    let entry: AuditEntry;
    try {
      entry = audit.begin({ action: 'admin.create', target: { kind: 'user' }, detail: { via: 'cli' } });
    } catch (err) {
      if (err instanceof AuditUnavailableError) throw new CliError('the audit log could not be written; no account was created');
      throw err;
    }
    let result: Awaited<ReturnType<typeof createAdmin>>;
    try {
      result = await createAdmin(handle, input);
    } catch (err) {
      entry.finish('error');
      throw err;
    }
    if (result.status === 'exists') {
      entry.finish('denied');
      throw new CliError('an account already exists; ODW has a single admin', 2);
    }
    entry.finish('ok', { targetId: result.userId });
    write(io.stdout, 'Admin account created. Sign in at the ODW web UI.\n');
    return 0;
  } finally {
    handle.close();
  }
}

function keygen(args: string[], io: CliIo): number {
  const { values } = parseArgs({ args, options: { out: { type: 'string' }, stdout: { type: 'boolean' } }, strict: true });
  const key = new MasterKey(generateKeyMaterial(), 'file', null);
  if (values.stdout === true) {
    if (values.out !== undefined) throw new CliError('--out and --stdout are mutually exclusive');
    write(io.stdout, `${key.exportBase64()}\n`);
    write(io.stderr, `keyId ${key.keyId}\n`);
    return 0;
  }
  const absolute = values.out !== undefined ? resolve(io.cwd, values.out) : loadConfig(io.env, io.cwd).config.keyFile;
  if (!writeNewKeyFile(absolute, key)) throw new CliError(`refusing to overwrite existing key file ${absolute}`);
  write(io.stdout, `Wrote a new master key to ${absolute} (mode 0600), keyId ${key.keyId}. Back it up.\n`);
  return 0;
}

async function credentialsPurge(args: string[], io: CliIo): Promise<number> {
  const { values } = parseArgs({ args, options: { yes: { type: 'boolean' } }, strict: true });
  const handle = openDb(io);
  try {
    const count = credentials.countAll(handle.db);
    if (count === 0) {
      write(io.stdout, 'No stored credentials; nothing to purge.\n');
      return 0;
    }
    if (values.yes !== true) {
      if (io.stdin.isTTY !== true) throw new CliError('refusing to purge without --yes when not attached to a terminal');
      const answer = await promptVisible(io, `Delete ${count} stored credential(s)? Every affected connection must be reconnected. Type "purge" to confirm: `);
      if (answer !== 'purge') throw new CliError('aborted; nothing was deleted', 1);
    }
    const result = purgeCredentials(handle);
    write(io.stdout, `Deleted ${result.deleted} credential(s); ${result.connections} connection(s) marked needs_reauth.\n`);
    if (result.walCheckpoint === 'pending') {
      write(
        io.stderr,
        'Warning: another database connection (for example the running server) blocked the WAL checkpoint, so the deleted ciphertext may stay on disk until the next checkpoint. Run the command again, or restart the server, to finish erasing.\n',
      );
    }
    return 0;
  } finally {
    handle.close();
  }
}

/**
 * Deletes every `provider_credential` row and marks the connections that had one `needs_reauth`, in one
 * transaction, then checkpoints and truncates the WAL so the ciphertext pages leave the WAL file too
 * (`secure_delete` already zeroes freed pages in the main file). `walCheckpoint` is `pending` when another connection
 * (e.g. the running server) kept the checkpoint from finishing; the old pages then stay until a later checkpoint.
 */
export function purgeCredentials(handle: DatabaseHandle): { deleted: number; connections: number; walCheckpoint: WalCheckpointStatus } {
  const { sqlite } = handle;
  const now = new Date().toISOString();
  const tx = sqlite.transaction(() => {
    const connections = sqlite
      .prepare(
        `UPDATE provider_connection SET status = 'needs_reauth', updated_at = ? WHERE id IN (SELECT DISTINCT connection_id FROM provider_credential)`,
      )
      .run(now).changes;
    const deleted = credentials.deleteAll(handle.db);
    return { deleted, connections };
  });
  const result = tx.immediate();
  return { ...result, walCheckpoint: walCheckpointStatus(checkpointTruncate(sqlite)) };
}

/**
 * Account id of a lookup subject: `--id` as given, or the login the server resolved recently (no network call; a
 * mapping expires with the 6 h fresh window because logins can be renamed or reused). `resolvedAt` is set only for a
 * login, so the operator sees how old the mapping is before blocking.
 */
function lookupSubjectId(
  store: ReturnType<typeof createLookupStore>,
  adapter: LookupAdapter,
  login: string | undefined,
  id: string | undefined,
  now: string,
  claimedIds?: (canonical: string) => string[],
): { id: string; resolvedAt?: string } {
  if ((login === undefined) === (id === undefined)) throw new CliError('give either <login> or --id <id>', 64);
  if (id !== undefined) {
    if (!/^[1-9][0-9]{0,19}$/.test(id)) throw new CliError('--id must be a numeric account id', 64);
    return { id };
  }
  const canonical = adapter.canonicalLogin(login as string);
  if (canonical === null) throw new CliError('invalid login', 64);
  const row = store.getLogin({ provider: adapter.provider, instance: adapter.instance }, canonical, now);
  if (row === null || row.externalId === null) {
    // A claim keeps the login it last saw, which can be stale (renamed, or reused by another account): it is never
    // used to pick the account, only shown so the operator can check it and pass the id with --id.
    const ids = claimedIds?.(canonical) ?? [];
    const hint = ids.length === 0 ? '' : ` (claimed accounts last seen under this login: ${ids.join(', ')}; check the account before using one)`;
    throw new CliError(`this login has no current account id; give the numeric account id with --id${hint}`);
  }
  return { id: row.externalId, resolvedAt: row.resolvedAt };
}

/**
 * `odw lookup block <login>` blocks through a login mapping only this young: an older one may name an account that has
 * since renamed (and its login been taken), so the operator confirms the id with --id.
 */
const LOOKUP_BLOCK_LOGIN_MAX_AGE_MS = 10 * 60_000;

/**
 * Every lane the block list can name: the lookup lanes, then the Bitbucket own-token lane (no lookup by login; loaded
 * here only when a lookup command runs, as bootstrap loads it only with its flag on). Works with every flag off.
 */
async function blockLanes(): Promise<{ lanes: LookupAdapter[]; ownOnly: LookupAdapter[] }> {
  const { bitbucketLookupAdapter } = await import('../lookup/bitbucket-adapter.js');
  return { lanes: [...LOOKUP_ADAPTERS, bitbucketLookupAdapter], ownOnly: [bitbucketLookupAdapter] };
}

/**
 * `<provider>:<id>`: the lane and the account id in one argument (a login never holds a colon). An id is validated and
 * canonicalized the way the lane stores it: a lane with `canonicalExternalId` (an account UUID) through it, any other
 * lane as a numeric id. Null when `arg` has no colon (a login).
 */
function prefixedSubject(arg: string, lanes: LookupAdapter[]): { adapter: LookupAdapter; id: string } | null {
  const colon = arg.indexOf(':');
  if (colon < 0) return null;
  const provider = arg.slice(0, colon);
  const raw = arg.slice(colon + 1);
  const adapter = lanes.find((a) => a.provider === provider);
  if (adapter === undefined) throw new CliError(`<provider> must be one of ${lanes.map((a) => a.provider).join(', ')}`, 64);
  if (adapter.canonicalExternalId !== undefined) {
    const id = adapter.canonicalExternalId(raw);
    if (id === null) throw new CliError(`invalid account id for ${provider}: give the account UUID, as ${provider}:{uuid}`, 64);
    return { adapter, id };
  }
  if (!/^[1-9][0-9]{0,19}$/.test(raw)) throw new CliError(`invalid account id for ${provider}: give the numeric account id`, 64);
  return { adapter, id: raw };
}

/** Audit target id of a lookup subject: a numeric id as is, an account UUID without its braces (target ids are slugs). */
function auditSubjectId(externalId: string): string {
  return externalId.startsWith('{') && externalId.endsWith('}') ? externalId.slice(1, -1) : externalId;
}

/** `odw lookup block|unblock`: the public lookup's opt-out, audited (lookup.block / lookup.unblock). */
async function lookupBlock(sub: 'block' | 'unblock', args: string[], io: CliIo): Promise<number> {
  const { values, positionals } = parseArgs({
    args,
    options: { id: { type: 'string' }, provider: { type: 'string' }, ...(sub === 'block' ? { reason: { type: 'string' } } : {}) },
    allowPositionals: true,
    strict: true,
  });
  if (positionals.length > 1) throw new CliError(`usage: odw lookup ${sub} <login> | --id <id> | <provider>:<id>`, 64);
  const reason = (values as { reason?: string }).reason ?? 'subject_request';
  if (reason !== 'subject_request' && reason !== 'operator') throw new CliError('--reason must be subject_request or operator', 64);
  const { lanes, ownOnly } = await blockLanes();
  const prefixed = positionals[0] === undefined ? null : prefixedSubject(positionals[0], lanes);
  if (prefixed !== null && (values.id !== undefined || values.provider !== undefined)) {
    throw new CliError(`<provider>:<id> names the lane and the account; do not combine it with --id or --provider`, 64);
  }
  const own = ownOnly.find((a) => a.provider === values.provider);
  if (own !== undefined) throw new CliError(`a ${own.provider} account is blocked by its account UUID only: odw lookup ${sub} ${own.provider}:{uuid}`, 64);
  const adapter = prefixed?.adapter ?? (values.provider === undefined ? LOOKUP_ADAPTERS[0]! : lookupAdapter(values.provider));
  if (adapter === undefined) throw new CliError(`--provider must be one of ${LOOKUP_ADAPTERS.map((a) => a.provider).join(', ')}`, 64);
  const key = { provider: adapter.provider, instance: adapter.instance };
  // The lane is named in the audit row only when it is not the default one (the default lane's rows stay as before).
  const laneDetail = adapter === LOOKUP_ADAPTERS[0] ? {} : { provider: adapter.provider };
  const handle = openDb(io);
  try {
    const store = createLookupStore(handle.sqlite);
    const now = (io.now ?? (() => new Date()))().toISOString();
    const claimedIds = (canonical: string) =>
      (
        handle.sqlite
          .prepare('SELECT external_id AS id FROM lookup_claim WHERE provider = ? AND instance = ? AND login = ? ORDER BY external_id')
          .all(key.provider, key.instance, canonical) as { id: string }[]
      ).map((r) => r.id);
    const subject: { id: string; resolvedAt?: string } = prefixed !== null ? { id: prefixed.id } : lookupSubjectId(store, adapter, positionals[0], values.id, now, claimedIds);
    const externalId = subject.id;
    if (sub === 'block' && subject.resolvedAt !== undefined && !(Date.parse(now) - Date.parse(subject.resolvedAt) <= LOOKUP_BLOCK_LOGIN_MAX_AGE_MS)) {
      throw new CliError(
        `this login was resolved to account ${externalId} at ${subject.resolvedAt}, more than 10 minutes ago; check the account, then block it with --id ${externalId}`,
      );
    }
    if (subject.resolvedAt !== undefined) write(io.stdout, `Login resolved to account ${externalId} at ${subject.resolvedAt}.\n`);
    const logger = createLogger({ level: 'error', destination: { write: (s: string) => write(io.stderr, s) } });
    const audit = createAuditLog({ sqlite: handle.sqlite, logger, enabled: loadConfig(io.env, io.cwd).config.capabilities.audit });
    const target = { kind: 'lookup_subject' as const, id: auditSubjectId(externalId) };
    let entry: AuditEntry;
    try {
      entry =
        sub === 'block'
          ? audit.begin({ action: 'lookup.block', target, detail: { reason, ...laneDetail } })
          : audit.begin({ action: 'lookup.unblock', target, detail: { ...laneDetail } });
    } catch (err) {
      if (err instanceof AuditUnavailableError) throw new CliError('the audit log could not be written; nothing was changed');
      throw err;
    }
    let changed: boolean;
    try {
      changed = sub === 'block' ? store.block(key, externalId, reason, now) : store.unblock(key, externalId);
    } catch (err) {
      entry.finish('error');
      throw err;
    }
    entry.finish('ok');
    if (sub === 'block') {
      checkpointTruncate(handle.sqlite);
      write(io.stdout, changed ? `Blocked account ${externalId}; its stored lookup data was deleted.\n` : `Account ${externalId} was already blocked.\n`);
    } else {
      write(io.stdout, changed ? `Unblocked account ${externalId}.\n` : `Account ${externalId} was not blocked.\n`);
    }
    return 0;
  } finally {
    handle.close();
  }
}

/** `odw lookup list`: the block list (read only, so not audited), of every lane or of one (`--provider`). */
async function lookupList(args: string[], io: CliIo): Promise<number> {
  const { values, positionals } = parseArgs({ args, options: { provider: { type: 'string' } }, allowPositionals: true, strict: true });
  if (positionals.length > 0) throw new CliError('usage: odw lookup list [--provider <id>]', 64);
  const { lanes } = await blockLanes();
  const lane = values.provider === undefined ? undefined : lanes.find((a) => a.provider === values.provider);
  if (values.provider !== undefined && lane === undefined) throw new CliError(`--provider must be one of ${lanes.map((a) => a.provider).join(', ')}`, 64);
  const handle = openDb(io);
  try {
    const rows = createLookupStore(handle.sqlite).blocks(lane === undefined ? undefined : { provider: lane.provider, instance: lane.instance });
    if (rows.length === 0) write(io.stdout, 'No blocked accounts.\n');
    for (const r of rows) write(io.stdout, `${r.provider}\t${r.externalId}\t${r.reason}\t${r.createdAt}\n`);
    return 0;
  } finally {
    handle.close();
  }
}

/** Runs `odw <args>` and returns the exit code. Never prints passwords or key material (except `keygen --stdout`). */
export async function runCli(argv: string[], io: CliIo): Promise<number> {
  const [cmd, sub, ...rest] = argv;
  try {
    if (cmd === 'admin' && sub === 'create') return await adminCreate(rest, io);
    if (cmd === 'keygen') return keygen(sub === undefined ? rest : [sub, ...rest], io);
    if (cmd === 'credentials' && sub === 'purge') return await credentialsPurge(rest, io);
    if (cmd === 'lookup' && (sub === 'block' || sub === 'unblock')) return await lookupBlock(sub, rest, io);
    if (cmd === 'lookup' && sub === 'list') return await lookupList(rest, io);
    if (cmd === 'backup' && sub === 'now') {
      const { values } = parseArgs({ args: rest, options: { dir: { type: 'string' } }, strict: true });
      return backupNow(values.dir, io);
    }
    if (cmd === 'backup' && sub === 'verify') {
      const { positionals } = parseArgs({ args: rest, options: {}, allowPositionals: true, strict: true });
      if (positionals.length !== 1) throw new CliError('usage: odw backup verify <file>', 64);
      return backupVerify(positionals[0] as string, io);
    }
    if (cmd === 'restore') {
      const { values, positionals } = parseArgs({ args: sub === undefined ? rest : [sub, ...rest], options: { yes: { type: 'boolean' } }, allowPositionals: true, strict: true });
      if (positionals.length !== 1) throw new CliError('usage: odw restore <file> [--yes]', 64);
      return restore(positionals[0] as string, values.yes === true, io);
    }
    if (cmd === undefined || cmd === 'help' || cmd === '--help' || cmd === '-h') {
      write(io.stdout, USAGE);
      return cmd === undefined ? 1 : 0;
    }
    write(io.stderr, USAGE);
    return 64;
  } catch (err) {
    if (err instanceof CliError || err instanceof LifecycleCliError) {
      write(io.stderr, `odw: ${err.message}\n`);
      return err.exitCode;
    }
    if (err instanceof ConfigError || err instanceof ProviderConfigError || err instanceof KeyBootstrapError) {
      write(io.stderr, `odw: ${err.message}\n`);
      return 1;
    }
    if (err instanceof ZodError) {
      write(io.stderr, 'odw: invalid input\n');
      return 1;
    }
    const code = err instanceof Error ? (err as { code?: unknown }).code : undefined;
    if (typeof code === 'string' && code.startsWith('ERR_PARSE_ARGS')) {
      write(io.stderr, `odw: ${(err as Error).message}\n${USAGE}`);
      return 64;
    }
    write(io.stderr, `odw: unexpected error (${err instanceof Error ? err.name : 'unknown'})\n`);
    return 1;
  }
}
