import { randomBytes } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough, Readable } from 'node:stream';
import {
  credentials,
  developer,
  openDatabase,
  providerAccount,
  providerConnection,
  runMigrations,
  users,
  type DatabaseHandle,
} from '@odw/db';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createKeyring, MasterKey, parseKeyText, sealCredential } from '../secrets/index.js';
import { runCli, type CliIo } from './run.js';

const PASSWORD = 'a-long-enough-password-42';

let dir: string;
let env: NodeJS.ProcessEnv;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'odw-cli-'));
  env = { ODW_DATA_DIR: join(dir, 'data'), APP_ENCRYPTION_KEY_FILE: join(dir, 'secrets', 'odw.key') };
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function sink() {
  const chunks: string[] = [];
  const stream = new PassThrough();
  stream.on('data', (c: Buffer) => chunks.push(c.toString('utf8')));
  return { stream, text: () => chunks.join('') };
}

async function run(argv: string[], stdinText = '', tty = false) {
  const out = sink();
  const err = sink();
  const stdin = Readable.from(stdinText === '' ? [] : [Buffer.from(stdinText)]) as CliIo['stdin'];
  if (tty) stdin.isTTY = true;
  const code = await runCli(argv, { stdin, stdout: out.stream, stderr: err.stream, env, cwd: dir });
  return { code, stdout: out.text(), stderr: err.text() };
}

function withDb<T>(fn: (h: DatabaseHandle) => T): T {
  const h = openDatabase(join(dir, 'data', 'odw.db'));
  try {
    runMigrations(h.db);
    return fn(h);
  } finally {
    h.close();
  }
}

describe('odw admin create', () => {
  it('creates the admin from flags and a piped password, then refuses a second account', async () => {
    const first = await run(['admin', 'create', '--name', 'Admin', '--email', 'Admin@Example.com'], `${PASSWORD}\n`);
    expect(first.code).toBe(0);
    expect(first.stdout).toContain('Admin account created');
    expect(first.stdout + first.stderr).not.toContain(PASSWORD);
    withDb((h) => {
      expect(users.countAll(h.db)).toBe(1);
      const row = h.sqlite.prepare(`SELECT email, role FROM "user"`).get() as { email: string; role: string };
      expect(row).toEqual({ email: 'admin@example.com', role: 'owner' });
      const acc = h.sqlite.prepare(`SELECT provider_id, password FROM account`).get() as { provider_id: string; password: string };
      expect(acc.provider_id).toBe('credential');
      expect(acc.password).not.toContain(PASSWORD);
    });

    const second = await run(['admin', 'create', '--name', 'Other', '--email', 'other@example.com'], `${PASSWORD}\n`);
    expect(second.code).toBe(2);
    expect(second.stderr).toContain('already exists');
    withDb((h) => expect(users.countAll(h.db)).toBe(1));
    // The audit log is off by default (ODW_AUDIT): no row.
    withDb((h) => expect(h.sqlite.prepare('SELECT count(*) AS n FROM audit_events').get()).toEqual({ n: 0 }));
  });

  it('with ODW_AUDIT=on, audits both attempts as `system`, the second as denied', async () => {
    env['ODW_AUDIT'] = 'on';
    expect((await run(['admin', 'create', '--name', 'Admin', '--email', 'admin@example.com'], `${PASSWORD}\n`)).code).toBe(0);
    expect((await run(['admin', 'create', '--name', 'Other', '--email', 'other@example.com'], `${PASSWORD}\n`)).code).toBe(2);
    // No row names the email.
    withDb((h) => {
      const audit = h.sqlite.prepare("SELECT actor_kind, outcome, target_id, detail_json FROM audit_events WHERE action = 'admin.create' ORDER BY ts, id").all();
      const id = (h.sqlite.prepare('SELECT id FROM "user"').get() as { id: string }).id;
      expect(audit).toEqual([
        { actor_kind: 'system', outcome: 'ok', target_id: id, detail_json: '{"via":"cli"}' },
        { actor_kind: 'system', outcome: 'denied', target_id: null, detail_json: '{"via":"cli"}' },
      ]);
      expect(JSON.stringify(h.sqlite.prepare('SELECT * FROM audit_events').all())).not.toMatch(/example\.com/i);
    });
  });

  it('with ODW_AUDIT=on, creates no account when the audit row cannot be written', async () => {
    env['ODW_AUDIT'] = 'on';
    withDb((h) => h.sqlite.exec("CREATE TRIGGER audit_test_block BEFORE INSERT ON audit_events BEGIN SELECT RAISE(ABORT, 'audit blocked'); END"));
    const r = await run(['admin', 'create', '--name', 'Admin', '--email', 'admin@example.com'], `${PASSWORD}\n`);
    expect(r.code).toBe(1);
    expect(r.stderr).toContain('audit log could not be written');
    withDb((h) => expect(users.countAll(h.db)).toBe(0));
  });

  it('with the audit log off, ignores a broken audit table and creates the account', async () => {
    withDb((h) => h.sqlite.exec("CREATE TRIGGER audit_test_block BEFORE INSERT ON audit_events BEGIN SELECT RAISE(ABORT, 'audit blocked'); END"));
    const r = await run(['admin', 'create', '--name', 'Admin', '--email', 'admin@example.com'], `${PASSWORD}\n`);
    expect(r.code, r.stderr).toBe(0);
    withDb((h) => expect(users.countAll(h.db)).toBe(1));
  });

  it('rejects invalid input by field name without echoing values and creates nothing', async () => {
    const r = await run(['admin', 'create', '--name', 'Admin', '--email', 'not-an-email'], 'short\n');
    expect(r.code).toBe(1);
    expect(r.stderr).toContain('invalid email, password');
    expect(r.stderr).not.toContain('short');
    expect(r.stderr).not.toContain('not-an-email');
    expect(existsSync(join(dir, 'data', 'odw.db'))).toBe(false);
  });

  it('requires --name and --email together and a terminal for interactive mode', async () => {
    expect((await run(['admin', 'create', '--name', 'Admin'], PASSWORD)).code).toBe(1);
    const interactive = await run(['admin', 'create']);
    expect(interactive.code).toBe(1);
    expect(interactive.stderr).toContain('needs a terminal');
  });

  it('exits 64 with usage on unknown flags and commands', async () => {
    const r = await run(['admin', 'create', '--password', 'x']);
    expect(r.code).toBe(64);
    expect(r.stderr).toContain('Usage: odw');
    expect((await run(['frobnicate'])).code).toBe(64);
    expect((await run(['--help'])).code).toBe(0);
  });
});

