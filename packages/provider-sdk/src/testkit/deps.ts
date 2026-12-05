// ProviderDeps for adapter tests: the real fetch client and guard (requests are answered by MSW), the real governor,
// a fake clock and in-memory credentials and logger. Never resolves DNS and never reads the wall clock.
import { ProviderFailure } from '../errors.js';
import { createRateGovernor } from '../governor.js';
import { createFetchHttpClient } from '../http/fetch-client.js';
import { createGuardedHttpClient } from '../http/guard.js';
import type { ProviderManifest } from '../contract.js';
import type { Clock, CredentialHandle, Credentials, HttpClient, HttpRequest, LogFields, ProviderDeps, RedactingLogger } from '../infra.js';
import { createFakeClock } from './clock.js';
import type { ConnectionId } from '@odw/domain';

export interface LogEntry {
  level: 'debug' | 'info' | 'warn' | 'error';
  fields: LogFields;
  msg: string;
}

export interface TestDepsHooks {
  /** Called for every request (recorded copy) before the guard and the network; may throw or abort. */
  beforeSend?: (req: HttpRequest) => void;
}

export type TestDeps = ProviderDeps & {
  /** Every request sent through `http` or `authHttp`, in order, recorded before the guard (credential headers masked). */
  requests: HttpRequest[];
  logs: LogEntry[];
  hooks: TestDepsHooks;
};

export interface TestDepsOptions {
  manifest: ProviderManifest;
  /** Connection base URL; parsed only (no DNS validation in tests). */
  baseUrl: string;
  credentials: Credentials;
  graphqlDocuments?: Readonly<Record<string, string>>;
  /** Default: an auto-advancing fake clock at 2026-06-01T00:00:00.000Z. */
  clock?: Clock;
  userAgent?: string;
}

const MASKED_HEADERS = new Set(['authorization', 'private-token', 'cookie', 'x-api-key']);

function recorded(req: HttpRequest): HttpRequest {
  const headers: Record<string, string> = {};
  for (const [k, v] of Object.entries(req.headers)) headers[k] = MASKED_HEADERS.has(k.toLowerCase()) ? '[masked]' : v;
  const copy: HttpRequest = { method: req.method, url: new URL(req.url.href), headers };
  if (req.body !== undefined) copy.body = req.body;
  return copy;
}

function createLogger(sink: LogEntry[], bindings: LogFields): RedactingLogger {
  const log =
    (level: LogEntry['level']) =>
    (fields: LogFields, msg: string): void => {
      sink.push({ level, fields: { ...bindings, ...fields }, msg });
    };
  return {
    debug: log('debug'),
    info: log('info'),
    warn: log('warn'),
    error: log('error'),
    child: (more) => createLogger(sink, { ...bindings, ...more }),
  };
}

function createCredentialHandle(creds: Credentials): CredentialHandle {
  return {
    connectionId: 'test-connection' as ConnectionId,
    get: async () => creds,
    refresh: async () => {
      if (creds.kind === 'oauth' && creds.tokens.refreshToken !== undefined) return creds;
      throw new ProviderFailure({ kind: 'AuthExpired', refreshable: false });
    },
  };
}

/**
 * Builds ProviderDeps whose `http` is guarded for 'read' + 'graphql_read' and `authHttp` for 'token' + 'revoke', both
 * over the real fetch client (so MSW answers), with the governor seeded from `manifest.rateBuckets`.
 */
export function createTestDeps(o: TestDepsOptions): TestDeps {
  const clock = o.clock ?? createFakeClock(undefined, { autoAdvance: true });
  const baseUrl = new URL(o.baseUrl);
  const requests: HttpRequest[] = [];
  const logs: LogEntry[] = [];
  const hooks: TestDepsHooks = {};
  const transport = createFetchHttpClient({ clock, userAgent: o.userAgent ?? 'odw-testkit' });
  const policy = { manifest: o.manifest, baseUrl, ...(o.graphqlDocuments === undefined ? {} : { graphqlDocuments: o.graphqlDocuments }) };
  const recording = (inner: HttpClient): HttpClient => ({
    send(req, signal) {
      const copy = recorded(req);
      requests.push(copy);
      hooks.beforeSend?.(copy);
      return inner.send(req, signal);
    },
  });
  return {
    http: recording(createGuardedHttpClient({ ...policy, categories: ['read', 'graphql_read'], inner: transport })),
    authHttp: recording(createGuardedHttpClient({ ...policy, categories: ['token', 'revoke'], inner: transport })),
    governor: createRateGovernor({ clock, seeds: o.manifest.rateBuckets }),
    credentials: createCredentialHandle(o.credentials),
    clock,
    logger: createLogger(logs, {}),
    baseUrl: o.baseUrl,
    requests,
    logs,
    hooks,
  };
}
