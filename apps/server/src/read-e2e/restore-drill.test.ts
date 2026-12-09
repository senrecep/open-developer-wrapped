// Restore drill (report §11.1) on the real server: instance A holds an encrypted provider token and a created
// Wrapped; `odw backup now` writes a backup while A runs. A fresh data directory C with only A's key file is restored
// with `odw restore --yes`: the server boots, the admin signs in, the Wrapped reads back identical and the stored
// credential decrypts with the copied key. Without the key file (directory D) the restored database refuses to boot
// with ODW_KEY_MISSING and its bytes are left as restored. The provider is MSW (no network).
//
// Hosted mode (P6): instance A runs the public lookup with OAuth sign-in and the audit log. A signed-in user claims and
// publishes their lookup report (audit rows, a sealed sign-in token in `account`); after `odw restore` into C with A's
// key file, the claimed report and its public page read back identical with the pre-backup session, the audit table
// still refuses UPDATE and DELETE while new audited actions append, and a refresh with the user's own token works (the
// sealed token unseals with the copied key). A restore into D, whose key file holds a different key, is refused
// naming the account token's key id, and writes nothing.
import { randomBytes } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { PassThrough, Readable } from 'node:stream';
import { openDatabase, setupState } from '@odw/db';
import { asConnectionId } from '@odw/domain';
import { LOOKUP_PROVIDER } from '@odw/provider-github';
import { http, HttpResponse } from 'msw';
import { setupServer } from 'msw/node';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { startServer, type RunningServer } from '../bootstrap.js';
import { runCli, type CliIo } from '../cli/run.js';
import { loadConfig } from '../config.js';
import { createLogger, type Logger } from '../logger.js';
import { loadLookupConfig } from '../lookup/config.js';
import { LOGIN_PROVIDER_IDS, loginProviderEnvName } from '../providers.js';
import { lookupUserBody, OCTOCAT_ID, SYNTHETIC_LOOKUP_TOKEN } from '../test-support/fixtures/lookup.js';
import { oauthProviderHandlers, type FakeOAuthState } from '../test-support/fixtures/oauth-sign-in.js';
import { createFakeHub, FAKE_PROVIDER_ID, fakeToken, METHOD } from '../test-support/fixtures/provider.js';
import { httpSend, jarFrom, serverConfig, setupAdminOverHttp, signInOverHttp, tempDir } from '../test-support/lifecycle.js';
import { seedCommit, seedRepo } from '../test-support/seed.js';
import { createTestWiring } from '../test-support/wiring.js';

const hub = createFakeHub();
const msw = setupServer(...hub.handlers);
beforeAll(() => msw.listen({ onUnhandledFrame: 'error' }));
afterAll(() => msw.close());

let tmp: ReturnType<typeof tempDir> | undefined;
const servers: RunningServer[] = [];
afterEach(async () => {
  msw.resetHandlers();
  for (const s of servers.splice(0)) await s.close();
  tmp?.remove();
  tmp = undefined;
});

function quietLogger(): { logger: Logger; logs: string[] } {
  const logs: string[] = [];
  return { logs, logger: createLogger({ level: 'debug', destination: { write: (s: string) => void logs.push(s) } }) };
}

async function cli(argv: string[], env: NodeJS.ProcessEnv, cwd: string): Promise<{ code: number; stdout: string; stderr: string }> {
  const sink = () => {
    const chunks: string[] = [];
    const stream = new PassThrough();
    stream.on('data', (c: Buffer) => chunks.push(c.toString('utf8')));
    return { stream, text: () => chunks.join('') };
  };
  const out = sink();
  const err = sink();
  const code = await runCli(argv, { stdin: Readable.from([]) as CliIo['stdin'], stdout: out.stream, stderr: err.stream, env, cwd });
  return { code, stdout: out.text(), stderr: err.text() };
}

/** An instance directory: its data dir, key file path and the env the CLI reads. */
function instance(root: string, name: string) {
  const dataDir = join(root, name, 'data');
  const keyFile = join(root, name, 'secrets', 'odw.key');
  return { dataDir, keyFile, dbPath: join(dataDir, 'odw.db'), env: { ODW_DATA_DIR: dataDir, APP_ENCRYPTION_KEY_FILE: keyFile } as NodeJS.ProcessEnv };
}