describe('odw keygen', () => {
  it('writes a new 0600 key file to --out and refuses to overwrite it', async () => {
    const r = await run(['keygen', '--out', 'keys/new.key']);
    expect(r.code).toBe(0);
    const path = join(dir, 'keys', 'new.key');
    expect(statSync(path).mode & 0o777).toBe(0o600);
    const content = readFileSync(path, 'utf8');
    const key = new MasterKey(parseKeyText(content, 'test key'), 'file', path);
    expect(r.stdout).toContain(key.keyId);
    expect(r.stdout).not.toContain(content.trim());

    const again = await run(['keygen', '--out', 'keys/new.key']);
    expect(again.code).toBe(1);
    expect(again.stderr).toContain('refusing to overwrite');
    expect(readFileSync(path, 'utf8')).toBe(content);
  });

  it('defaults to APP_ENCRYPTION_KEY_FILE', async () => {
    expect((await run(['keygen'])).code).toBe(0);
    expect(statSync(join(dir, 'secrets', 'odw.key')).mode & 0o777).toBe(0o600);
  });

  it('--stdout prints only the base64 key on stdout and the keyId on stderr, writing no file', async () => {
    const r = await run(['keygen', '--stdout']);
    expect(r.code).toBe(0);
    const b64 = r.stdout.trim();
    expect(Buffer.from(b64, 'base64')).toHaveLength(32);
    const key = new MasterKey(parseKeyText(b64, 'test key'), 'env', null);
    expect(r.stderr).toBe(`keyId ${key.keyId}\n`);
    expect(existsSync(join(dir, 'secrets', 'odw.key'))).toBe(false);
    expect((await run(['keygen', '--stdout', '--out', 'x.key'])).code).toBe(1);
  });
});

