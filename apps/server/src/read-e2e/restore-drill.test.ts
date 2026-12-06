// Restore drill (report §11.1) on the real server: instance A holds an encrypted provider token and a created
// Wrapped; `odw backup now` writes a backup while A runs. A fresh data directory C with only A's key file is restored
// with `odw restore --yes`: the server boots, the admin signs in, the Wrapped reads back identical and the stored
// credential decrypts with the copied key. Without the key file (directory D) the restored database refuses to boot
// with ODW_KEY_MISSING and its bytes are left as restored. The provider is MSW (no network).
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { PassThrough, Readable } from 'node:stream';
import { openDatabase } from '@odw/db';
import { asConnectionId } from '@odw/domain';
import { setupServer } from 'msw/node';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { startServer, type RunningServer } from '../bootstrap.js';
import { runCli, type CliIo } from '../cli/run.js';
import { loadConfig } from '../config.js';
import { createLogger, type Logger } from '../logger.js';
import { createFakeHub, FAKE_PROVIDER_ID, fakeToken, METHOD } from '../test-support/fixtures/provider.js';
import { httpSend, serverConfig, setupAdminOverHttp, signInOverHttp, tempDir } from '../test-support/lifecycle.js';
import { seedCommit, seedRepo } from '../test-support/seed.js';
import { createTestWiring } from '../test-support/wiring.js';

const hub = createFakeHub();
const msw = setupServer(...hub.handlers);
beforeAll(() => msw.listen({ onUnhandledFrame: 'error' }));
afterAll(() => msw.close());

let tmp: ReturnType<typeof tempDir> | undefined;
const servers: RunningServer[] = [];
afterEach(async () => {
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
});
