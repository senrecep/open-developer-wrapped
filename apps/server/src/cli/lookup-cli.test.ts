// `odw lookup block|unblock`: the public lookup's opt-out from the command line, by recently resolved login or by
// account id, deleting stored reports, audited with ODW_AUDIT=on, and working with the lookup flag off.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough, Readable } from 'node:stream';
import { createClaimStore, createLookupStore, openDatabase, runMigrations, type DatabaseHandle } from '@odw/db';
import { LOOKUP_PROVIDER } from '@odw/provider-github';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { OCTOCAT_ID } from '../test-support/fixtures/lookup.js';
import { runCli, type CliIo } from './run.js';

const NOW = new Date('2026-06-01T00:00:00.000Z');
let dir: string;
let env: NodeJS.ProcessEnv;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'odw-cli-lookup-'));
  env = { ODW_DATA_DIR: join(dir, 'data'), APP_ENCRYPTION_KEY_FILE: join(dir, 'secrets', 'odw.key') };
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function sink() {
  const chunks: string[] = [];
  const stream = new PassThrough();
  stream.on('data', (c: Buffer) => chunks.push(c.toString('utf8')));
  return { stream, text: () => chunks.join('') };
}

async function run(argv: string[]) {
  const out = sink();
  const err = sink();
  const stdin = Readable.from([]) as CliIo['stdin'];
  const code = await runCli(argv, { stdin, stdout: out.stream, stderr: err.stream, env, cwd: dir, now: () => NOW });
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

const iso = (ms: number) => new Date(NOW.getTime() + ms).toISOString();

function seed(h: DatabaseHandle): void {
  const store = createLookupStore(h.sqlite);
  store.putLogin({ ...LOOKUP_PROVIDER, login: 'octocat', kind: 'user', externalId: OCTOCAT_ID, resolvedAt: iso(0), expiresAt: iso(3600_000) });
  store.putSnapshot({
    ...LOOKUP_PROVIDER,
    externalId: OCTOCAT_ID,
    year: 2026,
    scope: 'aggregate',
    login: 'octocat',
    schemaVersion: 1,
    payloadJson: '{}',
    etag: '"x"',
    fetchedAt: iso(0),
    freshUntil: iso(3600_000),
    staleUntil: iso(86_400_000),
  });
}

const count = (h: DatabaseHandle, table: string) => (h.sqlite.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;

describe('odw lookup block / unblock', () => {
  it('blocks a recently resolved login, deletes its stored data, and unblocks it', async () => {
    withDb(seed);
    const blocked = await run(['lookup', 'block', 'OctoCat']);
    expect(blocked).toMatchObject({ code: 0, stderr: '' });
    expect(blocked.stdout).toContain(`Login resolved to account ${OCTOCAT_ID} at ${iso(0)}.`);
    expect(blocked.stdout).toContain(`Blocked account ${OCTOCAT_ID}`);
    withDb((h) => {
      expect(count(h, 'lookup_snapshot')).toBe(0);
      expect(count(h, 'lookup_login')).toBe(0);
      expect(h.sqlite.prepare('SELECT external_id, reason FROM lookup_block').all()).toEqual([{ external_id: OCTOCAT_ID, reason: 'subject_request' }]);
    });
    expect((await run(['lookup', 'block', '--id', OCTOCAT_ID])).stdout).toContain('already blocked');
    expect((await run(['lookup', 'unblock', '--id', OCTOCAT_ID])).stdout).toContain(`Unblocked account ${OCTOCAT_ID}`);
    expect((await run(['lookup', 'unblock', '--id', OCTOCAT_ID])).stdout).toContain('was not blocked');
    withDb((h) => expect(count(h, 'lookup_block')).toBe(0));
  });

  it('a login mapping resolved more than 10 minutes ago does not block: it asks for --id and prints the id as a hint', async () => {
    withDb((h) => {
      seed(h);
      createLookupStore(h.sqlite).putLogin({ ...LOOKUP_PROVIDER, login: 'octocat', kind: 'user', externalId: OCTOCAT_ID, resolvedAt: iso(-10 * 60_000 - 1), expiresAt: iso(3600_000) });
    });
    const refused = await run(['lookup', 'block', 'octocat']);
    expect(refused.code).toBe(1);
    expect(refused.stderr).toContain('--id');
    expect(refused.stderr).toContain(OCTOCAT_ID);
    expect(refused.stderr).toContain(iso(-10 * 60_000 - 1));
    withDb((h) => {
      expect(count(h, 'lookup_block')).toBe(0);
      expect(count(h, 'lookup_snapshot')).toBe(1);
    });
    // Exactly 10 minutes old still blocks by login.
    withDb((h) =>
      createLookupStore(h.sqlite).putLogin({ ...LOOKUP_PROVIDER, login: 'octocat', kind: 'user', externalId: OCTOCAT_ID, resolvedAt: iso(-10 * 60_000), expiresAt: iso(3600_000) }),
    );
    expect((await run(['lookup', 'block', 'octocat'])).code).toBe(0);
  });

  it('a login mapping with an unparseable resolvedAt counts as stale: it asks for --id', async () => {
    withDb((h) => {
      seed(h);
      createLookupStore(h.sqlite).putLogin({ ...LOOKUP_PROVIDER, login: 'octocat', kind: 'user', externalId: OCTOCAT_ID, resolvedAt: '2026-19-39T29:59:59.000Z', expiresAt: iso(3600_000) });
    });
    const refused = await run(['lookup', 'block', 'octocat']);
    expect(refused.code).toBe(1);
    expect(refused.stderr).toContain('--id');
    withDb((h) => expect(count(h, 'lookup_block')).toBe(0));
  });

  it('blocks by account id with a reason, without any stored login', async () => {
    const res = await run(['lookup', 'block', '--id', '42', '--reason', 'operator']);
    expect(res.code).toBe(0);
    withDb((h) => expect(h.sqlite.prepare('SELECT external_id, reason FROM lookup_block').all()).toEqual([{ external_id: '42', reason: 'operator' }]));
  });

  it('never blocks by the login stored with a claim: without a current mapping it asks for --id and prints the claimed ids as hints', async () => {
    withDb((h) => {
      seed(h);
      h.sqlite.prepare(`INSERT INTO "user" (id, name, email, role) VALUES ('user-a', 'user-a', 'user-a@example.test', 'user')`).run();
      createClaimStore(h.sqlite).claim('user-a', { ...LOOKUP_PROVIDER, externalId: OCTOCAT_ID }, iso(0));
      createClaimStore(h.sqlite).publish('user-a', 2026, 'AAAAAAAAAAAAAAAAAAAAAA', iso(0));
      // The holder's own opt-out deletes the login mapping and the cache, but not the claim or its page.
      createLookupStore(h.sqlite).block(LOOKUP_PROVIDER, OCTOCAT_ID, 'self', iso(0));
      expect(count(h, 'lookup_login')).toBe(0);
    });
    // The login stored on a claim can be stale (renamed, reused): a destructive block never resolves through it.
    const refused = await run(['lookup', 'block', 'octocat', '--reason', 'operator']);
    expect(refused.code).toBe(1);
    expect(refused.stderr).toContain('--id');
    expect(refused.stderr).toContain(OCTOCAT_ID);
    withDb((h) => {
      expect(h.sqlite.prepare('SELECT external_id, reason FROM lookup_block').all()).toEqual([{ external_id: OCTOCAT_ID, reason: 'self' }]);
      expect(createClaimStore(h.sqlite).published('AAAAAAAAAAAAAAAAAAAAAA')).not.toBeNull();
    });
    // With the id from the hint, the operator takes the page down.
    const res = await run(['lookup', 'block', '--id', OCTOCAT_ID, '--reason', 'operator']);
    expect(res).toMatchObject({ code: 0, stderr: '' });
    withDb((h) => expect(createClaimStore(h.sqlite).published('AAAAAAAAAAAAAAAAAAAAAA')).toBeNull());
  });

  it('lists every claimed id for an ambiguous login and picks none of them (block and unblock)', async () => {
    withDb((h) => {
      for (const [user, id] of [
        ['user-a', OCTOCAT_ID],
        ['user-b', '9000001'],
      ] as const) {
        h.sqlite.prepare(`INSERT INTO "user" (id, name, email, role) VALUES (?, ?, ?, 'user')`).run(user, user, `${user}@example.test`);
        h.sqlite
          .prepare('INSERT INTO lookup_claim (user_id, provider, instance, external_id, login, created_at) VALUES (?, ?, ?, ?, ?, ?)')
          .run(user, LOOKUP_PROVIDER.provider, LOOKUP_PROVIDER.instance, id, 'octocat', iso(0));
      }
      createLookupStore(h.sqlite).block(LOOKUP_PROVIDER, OCTOCAT_ID, 'self', iso(0));
    });
    for (const sub of ['block', 'unblock']) {
      const res = await run(['lookup', sub, 'octocat']);
      expect(res.code, sub).toBe(1);
      expect(res.stderr).toContain(OCTOCAT_ID);
      expect(res.stderr).toContain('9000001');
    }
    withDb((h) => expect(h.sqlite.prepare('SELECT external_id, reason FROM lookup_block').all()).toEqual([{ external_id: OCTOCAT_ID, reason: 'self' }]));
  });

  it('refuses an unknown login, a malformed id or reason, and both or neither of login and id', async () => {
    const unknown = await run(['lookup', 'block', 'nobody-here']);
    expect(unknown.code).toBe(1);
    expect(unknown.stderr).toContain('--id');
    for (const argv of [
      ['lookup', 'block', '--id', 'abc'],
      ['lookup', 'block', '--id', '1', '--reason', 'whim'],
      ['lookup', 'block'],
      ['lookup', 'block', 'octocat', '--id', '1'],
      ['lookup', 'block', '-bad-'],
    ]) {
      expect((await run(argv)).code, argv.join(' ')).toBe(64);
    }
    withDb((h) => expect(count(h, 'lookup_block')).toBe(0));
  });

  it('with ODW_AUDIT=on, audits block and unblock with the reason and the account id', async () => {
    env['ODW_AUDIT'] = 'on';
    await run(['lookup', 'block', '--id', OCTOCAT_ID]);
    await run(['lookup', 'unblock', '--id', OCTOCAT_ID]);
    withDb((h) => {
      const rows = h.sqlite.prepare('SELECT action, target_kind, target_id, outcome, detail_json AS detail FROM audit_events ORDER BY ts, action').all();
      expect(rows).toMatchObject([
        { action: 'lookup.block', target_kind: 'lookup_subject', target_id: OCTOCAT_ID, outcome: 'ok' },
        { action: 'lookup.unblock', target_kind: 'lookup_subject', target_id: OCTOCAT_ID, outcome: 'ok' },
      ]);
      expect(JSON.parse((rows[0] as { detail: string }).detail)).toEqual({ reason: 'subject_request' });
    });
  });

  it('lists the command in the usage text', async () => {
    expect((await run(['help'])).stdout).toContain('lookup block <login> | --id <id>');
  });
});