describe('odw credentials purge', () => {
  function seed(): void {
    withDb((h) => {
      h.db.insert(developer).values({ id: 'dev-1', displayName: 'Dev' }).run();
      h.db
        .insert(providerAccount)
        .values({ id: 'pa-1', developerId: 'dev-1', provider: 'example', instanceBaseUrl: 'https://example.test', externalAccountId: '1', username: 'dev' })
        .run();
      for (const id of ['conn-1', 'conn-2']) {
        h.db
          .insert(providerConnection)
          .values({
            id,
            developerId: 'dev-1',
            providerAccountId: 'pa-1',
            provider: 'example',
            instanceBaseUrl: 'https://example.test',
            externalAccountId: '1',
            credentialScopeKey: id,
            authKind: 'oauth',
            authMethodId: 'oauth',
          })
          .run();
      }
      const keyring = createKeyring(new MasterKey(randomBytes(32), 'file', null));
      const target = { connectionId: 'conn-1', provider: 'example', field: 'access_token' } as const;
      credentials.upsert(h.db, sealCredential(keyring, target, 'plain-access-token-value'));
      credentials.upsert(h.db, sealCredential(keyring, { ...target, field: 'refresh_token' }, 'plain-refresh-token-value'));
    });
  }

  it('deletes every credential and marks only the affected connections needs_reauth', async () => {
    seed();
    const r = await run(['credentials', 'purge', '--yes']);
    expect(r.code).toBe(0);
    expect(r.stdout).toContain('Deleted 2 credential(s); 1 connection(s) marked needs_reauth');
    withDb((h) => {
      expect(credentials.countAll(h.db)).toBe(0);
      const rows = h.sqlite.prepare(`SELECT id, status FROM provider_connection ORDER BY id`).all();
      expect(rows).toEqual([
        { id: 'conn-1', status: 'needs_reauth' },
        { id: 'conn-2', status: 'active' },
      ]);
    });
    const wal = join(dir, 'data', 'odw.db-wal');
    if (existsSync(wal)) expect(readFileSync(wal).includes(Buffer.from('plain-access-token-value'))).toBe(false);
  });

  it('warns on stderr when another connection blocks the WAL checkpoint after the delete', async () => {
    seed();
    const reader = openDatabase(join(dir, 'data', 'odw.db'), { readonly: true });
    reader.sqlite.exec('BEGIN');
    reader.sqlite.prepare('SELECT count(*) AS n FROM provider_credential').get();
    try {
      const r = await run(['credentials', 'purge', '--yes']);
      expect(r.code).toBe(0);
      expect(r.stdout).toContain('Deleted 2 credential(s)');
      expect(r.stderr).toContain('blocked the WAL checkpoint');
    } finally {
      reader.sqlite.exec('COMMIT');
      reader.close();
    }
  });

  it('refuses without --yes when not on a terminal and deletes nothing', async () => {
    seed();
    const r = await run(['credentials', 'purge']);
    expect(r.code).toBe(1);
    expect(r.stderr).toContain('refusing to purge without --yes');
    withDb((h) => expect(credentials.countAll(h.db)).toBe(2));
  });

  it('on a terminal, deletes only after the confirmation word', async () => {
    seed();
    const no = await run(['credentials', 'purge'], 'yes\n', true);
    expect(no.code).toBe(1);
    withDb((h) => expect(credentials.countAll(h.db)).toBe(2));
    const yes = await run(['credentials', 'purge'], 'purge\n', true);
    expect(yes.code).toBe(0);
    withDb((h) => expect(credentials.countAll(h.db)).toBe(0));
  });

  it('reports nothing to purge on an empty database', async () => {
    const r = await run(['credentials', 'purge', '--yes']);
    expect(r.code).toBe(0);
    expect(r.stdout).toContain('nothing to purge');
  });
});

describe('cli config errors', () => {
  it('reports invalid configuration without a stack trace', async () => {
    env['ODW_PUBLIC_URL'] = 'ftp://example.test';
    const r = await run(['credentials', 'purge', '--yes']);
    expect(r.code).toBe(1);
    expect(r.stderr).toBe('odw: ODW_PUBLIC_URL must use http or https\n');
  });

  it('never writes the key file when an existing directory entry blocks it', async () => {
    writeFileSync(join(dir, 'blocker'), 'x');
    const r = await run(['keygen', '--out', 'blocker/odw.key']);
    expect(r.code).toBe(1);
    expect(r.stderr).toMatch(/^odw: /);
  });
});
