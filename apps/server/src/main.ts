import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { defaultWiring, SchemaWaitTimeoutError, startServer, type RunningServer } from './bootstrap.js';
import { ConfigError, loadConfig, type ProcessRole } from './config.js';
import { createLogger, type Logger } from './logger.js';
import { loadLookupConfig, type LookupConfig } from './lookup/config.js';
import { ProviderConfigError } from './providers.js';
import { KeyBootstrapError } from './secrets/index.js';

export { createApp, type AppDeps, type KeyInfo } from './app.js';
export { startServer, type RunningServer } from './bootstrap.js';
export { loadConfig, type SecretEnv, type ServerConfig } from './config.js';

const SHUTDOWN_TIMEOUT_MS = 10_000;
/**
 * Role `worker` (P1.5): running jobs stop at their next page boundary and hand their lease back, which can take a
 * provider request's full timeout. docker/compose.split.yaml gives the container a longer stop_grace_period.
 */
export const WORKER_SHUTDOWN_TIMEOUT_MS = 60_000;

/** How long a graceful stop may take before the process exits anyway. */
export function shutdownTimeoutMs(role: ProcessRole): number {
  return role === 'worker' ? WORKER_SHUTDOWN_TIMEOUT_MS : SHUTDOWN_TIMEOUT_MS;
}

/** Process entry point: parse env, start the server, stop gracefully on SIGINT/SIGTERM. */
export async function main(): Promise<void> {
  let loaded: ReturnType<typeof loadConfig>;
  let lookup: LookupConfig | undefined;
  try {
    loaded = loadConfig();
    // ODW_PUBLIC_LOOKUP=on only: its token and challenge keys (with it off none of them is read).
    if (loaded.config.capabilities.publicLookup && loaded.config.capabilities.processRole !== 'worker') lookup = loadLookupConfig(process.env, loaded.config);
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
    server = await startServer(config, secrets, logger, defaultWiring, lookup !== undefined ? { lookup } : {});
  } catch (err) {
    if (err instanceof ProviderConfigError) {
      // Same shape as a ConfigError: the message names the variable and the provider's reason, never the value.
      logger.fatal({ event: 'provider.config_invalid', provider: err.providerId }, err.message);
      process.stderr.write(`odw: ${err.message}\n`);
    } else if (err instanceof SchemaWaitTimeoutError) {
      logger.fatal({ event: 'worker.schema_wait_timeout' }, err.message);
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

  stopOnSignals(server, logger, shutdownTimeoutMs(config.capabilities.processRole));
}

/**
 * Graceful stop on SIGINT/SIGTERM: close the server (role worker: running jobs hand their lease back at the next page
 * boundary), or exit with code 1 once `timeoutMs` passes.
 */
export function stopOnSignals(server: Pick<RunningServer, 'close'>, logger: Logger, timeoutMs: number): void {
  let stopping = false;
  const stop = (signal: NodeJS.Signals) => {
    if (stopping) return;
    stopping = true;
    logger.info({ event: 'server.stopping', signal }, 'shutting down');
    const timer = setTimeout(() => {
      logger.warn({ event: 'server.stop_timeout' }, 'graceful shutdown timed out; exiting');
      process.exit(1);
    }, timeoutMs);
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
