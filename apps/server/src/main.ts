import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { startServer, type RunningServer } from './bootstrap.js';
import { ConfigError, loadConfig } from './config.js';
import { createLogger } from './logger.js';
import { ProviderConfigError } from './providers.js';
import { KeyBootstrapError } from './secrets/index.js';

export { createApp, type AppDeps, type KeyInfo } from './app.js';
export { startServer, type RunningServer } from './bootstrap.js';
export { loadConfig, type SecretEnv, type ServerConfig } from './config.js';

const SHUTDOWN_TIMEOUT_MS = 10_000;

/** Process entry point: parse env, start the server, stop gracefully on SIGINT/SIGTERM. */
export async function main(): Promise<void> {
  let loaded: ReturnType<typeof loadConfig>;
  try {
    loaded = loadConfig();
  } catch (err) {
    process.stderr.write(`odw: ${err instanceof ConfigError ? err.message : 'invalid configuration'}\n`);
    process.exitCode = 1;
    return;
  }
  const { config, secrets, warnings } = loaded;
  const logger = createLogger({ level: config.logLevel });
  for (const w of warnings) logger.warn({ event: 'config.warning' }, w);

  let server: RunningServer;
  try {
    server = await startServer(config, secrets, logger);
  } catch (err) {
    if (err instanceof ProviderConfigError) {
      // Same shape as a ConfigError: the message names the variable and the provider's reason, never the value.
      logger.fatal({ event: 'provider.config_invalid', provider: err.providerId }, err.message);
      process.stderr.write(`odw: ${err.message}\n`);
    } else if (err instanceof KeyBootstrapError) {
      // Operator-facing message: keyIds and paths only.
      logger.fatal({ event: 'key.bootstrap_failed', code: err.code }, err.message);
      process.stderr.write(`${err.message}\n`);
    } else {
      logger.fatal({ err, event: 'startup_failed' }, 'startup failed');
    }
    process.exitCode = 1;
    return;
  }

  let stopping = false;
  const stop = (signal: NodeJS.Signals) => {
    if (stopping) return;
    stopping = true;
    logger.info({ event: 'server.stopping', signal }, 'shutting down');
    const timer = setTimeout(() => {
      logger.warn({ event: 'server.stop_timeout' }, 'graceful shutdown timed out; exiting');
      process.exit(1);
    }, SHUTDOWN_TIMEOUT_MS);
    timer.unref();
    void server.close().then(() => {
      logger.info({ event: 'server.stopped' }, 'stopped');
      process.exitCode = 0;
    });
  };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
}

function isEntryPoint(): boolean {
  const argv1 = process.argv[1];
  if (argv1 === undefined) return false;
  try {
    return realpathSync(argv1) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isEntryPoint()) void main();