describe('restore drill (real server)', () => {
  it('restores a backup into a fresh directory with the key file, and refuses to boot without it', async () => {
    tmp = tempDir('odw-restore-drill-');
    const root = tmp.dir;
    const { secrets } = loadConfig({}, '/');
    const A = instance(root, 'a');
    const backups = join(root, 'b');

    // --- instance A: admin, an encrypted token, some history and a created Wrapped ---
    const a = await startServer(serverConfig(A.dataDir, A.keyFile), secrets, quietLogger().logger, createTestWiring());
    servers.push(a);
    const jarA = await setupAdminOverHttp(a.port, A.dataDir);
    const token = fakeToken.fineGrained();
    hub.grant(token, { id: 583231, login: 'octocat' });
    const connected = await httpSend(a.port, 'POST', '/api/connections/token', { cookie: jarA, body: { provider: FAKE_PROVIDER_ID, authMethodId: METHOD.fineGrained, token } });
    expect(connected.status, connected.text).toBe(201);
    const connectionId = (JSON.parse(connected.text) as { connection: { id: string } }).connection.id;
    const repositoryId = seedRepo(a.handle.db, { id: 'repo-drill', connectionId, name: 'drill-repo' });
    for (let i = 0; i < 3; i++) {
      seedCommit(a.handle.db, { connectionId, repositoryId, sha: String(i).repeat(40), at: `2025-0${i + 3}-10T10:00:00.000Z`, authorUserId: '583231' });
    }
    const created = await httpSend(a.port, 'POST', '/api/wrapped', { cookie: jarA, body: { year: 2025 } });
    expect(created.status, created.text).toBe(201);
    const wrappedId = (JSON.parse(created.text) as { id: string }).id;
    const original = await httpSend(a.port, 'GET', `/api/wrapped/${wrappedId}`, { cookie: jarA });
    expect(original.status).toBe(200);

    // --- online backup while A runs ---
    const backup = await cli(['backup', 'now', '--dir', backups], A.env, root);
    expect(backup.code, backup.stderr).toBe(0);
    const [file] = readdirSync(backups).filter((n) => n.endsWith('.db'));
    expect(file).toBeDefined();
    const backupFile = join(backups, file ?? '');
    expect(readFileSync(backupFile).includes(Buffer.from(token, 'utf8'))).toBe(false);
    expect((await cli(['backup', 'verify', backupFile], A.env, root)).code).toBe(0);
    await a.close();
    servers.splice(servers.indexOf(a), 1);

    // --- restore into C with only the key file copied ---
    const C = instance(root, 'c');
    mkdirSync(join(root, 'c', 'secrets'), { recursive: true, mode: 0o700 });
    copyFileSync(A.keyFile, C.keyFile);
    const restored = await cli(['restore', backupFile, '--yes'], C.env, root);
    expect(restored.code, restored.stderr).toBe(0);
    expect(restored.stderr).toBe('');

    const wiringC = createTestWiring();
    const c = await startServer(serverConfig(C.dataDir, C.keyFile), secrets, quietLogger().logger, wiringC);
    servers.push(c);
    const status = await httpSend(c.port, 'GET', '/api/setup/status');
    expect(JSON.parse(status.text)).toMatchObject({ adminExists: true });
    expect(existsSync(join(C.dataDir, 'setup-token'))).toBe(false);
    const jarC = await signInOverHttp(c.port);
    const again = await httpSend(c.port, 'GET', `/api/wrapped/${wrappedId}`, { cookie: jarC });
    expect(again.status).toBe(200);
    expect(JSON.parse(again.text)).toEqual(JSON.parse(original.text));

    const deps = await wiringC.engineDeps()?.providerDeps(asConnectionId(connectionId), new AbortController().signal);
    const creds = await deps?.credentials.get(new AbortController().signal);
    expect(creds?.kind).toBe('token');
    expect(creds?.kind === 'token' ? creds.token.reveal() : undefined).toBe(token);
    await c.close();
    servers.splice(servers.indexOf(c), 1);

    // --- restore into D without the key file: refused before anything is written (P6-A17) ---
    const D = instance(root, 'd');
    const restoredD = await cli(['restore', backupFile, '--yes'], D.env, root);
    expect(restoredD.code).toBe(1);
    expect(restoredD.stderr).toMatch(/refusing to restore: no loaded master key for key ids/);
    expect(restoredD.stderr).not.toContain(token);
    expect(existsSync(D.dbPath)).toBe(false);
    expect(existsSync(`${D.dbPath}.restore-tmp`)).toBe(false);
    expect(existsSync(D.keyFile)).toBe(false);

    // A file copied in by hand (bypassing the checks): the server refuses to boot and leaves the database untouched.
    mkdirSync(dirname(D.dbPath), { recursive: true, mode: 0o700 });
    copyFileSync(backupFile, D.dbPath);
    openDatabase(D.dbPath).close(); // in WAL mode already, as `odw restore` leaves it
    const bytesBefore = readFileSync(D.dbPath);
    const boot = startServer(serverConfig(D.dataDir, D.keyFile), secrets, quietLogger().logger, createTestWiring());
    await expect(boot).rejects.toMatchObject({ code: 'ODW_KEY_MISSING' });
    await expect(boot).rejects.toThrow(/ODW_KEY_MISSING/);
    expect(existsSync(D.keyFile)).toBe(false);
    expect(readFileSync(D.dbPath).equals(bytesBefore)).toBe(true);
    for (const suffix of ['-wal', '-shm']) {
      const p = `${D.dbPath}${suffix}`;
      if (existsSync(p)) expect(readFileSync(p).length, suffix).toBeLessThanOrEqual(suffix === '-wal' ? 0 : 32768);
    }
  });

  it('hosted mode: a claimed report, audit rows and a sealed sign-in token survive the restore; a foreign key is refused', async () => {
    tmp = tempDir('odw-restore-hosted-');
    const root = tmp.dir;
    const [GH] = LOGIN_PROVIDER_IDS;
    // A completed year by the server's own (system) clock: always within the lookup's year range, whatever day the
    // drill runs, and its report no longer changes, so every step reads the same year's copy.
    const YEAR = new Date().getUTCFullYear() - 1;
    const P = LOOKUP_PROVIDER.provider;
    const userToken = `synthetic-oauth-${randomBytes(8).toString('hex')}`;
    const oauth: FakeOAuthState = { identity: { id: Number(OCTOCAT_ID), login: 'octocat', email: null, accessToken: userToken }, tokenRequests: [] };
    const graphqlAuth: string[] = [];
    msw.use(
      http.post(new URL('/graphql', LOOKUP_PROVIDER.instance).href, ({ request }) => {
        graphqlAuth.push(request.headers.get('authorization') ?? '');
        return new HttpResponse(lookupUserBody(), { status: 200, headers: { 'content-type': 'application/json' } });
      }),
      ...oauthProviderHandlers(oauth),
    );
    const hosted: Record<string, string> = {
      ODW_PUBLIC_LOOKUP: 'on',
      ODW_PUBLIC_SIGNUP: 'on',
      ODW_TURNSTILE: 'off',
      ODW_GITHUB_LOOKUP_TOKEN: SYNTHETIC_LOOKUP_TOKEN,
      [loginProviderEnvName(GH, 'LOGIN_CLIENT_ID')]: 'example-login-client-id',
      [loginProviderEnvName(GH, 'LOGIN_CLIENT_SECRET')]: 'example-login-client-secret',
    };
    const bootHosted = async (dataDir: string, keyFile: string) => {
      const config = serverConfig(dataDir, keyFile, hosted);
      const env = { ODW_DATA_DIR: dataDir, APP_ENCRYPTION_KEY_FILE: keyFile, ...hosted };
      const { secrets } = loadConfig(env, '/');
      const server = await startServer(config, secrets, quietLogger().logger, createTestWiring(), { lookup: loadLookupConfig(env, config) });
      servers.push(server);
      return server;
    };
    const auditCount = (s: RunningServer) => (s.handle.sqlite.prepare('SELECT count(*) AS n FROM audit_events').get() as { n: number }).n;

    // --- instance A: owner, a public lookup, an OAuth user who claims and publishes their report ---
    const A = instance(root, 'a');
    const a = await bootHosted(A.dataDir, A.keyFile);
    await setupAdminOverHttp(a.port, A.dataDir);
    setupState.complete(a.handle.db, 'UTC');
    expect((await httpSend(a.port, 'GET', `/api/lookup/${P}/octocat?year=${YEAR}`)).status).toBe(200);
    const start = await httpSend(a.port, 'POST', '/api/auth/sign-in/social', { body: { provider: GH, callbackURL: '/me', errorCallbackURL: '/login' } });
    expect(start.status, start.text).toBe(200);
    const state = new URL((JSON.parse(start.text) as { url: string }).url).searchParams.get('state') ?? '';
    const callback = await httpSend(a.port, 'GET', `/api/auth/callback/${GH}?code=c&state=${encodeURIComponent(state)}`, { cookie: jarFrom(start.setCookies) });
    expect(callback.status, callback.text).toBe(302);
    const userJar = jarFrom(callback.setCookies);
    const claimed = await httpSend(a.port, 'POST', '/api/me/claim', { cookie: userJar, body: {} });
    expect(JSON.parse(claimed.text)).toEqual({ claimed: true, copied: 1 });
    const published = await httpSend(a.port, 'POST', `/api/me/report/${YEAR}/publish`, { cookie: userJar, body: {} });
    expect(published.status, published.text).toBe(200);
    const { slug } = JSON.parse(published.text) as { slug: string };
    const reportA = await httpSend(a.port, 'GET', `/api/me/report/${YEAR}`, { cookie: userJar });
    const pageA = await httpSend(a.port, 'GET', `/api/u/${slug}`);
    expect(reportA.status).toBe(200);
    expect(pageA.status).toBe(200);
    const actionsA = (a.handle.sqlite.prepare('SELECT action FROM audit_events').all() as Array<{ action: string }>).map((r) => r.action);
    expect(actionsA).toEqual(expect.arrayContaining(['lookup.claim', 'lookup.publish']));
    const auditA = auditCount(a);
    // The sign-in token is stored sealed: no provider credential, so the account envelope is the backup's only key id.
    const sealed = (a.handle.sqlite.prepare('SELECT access_token AS t FROM account WHERE provider_id = ?').get(GH) as { t: string }).t;
    expect(sealed).toMatch(/^odw\$v1\$[^$]+\$/);
    expect(sealed).not.toContain(userToken);
    const keyIdA = sealed.split('$')[2] ?? '';
    expect((a.handle.sqlite.prepare('SELECT count(*) AS n FROM provider_credential').get() as { n: number }).n).toBe(0);

    // --- online backup while A runs ---
    const backups = join(root, 'b');
    const backup = await cli(['backup', 'now', '--dir', backups], A.env, root);
    expect(backup.code, backup.stderr).toBe(0);
    const [file] = readdirSync(backups).filter((n) => n.endsWith('.db'));
    const backupFile = join(backups, file ?? '');
    const bytes = readFileSync(backupFile);
    for (const secret of [userToken, SYNTHETIC_LOOKUP_TOKEN]) expect(bytes.includes(Buffer.from(secret, 'utf8'))).toBe(false);
    const verified = await cli(['backup', 'verify', backupFile], A.env, root);
    expect(verified.code, verified.stderr).toBe(0);
    expect(verified.stdout).toContain(`credential key ids: ${keyIdA}`);
    await a.close();
    servers.splice(servers.indexOf(a), 1);

    // --- restore into C with A's key file ---
    const C = instance(root, 'c');
    mkdirSync(join(root, 'c', 'secrets'), { recursive: true, mode: 0o700 });
    copyFileSync(A.keyFile, C.keyFile);
    const restored = await cli(['restore', backupFile, '--yes'], C.env, root);
    expect(restored.code, restored.stderr).toBe(0);
    const c = await bootHosted(C.dataDir, C.keyFile);

    // The claimed report and its public page read back identical, with the session from before the backup.
    const reportC = await httpSend(c.port, 'GET', `/api/me/report/${YEAR}`, { cookie: userJar });
    expect(reportC.status).toBe(200);
    expect(JSON.parse(reportC.text)).toEqual(JSON.parse(reportA.text));
    const pageC = await httpSend(c.port, 'GET', `/api/u/${slug}`);
    expect(pageC.status).toBe(200);
    expect(JSON.parse(pageC.text)).toEqual(JSON.parse(pageA.text));

    // The audit rows came back and the append-only triggers are still in force.
    expect(auditCount(c)).toBe(auditA);
    expect(() => c.handle.sqlite.prepare("UPDATE audit_events SET action = 'lookup.unclaim'").run()).toThrow(/append-only/);
    expect(() => c.handle.sqlite.prepare('DELETE FROM audit_events').run()).toThrow(/append-only/);
    expect(auditCount(c)).toBe(auditA);

    // A refresh reads the sealed sign-in token with the copied key: the provider sees the user's own token.
    graphqlAuth.length = 0;
    const refreshed = await httpSend(c.port, 'POST', `/api/me/report/${YEAR}/refresh`, { cookie: userJar, body: {} });
    expect(refreshed.status, refreshed.text).toBe(200);
    expect(graphqlAuth).toEqual([`Bearer ${userToken}`]);
    expect(refreshed.text).not.toContain(userToken);
    // New audited actions still append.
    expect(auditCount(c)).toBeGreaterThan(auditA);
    await c.close();
    servers.splice(servers.indexOf(c), 1);

    // --- restore into D, whose key file holds another key: refused, naming A's key id, nothing written ---
    const D = instance(root, 'd');
    mkdirSync(join(root, 'd', 'secrets'), { recursive: true, mode: 0o700 });
    writeFileSync(D.keyFile, `${randomBytes(32).toString('base64')}\n`, { mode: 0o600 });
    const refused = await cli(['restore', backupFile, '--yes'], D.env, root);
    expect(refused.code).toBe(1);
    expect(refused.stderr).toMatch(/refusing to restore: no loaded master key for key ids/);
    expect(refused.stderr).toContain(keyIdA);
    expect(refused.stderr).not.toContain(userToken);
    expect(existsSync(D.dbPath)).toBe(false);
    expect(existsSync(`${D.dbPath}.restore-tmp`)).toBe(false);
  });
});
