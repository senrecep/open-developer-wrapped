import type { AddressInfo } from 'node:net';
import { serve, type ServerType } from '@hono/node-server';
import { credentials, openDatabase, runMigrations, users, type DatabaseHandle } from '@odw/db';
import { createApp } from './app.js';
import { createAuth } from './auth.js';
import type { SecretEnv, ServerConfig } from './config.js';
import type { Logger } from './logger.js';
import { bootstrapKeys, deriveSessionSecret } from './secrets/index.js';
import { removeIfExists, SetupToken } from './setup-token.js';

export interface RunningServer {
  /** Actual listening port (useful with PORT=0). */
  port: number;
  handle: DatabaseHandle;
  /** Stops accepting connections, waits for in-flight requests, closes the DB. Idempotent. */
  close(): Promise<void>;
}

/**
 * Startup sequence (report §11.3, §13.1): open DB -> migrate -> key bootstrap (may throw KeyBootstrapError before
 * anything is served) -> setup token when no admin exists -> Better Auth -> Hono -> listen.
 */
export async function startServer(config: ServerConfig, secrets: SecretEnv, logger: Logger): Promise<RunningServer> {
  const handle = openDatabase(config.databasePath);
  try {
    runMigrations(handle.db);

    const keys = bootstrapKeys({
      keyFile: config.keyFile,
      envKey: secrets.appEncryptionKey,
      storedKeyIds: credentials.listDistinctKeyIds(handle.db),
    });
    for (const w of keys.warnings) logger.warn({ event: 'key.warning' }, w);
    logger.info(
      { event: keys.generated ? 'key.generated' : 'key.loaded', keyId: keys.active.keyId, source: keys.source, path: keys.path },
      keys.generated ? 'generated a new master key; back up the key file now' : 'master key loaded',
    );

    let sessionSecret = secrets.sessionSecret;
    if (sessionSecret !== undefined && sessionSecret.length < 32) throw new Error('SESSION_SECRET must be at least 32 characters');
    sessionSecret ??= deriveSessionSecret(keys.active);

    const setupToken = new SetupToken(config.setupTokenPath);
    if (users.countAll(handle.db) === 0) {
      const expiresAt = setupToken.issue();
      logger.warn(
        { event: 'setup.token_issued', path: config.setupTokenPath, expiresAt: expiresAt.toISOString() },
        'no admin account yet: the one-time setup token was written to the setup-token file in the data directory (valid 30 minutes; restart to issue a new one)',
      );
    } else if (removeIfExists(config.setupTokenPath)) {
      logger.info({ event: 'setup.token_removed' }, 'removed a stale setup token file');
    }

    const auth = createAuth({ db: handle.db, publicOrigin: config.publicOrigin, secret: sessionSecret, logger });
    const app = createApp({
      config,
      handle,
      auth,
      keyInfo: { keyId: keys.active.keyId, source: keys.source, path: keys.path },
      setupToken,
      logger,
    });

    const server = await listen(app.fetch, config.port);
    const port = (server.address() as AddressInfo).port;
    logger.info({ event: 'server.listening', port, publicOrigin: config.publicOrigin }, 'ODW server listening');

    let closing: Promise<void> | undefined;
    return {
      port,
      handle,
      close() {
        closing ??= new Promise<void>((resolve) => {
          server.close(() => {
            handle.close();
            resolve();
          });
          // Keep-alive sockets would hold close() open; idle ones are closed now, busy ones after their response.
          (server as { closeIdleConnections?: () => void }).closeIdleConnections?.();
        });
        return closing;
      },
    };
  } catch (err) {
    handle.close();
    throw err;
  }
}

function listen(fetch: (req: Request, env: unknown) => Response | Promise<Response>, port: number): Promise<ServerType> {
  return new Promise((resolve, reject) => {
    const server = serve({ fetch, port }, () => resolve(server));
    server.once('error', reject);
  });
}
