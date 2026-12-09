// `odw lookup block|unblock <provider>:<id>` and `odw lookup list`: the operator's block list for every lane, including
// the Bitbucket own-token lane (keyed by the account UUID, which has no lookup by login). Works with every lookup flag
// off, canonicalizes the UUID the way the lane stores it, and audits with the UUID as the target.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough, Readable } from 'node:stream';
import { createLookupStore, openDatabase, runMigrations, type DatabaseHandle } from '@odw/db';
import { LOOKUP_PROVIDER as BB } from '@odw/provider-bitbucket';
import { LOOKUP_PROVIDER as GH } from '@odw/provider-github';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { BB_EXAMPLE_UUID, BB_OTHER_UUID } from '../test-support/fixtures/bitbucket-lookup.js';
import { OCTOCAT_ID } from '../test-support/fixtures/lookup.js';
import { runCli, type CliIo } from './run.js';

const NOW = new Date('2026-06-01T00:00:00.000Z');
let dir: string;
let env: NodeJS.ProcessEnv;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'odw-cli-lookup-bb-'));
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

/** The UUID without braces, upper-cased: how an operator may copy it from Bitbucket's settings or an API answer. */
const LOOSE_UUID = BB_EXAMPLE_UUID.slice(1, -1).toUpperCase();
const NOW_ISO = NOW.toISOString();

