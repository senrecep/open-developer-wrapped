// `odw lookup block|unblock --provider <id>`: the opt-out of the gitlab.com lane (P3). Account ids are numbers of one
// provider only: blocking a GitLab id never touches the GitHub account with the same number, and the reverse.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough, Readable } from 'node:stream';
import { createLookupStore, openDatabase, runMigrations, type DatabaseHandle, type LookupSubjectKey } from '@odw/db';
import { LOOKUP_PROVIDER as GITHUB } from '@odw/provider-github';
import { LOOKUP_PROVIDER as GITLAB } from '@odw/provider-gitlab';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { OCTOCAT_ID } from '../test-support/fixtures/lookup.js';
import { runCli, type CliIo } from './run.js';

const NOW = new Date('2026-06-01T00:00:00.000Z');
let dir: string;
let env: NodeJS.ProcessEnv;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'odw-cli-lookup-gl-'));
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
  const code = await runCli(argv, { stdin: Readable.from([]) as CliIo['stdin'], stdout: out.stream, stderr: err.stream, env, cwd: dir, now: () => NOW });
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

/** The same login and the same numeric id at both providers: two different accounts. */
function seed(h: DatabaseHandle, key: LookupSubjectKey): void {
  const store = createLookupStore(h.sqlite);
  store.putLogin({ ...key, login: 'octocat', kind: 'user', externalId: OCTOCAT_ID, resolvedAt: iso(0), expiresAt: iso(3600_000) });
  store.putSnapshot({
    ...key,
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

const rows = (h: DatabaseHandle, table: string) => h.sqlite.prepare(`SELECT provider, external_id AS id FROM ${table} ORDER BY provider`).all();

describe('odw lookup block / unblock --provider', () => {
  beforeEach(() =>
    withDb((h) => {
      seed(h, GITHUB);
      seed(h, GITLAB);
    }),
  );

  it('blocks the GitLab account by login and leaves the GitHub account with the same login and id alone', async () => {
    const res = await run(['lookup', 'block', 'OctoCat', '--provider', GITLAB.provider]);
    expect(res).toMatchObject({ code: 0, stderr: '' });
    expect(res.stdout).toContain(`Blocked account ${OCTOCAT_ID}`);
    withDb((h) => {
      expect(rows(h, 'lookup_block')).toEqual([{ provider: GITLAB.provider, id: OCTOCAT_ID }]);
      expect(rows(h, 'lookup_snapshot')).toEqual([{ provider: GITHUB.provider, id: OCTOCAT_ID }]);
      expect(rows(h, 'lookup_login')).toEqual([{ provider: GITHUB.provider, id: OCTOCAT_ID }]);
    });
    // The default lane is unchanged: without --provider, the GitHub account is the one blocked.
    expect((await run(['lookup', 'block', '--id', OCTOCAT_ID])).code).toBe(0);
    withDb((h) => expect(rows(h, 'lookup_block')).toEqual([{ provider: GITHUB.provider, id: OCTOCAT_ID }, { provider: GITLAB.provider, id: OCTOCAT_ID }]));
    expect((await run(['lookup', 'unblock', '--id', OCTOCAT_ID, '--provider', GITLAB.provider])).stdout).toContain(`Unblocked account ${OCTOCAT_ID}`);
    withDb((h) => expect(rows(h, 'lookup_block')).toEqual([{ provider: GITHUB.provider, id: OCTOCAT_ID }]));
  });

  it('validates the login with the provider own rules and refuses an unknown provider', async () => {
    // A dot is valid in a GitLab username, not in a GitHub login.
    expect((await run(['lookup', 'block', 'example.user'])).code).toBe(64);
    expect((await run(['lookup', 'block', 'example.user', '--provider', GITLAB.provider])).code).toBe(1);
    for (const p of ['nope', '', 'GITLAB']) expect((await run(['lookup', 'block', '--id', '1', '--provider', p])).code, p).toBe(64);
    withDb((h) => expect(rows(h, 'lookup_block')).toEqual([]));
  });

  it('with ODW_AUDIT=on, names the lane in the audit detail (the default lane rows stay as before)', async () => {
    env['ODW_AUDIT'] = 'on';
    await run(['lookup', 'block', '--id', OCTOCAT_ID, '--provider', GITLAB.provider]);
    await run(['lookup', 'unblock', '--id', OCTOCAT_ID, '--provider', GITLAB.provider]);
    await run(['lookup', 'block', '--id', OCTOCAT_ID]);
    withDb((h) => {
      const audit = h.sqlite.prepare('SELECT action, target_id AS id, detail_json AS detail FROM audit_events ORDER BY rowid').all() as { action: string; id: string; detail: string | null }[];
      expect(audit.map((r) => [r.action, r.id, r.detail === null ? null : JSON.parse(r.detail)])).toEqual([
        ['lookup.block', OCTOCAT_ID, { reason: 'subject_request', provider: GITLAB.provider }],
        ['lookup.unblock', OCTOCAT_ID, { provider: GITLAB.provider }],
        ['lookup.block', OCTOCAT_ID, { reason: 'subject_request' }],
      ]);
    });
  });

  it('documents --provider in the usage text', async () => {
    const help = (await run(['help'])).stdout;
    expect(help).toContain('[--provider <id>]');
    expect(help).toContain(GITLAB.provider);
  });
});