describe('odw lookup block|unblock <provider>:<id>, lookup list', () => {
  it('blocks a Bitbucket account by UUID in canonical form (braced, lower-case), with every lookup flag off, and unblocks it', async () => {
    const r = await run(['lookup', 'block', `${BB.provider}:${LOOSE_UUID}`]);
    expect(r).toMatchObject({ code: 0, stderr: '' });
    expect(r.stdout).toContain(`Blocked account ${BB_EXAMPLE_UUID}`);
    withDb((h) => {
      const store = createLookupStore(h.sqlite);
      expect(store.isBlocked(BB, BB_EXAMPLE_UUID)).toBe(true);
      expect(store.blocks()).toEqual([{ ...BB, externalId: BB_EXAMPLE_UUID, reason: 'subject_request', createdAt: NOW_ISO }]);
    });
    expect((await run(['lookup', 'block', `${BB.provider}:${BB_EXAMPLE_UUID}`, '--reason', 'operator'])).stdout).toContain('was already blocked');
    const u = await run(['lookup', 'unblock', `${BB.provider}:${BB_EXAMPLE_UUID}`]);
    expect(u).toMatchObject({ code: 0, stdout: `Unblocked account ${BB_EXAMPLE_UUID}.\n` });
    withDb((h) => expect(createLookupStore(h.sqlite).blocks()).toEqual([]));
    expect((await run(['lookup', 'unblock', `${BB.provider}:${BB_EXAMPLE_UUID}`])).stdout).toContain('was not blocked');
  });

  it('a Bitbucket block deletes only that account: another UUID and the same text in another lane stay unblocked', async () => {
    await run(['lookup', 'block', `${BB.provider}:${BB_EXAMPLE_UUID}`]);
    withDb((h) => {
      const store = createLookupStore(h.sqlite);
      expect(store.isBlocked(BB, BB_OTHER_UUID)).toBe(false);
      expect(store.isBlocked(GH, BB_EXAMPLE_UUID)).toBe(false);
    });
  });

  it('the prefixed form also takes a numeric id of a lookup lane, same as --provider with --id', async () => {
    expect((await run(['lookup', 'block', `${GH.provider}:${OCTOCAT_ID}`, '--reason', 'operator'])).code).toBe(0);
    withDb((h) => expect(createLookupStore(h.sqlite).blocks()).toEqual([{ ...GH, externalId: OCTOCAT_ID, reason: 'operator', createdAt: NOW_ISO }]));
    expect((await run(['lookup', 'unblock', `${GH.provider}:${OCTOCAT_ID}`])).code).toBe(0);
  });

  it('refuses a malformed UUID, an unknown provider, a Bitbucket login and mixing the prefixed form with --id or --provider', async () => {
    for (const argv of [
      ['lookup', 'block', `${BB.provider}:not-a-uuid`],
      ['lookup', 'block', `${BB.provider}:{0f0e0d0c-0b0a-4908-8706-05040302010}`],
      ['lookup', 'block', `${BB.provider}:`],
      ['lookup', 'block', `${GH.provider}:${BB_EXAMPLE_UUID}`],
      ['lookup', 'block', `${GH.provider}:octocat`],
      ['lookup', 'block', `example:${OCTOCAT_ID}`],
      ['lookup', 'block', `${BB.provider}:${BB_EXAMPLE_UUID}`, '--id', OCTOCAT_ID],
      ['lookup', 'block', `${BB.provider}:${BB_EXAMPLE_UUID}`, '--provider', GH.provider],
      ['lookup', 'unblock', `${BB.provider}:not-a-uuid`],
      ['lookup', 'block', '--provider', BB.provider, '--id', BB_EXAMPLE_UUID],
    ]) {
      const r = await run(argv);
      expect(r.code, argv.join(' ')).toBe(64);
      expect(r.stdout, argv.join(' ')).toBe('');
    }
    // A Bitbucket account is never looked up by login (the lane has no public lookup): the error names the UUID form.
    const login = await run(['lookup', 'block', 'octocat', '--provider', BB.provider]);
    expect(login.code).toBe(64);
    expect(login.stderr).toContain(`${BB.provider}:{uuid}`);
    withDb((h) => expect(createLookupStore(h.sqlite).blocks()).toEqual([]));
  });

  it('with ODW_AUDIT=on, audits a Bitbucket block and unblock with the lane and the UUID (without braces) as the target', async () => {
    env['ODW_AUDIT'] = 'on';
    await run(['lookup', 'block', `${BB.provider}:${LOOSE_UUID}`, '--reason', 'operator']);
    await run(['lookup', 'unblock', `${BB.provider}:${BB_EXAMPLE_UUID}`]);
    withDb((h) => {
      const rows = h.sqlite.prepare('SELECT action, target_kind, target_id, outcome, detail_json AS detail FROM audit_events ORDER BY ts, action').all() as {
        detail: string;
      }[];
      const target = BB_EXAMPLE_UUID.slice(1, -1);
      expect(rows).toMatchObject([
        { action: 'lookup.block', target_kind: 'lookup_subject', target_id: target, outcome: 'ok' },
        { action: 'lookup.unblock', target_kind: 'lookup_subject', target_id: target, outcome: 'ok' },
      ]);
      expect(JSON.parse(rows[0]!.detail)).toEqual({ reason: 'operator', provider: BB.provider });
      expect(JSON.parse(rows[1]!.detail)).toEqual({ provider: BB.provider });
    });
  });

  it('lookup list prints the block list (tab-separated), of every lane or of one, and changes nothing', async () => {
    expect(await run(['lookup', 'list'])).toEqual({ code: 0, stdout: 'No blocked accounts.\n', stderr: '' });
    await run(['lookup', 'block', `${BB.provider}:${BB_EXAMPLE_UUID}`, '--reason', 'operator']);
    await run(['lookup', 'block', '--id', OCTOCAT_ID]);
    const all = await run(['lookup', 'list']);
    expect(all.code).toBe(0);
    expect(all.stdout.trimEnd().split('\n')).toEqual([
      `${BB.provider}\t${BB_EXAMPLE_UUID}\toperator\t${NOW_ISO}`,
      `${GH.provider}\t${OCTOCAT_ID}\tsubject_request\t${NOW_ISO}`,
    ]);
    expect((await run(['lookup', 'list', '--provider', BB.provider])).stdout).toBe(`${BB.provider}\t${BB_EXAMPLE_UUID}\toperator\t${NOW_ISO}\n`);
    expect((await run(['lookup', 'list', '--provider', 'example'])).code).toBe(64);
    expect((await run(['lookup', 'list', 'extra'])).code).toBe(64);
    withDb((h) => expect(createLookupStore(h.sqlite).blocks()).toHaveLength(2));
  });

  it('lists the prefixed form and lookup list in the usage text', async () => {
    const usage = (await run(['help'])).stdout;
    expect(usage).toContain('lookup block <login> | --id <id> | <provider>:<id>');
    expect(usage).toContain(`${BB.provider}:{uuid}`);
    expect(usage).toContain('lookup list [--provider <id>]');
  });
});
