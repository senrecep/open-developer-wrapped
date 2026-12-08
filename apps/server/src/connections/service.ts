// The connections module (report §11.2, §11.3): connect with a pasted token, the OAuth device and web flows,
// disconnect, and the JSON views the HTTP layer returns. Device codes, OAuth states and PKCE verifiers live only in
// the memory maps below; none of them, and no token, ever appears in a returned value.
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { asConnectionId, type ProviderId } from '@odw/domain';
import {
  isProviderFailure,
  type AuthMethodDescriptor,
  type AuthStrategy,
  type Clock,
  type Credentials,
  type ProviderAdapter,
  type ProviderFactory,
  type ProviderRegistry,
  type RedactingLogger,
  type RevokeResult,
  type Secret,
  type TokenSet,
} from '@odw/provider-sdk';
import type { CapabilityOptIn, CapabilityState, ResolvedCapabilities } from '@odw/domain';
import type { CoverageReport, RunView } from '@odw/sync';
import { z } from 'zod';
import { inMemoryCredentials, REFRESH_SKEW_MS, type ConnectionCredentials } from './credential-source.js';
import type { ProviderDepsFactory, ProviderTarget } from './deps-factory.js';
import { findInstance, instanceLabelOf, listInstances, type ProviderInstance } from './instances.js';
import {
  ConnectionError,
  DuplicateConnection,
  type ConnectionRecord,
  type ConnectionStore,
  type DisconnectMode,
  type NewConnection as NewConnectionFields,
  type OptInStore,
  type SyncEnginePort,
} from './ports.js';
import { createSecret } from './secret.js';
import type { AuditLog } from '../audit/audit-log.js';

export const DEVICE_FLOW_TTL_MS = 15 * 60 * 1000;
export const WEB_FLOW_TTL_MS = 10 * 60 * 1000;
export const OAUTH_CALLBACK_PATH = '/api/connections/oauth/callback';
/** Runs considered per connection when building its view (the active run and the latest finished one). */
const VIEW_RUN_LIMIT = 10;

/** Which OAuth client values are configured per provider (the values themselves stay in the provider factory). */
export type ProviderClients = Readonly<Record<string, { clientId: boolean; clientSecret: boolean }>>;

export interface AuthMethodView {
  id: string;
  kind: 'oauth' | 'token';
  flows?: Array<'web' | 'device'>;
  access: 'read_only' | 'read_write';
  coverage: 'single_owner' | 'all_accessible' | 'installations';
  createUrl?: string;
  requiredScopes: string[];
  available: boolean;
  /** Token methods only: the provider's name for the credential, the extra fields the connect form asks for, and
   * whether the provider requires the token to expire. */
  tokenLabel?: string;
  extraFields?: TokenExtraField[];
  expiry?: 'mandatory' | 'optional' | 'none';
}

export type TokenExtraField = 'email' | 'username' | 'resourceOwner';

export interface ProviderView {
  id: string;
  displayName: string;
  /** The primary instance's methods (the same as `instances[0].authMethods` when it is listed). */
  authMethods: AuthMethodView[];
  /**
   * Every instance of the provider this server serves, primary first (P8-A31). One entry unless the operator listed
   * extra instances in ODW_<ID>_EXTRA_BASE_URLS; an extra instance offers token methods only.
   */
  instances: InstanceView[];
}

export interface InstanceView {
  /** The instance root stored on its connections; send it as `instanceBaseUrl` to connect to this instance. */
  baseUrl: string;
  /** Host (and path) to show, e.g. `github.com` or `ghe.example.com`. */
  label: string;
  primary: boolean;
  authMethods: AuthMethodView[];
}

export interface ConnectionView {
  id: string;
  provider: string;
  login: string;
  /** The instance root the connection was created against (never contains credentials). */
  instanceBaseUrl: string;
  /** The configured instance's label, or the stored root's host when that instance is no longer configured. */
  instanceLabel: string;
  /** The user's name for the connection (PATCH /api/connections/:id), or null. */
  label: string | null;
  authMethodId: string;
  status: ConnectionRecord['status'];
  writeCapable: boolean;
  scopes: string[];
  tokenExpiresAt: string | null;
  createdAt: string;
  lastRun: RunView | null;
  activeRun: RunView | null;
  /** The capabilities sync resolved for this connection on its last discover; null before the first one. */
  capabilities: ResolvedCapabilities | null;
  /** The account or organization the credential was issued for, when the user named one on connect; else null. */
  resourceOwner: string | null;
}

/** One opt-in capability of a connection with its cost preview (S4). */
export interface OptInView {
  capability: string;
  enabled: boolean;
  /** Items the opt-in would fetch now (e.g. attributed non-merge commits without line stats). */
  pendingItems: number;
  requestsPerItem: number;
  requestsPerHour: number;
  /** `ceil(pendingItems * requestsPerItem / requestsPerHour * 10) / 10`: hours of API budget, one decimal, rounded up. */
  estimatedHours: number;
}

export interface DeviceStartView {
  flowId: string;
  userCode: string;
  verificationUri: string;
  expiresAt: string;
  intervalSec: number;
}

export type DevicePollView = { status: 'pending' | 'slow_down' | 'expired' | 'denied' } | { status: 'complete'; connection: ConnectionView };

/**
 * Outcome of the provider-side revocation on disconnect: the SDK's RevokeResult, `skipped_instance_changed` when
 * the connection was created against another instance than the configured one, so no revoke request was sent
 * (P7-SEC-1), or `no_credentials` when no credential was stored (a refused refresh or `odw credentials purge`
 * deleted it), so there was nothing to revoke with, whatever the provider supports. Only the server reports these;
 * the provider contract is unchanged.
 */
export type DisconnectRevoke = RevokeResult | 'skipped_instance_changed' | 'no_credentials';

export interface DisconnectView {
  revoke: DisconnectRevoke;
  dataDeleted: boolean;
  /**
   * The instance root URL stored on the connection when it was created (for example `https://gitlab.example.com`, or
   * the provider's cloud default such as `https://api.github.com`), so the web app can link manual revocation on
   * self-managed instances. Never contains credentials (config and the SDK refuse URLs with userinfo).
   */
  instanceBaseUrl: string;
  /**
   * Present only when the WAL checkpoint after the delete stayed blocked by another reader: the deleted rows are gone
   * from queries, but their old pages may remain on disk until a later checkpoint (next delete, daily maintenance or a
   * restart).
   */
  walCheckpoint?: 'pending';
}

export interface ConnectionsServiceOptions {
  registry: ProviderRegistry;
  factory: ProviderDepsFactory;
  credentials: ConnectionCredentials;
  connections: ConnectionStore;
  optIns: OptInStore;
  engine: SyncEnginePort;
  clients: ProviderClients;
  /** ODW_PUBLIC_URL origin: the OAuth redirect URI is built from it. */
  publicOrigin: string;
  clock: Clock;
  logger: RedactingLogger;
  /**
   * True when the connection was created against another provider instance than the configured one (providers.ts
   * connectionInstanceChanged). Disconnect then sends no revoke request: the configured host never issued the
   * credentials. Absent: never.
   */
  instanceChanged?: (conn: ConnectionRecord) => boolean;
  /**
   * Audit log (plan §11): connect and disconnect write their `started` row before they change anything, and throw
   * AuditUnavailableError (answered 503) when it cannot be written. Absent: not recorded (unit tests).
   */
  audit?: AuditLog;
}

export interface ConnectionsService {
  listProviders(): ProviderView[];
  list(): ConnectionView[];
  get(id: string): ConnectionView;
  connectWithToken(body: unknown, signal: AbortSignal): Promise<ConnectionView>;
  startDevice(body: unknown, userId: string, signal: AbortSignal): Promise<DeviceStartView>;
  pollDevice(body: unknown, userId: string, signal: AbortSignal): Promise<DevicePollView>;
  /** The provider authorization URL to redirect the browser to. */
  startWeb(provider: string, authMethodId: string | undefined, userId: string, signal: AbortSignal, instanceBaseUrl?: string): Promise<URL>;
  completeWeb(p: { code?: string | undefined; state?: string | undefined; error?: string | undefined }, userId: string, signal: AbortSignal): Promise<ConnectionView>;
  disconnect(id: string, mode: DisconnectMode, signal: AbortSignal): Promise<DisconnectView>;
  requestSync(id: string): { runId: string; deduped: boolean };
  coverage(id: string): CoverageReport;
  /** The connection's opt-in capabilities (only those whose stored capability state declares `optIn`). */
  listOptIns(id: string): OptInView[];
  /** Turns one opt-in on or off; turning it on queues a sync of the connection. */
  setOptIn(id: string, capability: string, body: unknown): OptInView;
  /** Names the connection (`{ label: string }`, 1-64 characters) or clears its name (`{ label: null }`). */
  rename(id: string, body: unknown): ConnectionView;
  /**
   * Drops every pending device and web flow (shutdown, delete everything) and starts a new wipe epoch: a connect still waiting on its provider when
   * "Delete everything" runs fails with 409 `instance_reset` instead of storing a connection after the wipe.
   */
  clearFlows(): void;
  /** The ODW_PUBLIC_URL origin the OAuth redirect URI is built from (routes compare request origins against it). */
  readonly publicOrigin?: string;
}

const idSchema = z.string().min(1).max(64).regex(/^[A-Za-z0-9_.-]+$/);
/** An instance root as listed by GET /api/providers; matched against the configured instances, never fetched as is. */
const instanceSchema = z.string().min(1).max(2048);
const tokenBodySchema = z.object({
  provider: idSchema,
  authMethodId: idSchema,
  instanceBaseUrl: instanceSchema.optional(),
  token: z.string().trim().min(1).max(4096),
  acknowledgeWriteScope: z.boolean().optional(),
  username: z.string().trim().min(1).max(254).optional(),
  email: z.string().trim().max(254).pipe(z.email()).optional(),
  // Syntax is the provider's to check (it knows its account name rules); this only bounds the value.
  resourceOwner: z.string().trim().min(1).max(100).optional(),
  /**
   * The user's answer to a 409 from an earlier attempt: `replace` renews the credential of the live connection with
   * the same key (`would_replace`) or of the connection under the earlier key (`legacy_owner_choice`); `add` keeps
   * that earlier connection and creates a new one.
   */
  confirm: z.enum(['replace', 'add']).optional(),
});
const EXTRA_FIELDS: readonly TokenExtraField[] = ['username', 'email', 'resourceOwner'];
const deviceStartSchema = z.object({ provider: idSchema, authMethodId: idSchema, instanceBaseUrl: instanceSchema.optional() });
/** Longest connection name. */
export const MAX_CONNECTION_LABEL_LENGTH = 64;
// Trimmed, 1-64 characters, no control characters (C0, DEL, C1) and no line or paragraph separators.
const labelSchema = z
  .string()
  .trim()
  .min(1)
  .max(MAX_CONNECTION_LABEL_LENGTH)
  .refine((v) => !/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/.test(v));
const renameBodySchema = z.object({ label: labelSchema.nullable() }).strict();
const devicePollSchema = z.object({ flowId: z.string().min(1).max(128) });
const optInBodySchema = z.object({ enabled: z.boolean() });

/** Cost model of a stored capability state, when it declares a usable one (positive, finite rates). */
function optInOf(caps: ResolvedCapabilities | null, capability: string): CapabilityOptIn | undefined {
  if (caps === null || !Object.hasOwn(caps.states, capability)) return undefined;
  const optIn = (caps.states as Record<string, CapabilityState | undefined>)[capability]?.optIn;
  if (optIn === undefined || optIn === null || typeof optIn !== 'object') return undefined;
  const ok = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n) && n > 0;
  return ok(optIn.requestsPerItem) && ok(optIn.requestsPerHour) ? optIn : undefined;
}

export function estimatedHours(pendingItems: number, requestsPerItem: number, requestsPerHour: number): number {
  return Math.ceil(((pendingItems * requestsPerItem) / requestsPerHour) * 10) / 10;
}

const KNOWN_CHECK_CODES = new Set([
  'auth_expired',
  'missing_scope',
  'forbidden_scope_present',
  'pending_approval',
  'instance_version_too_old',
  'unknown_resource_owner',
]);

/** Statuses a same-key connect re-authorizes without asking: the connection has no usable credential. */
const REPAIR_STATUSES: ReadonlySet<ConnectionRecord['status']> = new Set(['needs_reauth', 'disabled']);

const invalidBody = () => new ConnectionError(400, 'invalid_body');
const unknownInstance = () => new ConnectionError(400, 'unknown_instance');
const methodUnavailable = () => new ConnectionError(422, 'method_unavailable');
const notFound = () => new ConnectionError(404, 'connection_not_found');

/** Maps a provider-side failure during connect to an API error; anything unexpected propagates (500). */
function toConnectError(err: unknown): unknown {
  if (err instanceof ConnectionError) return err;
  if (isProviderFailure(err)) {
    const e = err.error;
    if (e.kind === 'AuthExpired') return new ConnectionError(422, 'auth_expired');
    if (e.kind === 'Forbidden') {
      if (e.cause === 'pending_approval' || e.cause === 'missing_scope') return new ConnectionError(422, e.cause);
      if (e.detail !== undefined && KNOWN_CHECK_CODES.has(e.detail)) return new ConnectionError(422, e.detail);
      return new ConnectionError(422, 'connection_check_failed');
    }
    return new ConnectionError(502, 'provider_unavailable');
  }
  // Route guard denials, DNS and socket errors: the provider could not be reached as configured.
  if (err instanceof Error && (err.name === 'RouteDeniedError' || 'code' in err)) return new ConnectionError(502, 'provider_unavailable');
  return err;
}

function withoutOwner(creds: Extract<Credentials, { kind: 'token' }>): Credentials {
  const { resourceOwner: _owner, ...rest } = creds;
  return rest;
}

const randomToken = () => randomBytes(32).toString('base64url');
const pkceChallenge = (verifier: string) => createHash('sha256').update(verifier).digest('base64url');

interface DeviceFlow {
  userId: string;
  target: ProviderTarget;
  descriptor: AuthMethodDescriptor;
  deviceCode: Secret;
  intervalMs: number;
  nextPollAt: number;
  expiresAt: number;
  polling: boolean;
}

interface WebFlow {
  userId: string;
  target: ProviderTarget;
  descriptor: AuthMethodDescriptor;
  verifier: string | undefined;
  expiresAt: number;
}

export function createConnectionsService(o: ConnectionsServiceOptions): ConnectionsService {
  const deviceFlows = new Map<string, DeviceFlow>();
  const webFlows = new Map<string, WebFlow>();
  const now = () => o.clock.now().getTime();
  const redirectUri = `${o.publicOrigin}${OAUTH_CALLBACK_PATH}`;
  /** Bumped by clearFlows (delete everything, shutdown). A connect that started under an older epoch never stores. */
  let wipeEpoch = 0;

  function prune(): void {
    const t = now();
    for (const [k, f] of deviceFlows) if (f.expiresAt <= t) deviceFlows.delete(k);
    for (const [k, f] of webFlows) if (f.expiresAt <= t) webFlows.delete(k);
  }

  function factoryFor(provider: string): ProviderFactory | undefined {
    if (!o.registry.list().some((m) => m.id === provider)) return undefined;
    return o.registry.get(provider);
  }

  /** The provider's configured instances, primary first; none for a provider that is not registered. */
  function instancesFor(provider: string): readonly ProviderInstance[] {
    return o.registry.list().some((m) => m.id === provider) ? listInstances(o.registry, provider) : [];
  }

  /**
   * The instance a connect request names (`instanceBaseUrl`), or the primary one when it names none. A root that is
   * not configured is refused (`unknown_instance`): the server only ever talks to the instances its operator listed.
   */
  function instanceFor(provider: string, instanceBaseUrl: string | undefined): ProviderInstance | undefined {
    const list = instancesFor(provider);
    if (instanceBaseUrl === undefined) return list.find((i) => i.primary);
    const found = findInstance(list, instanceBaseUrl);
    if (found === undefined) throw unknownInstance();
    return found;
  }

  const hasClientId = (provider: string) => o.clients[provider]?.clientId === true;
  const hasClientSecret = (provider: string) => o.clients[provider]?.clientSecret === true;

  /** The flows of an OAuth method this server can run: device needs a client id, web also needs the secret. */
  function oauthFlows(provider: string, d: Extract<AuthMethodDescriptor, { kind: 'oauth' }>): Array<'web' | 'device'> {
    if (!hasClientId(provider)) return [];
    return d.flows.filter((f) => f === 'device' || hasClientSecret(provider));
  }

  function methodView(provider: string, d: AuthMethodDescriptor): AuthMethodView {
    if (d.kind === 'token') {
      return {
        id: d.id,
        kind: 'token',
        access: d.access,
        coverage: d.coverage,
        createUrl: d.createUrl,
        requiredScopes: [...d.requiredScopes],
        available: true,
        tokenLabel: d.tokenLabel,
        extraFields: [...(d.extraFields ?? [])],
        expiry: d.expiry,
      };
    }
    const flows = oauthFlows(provider, d);
    return { id: d.id, kind: 'oauth', flows, access: d.access, coverage: d.coverage, requiredScopes: [...d.scopes], available: flows.length > 0 };
  }

  function instanceLabelFor(row: ConnectionRecord): string {
    return findInstance(instancesFor(row.provider), row.instanceBaseUrl)?.label ?? instanceLabelOf({ defaultBaseUrl: row.instanceBaseUrl });
  }

  function view(row: ConnectionRecord): ConnectionView {
    const runs = o.engine.view({ connectionId: row.id, limitRuns: VIEW_RUN_LIMIT }).runs.filter((r) => r.connectionId === row.id);
    const finished = runs.filter((r) => r.finishedAt !== null).sort((a, b) => (b.finishedAt ?? '').localeCompare(a.finishedAt ?? ''));
    return {
      id: row.id,
      provider: row.provider,
      login: row.login,
      instanceBaseUrl: row.instanceBaseUrl,
      instanceLabel: instanceLabelFor(row),
      label: row.label ?? null,
      authMethodId: row.authMethodId,
      status: row.status,
      writeCapable: row.writeCapable,
      scopes: [...row.scopes],
      tokenExpiresAt: o.credentials.tokenExpiresAt(row.id),
      createdAt: row.createdAt,
      lastRun: finished[0] ?? null,
      activeRun: runs.find((r) => r.finishedAt === null) ?? null,
      capabilities: o.connections.capabilities(row.id),
      resourceOwner: row.resourceOwner ?? null,
    };
  }

  function row(id: string): ConnectionRecord {
    if (id.length === 0 || id.length > 128) throw notFound();
    const r = o.connections.get(asConnectionId(id));
    if (r === undefined) throw notFound();
    return r;
  }

  function newTarget(provider: ProviderId, authMethodId: string, factory: ProviderFactory): ProviderTarget {
    const instanceBaseUrl = factory.manifest.defaultBaseUrl;
    // Self-managed instances (a user-supplied base URL) arrive with the providers that need them.
    if (instanceBaseUrl === undefined) throw invalidBody();
    return { id: asConnectionId(randomUUID()), provider, instanceBaseUrl, authMethodId };
  }

  async function authFor(target: ProviderTarget, signal: AbortSignal): Promise<AuthStrategy> {
    try {
      return await o.factory.authFor(target, signal);
    } catch (err) {
      throw toConnectError(err);
    }
  }

  /**
   * The 409s of a pasted-token connect, or the earlier key to re-key when the user chose to replace that connection's
   * token. A connection with the same key that still holds its credential (active, or held back by a failed or
   * rate-limited sync) is renewed only with `confirm: replace`; one that needs re-authorization or was disconnected
   * with its data kept is the repair path: no prompt. With no connection under
   * the key but one under the provider's earlier key format (`legacyKey`), the user picks: `replace` re-keys that
   * connection, `add` creates a new one beside it.
   */
  function replaceCheck(fields: NewConnectionFields, legacyKey: string | undefined, confirm: 'replace' | 'add' | undefined): string | undefined {
    const sameAccount = o.connections
      .list()
      .filter((c) => c.provider === fields.provider && c.instanceBaseUrl === fields.instanceBaseUrl && c.externalAccountId === fields.externalAccountId);
    // The owner tells two fine-grained connections of one login apart in the question (null for a legacy one).
    const about = (c: ConnectionRecord) => ({ connectionId: c.id, label: c.label ?? null, login: c.login, resourceOwner: c.resourceOwner ?? null });
    const same = sameAccount.find((c) => c.credentialScopeKey === fields.credentialScopeKey);
    if (same !== undefined) {
      if (!REPAIR_STATUSES.has(same.status) && confirm !== 'replace') throw new ConnectionError(409, 'would_replace', about(same));
      return undefined;
    }
    if (legacyKey === undefined || legacyKey === fields.credentialScopeKey) return undefined;
    const legacy = sameAccount.find((c) => c.credentialScopeKey === legacyKey);
    if (legacy === undefined || confirm === 'add') return undefined;
    if (confirm === 'replace') return legacyKey;
    throw new ConnectionError(409, 'legacy_owner_choice', about(legacy));
  }

  /** Cancels the connection's jobs, revokes its credentials (best effort) and deletes it. */
  async function disconnectConnection(conn: ConnectionRecord, mode: DisconnectMode, signal: AbortSignal): Promise<DisconnectView> {
    await o.engine.cancelConnection(conn.id);
    // A refresh started by a cancelled job may still be running: stop it before reading the tokens to revoke, so
    // it can neither rotate them under the revoke nor store them again after the delete below.
    await o.credentials.invalidate(conn.id);
    let revoke: DisconnectRevoke = 'not_supported';
    if (o.instanceChanged?.(conn) === true) {
      // The configured instance never issued these credentials: no auth strategy is built and nothing is sent.
      revoke = 'skipped_instance_changed';
    } else {
      let creds: Credentials | undefined;
      try {
        creds = o.credentials.read(conn);
      } catch (err) {
        o.logger.warn({ event: 'connection.revoke_unreadable', connectionId: conn.id, err }, 'stored credentials could not be decrypted');
        revoke = 'failed';
      }
      if (creds === undefined && revoke !== 'failed') revoke = 'no_credentials';
      if (creds !== undefined) {
        try {
          const auth = await o.factory.authFor(conn, signal);
          revoke = auth.revoke === undefined ? 'not_supported' : await auth.revoke(await liveForRevoke(conn, auth, creds, signal), signal);
        } catch (err) {
          // Revocation is best effort; the local credentials are deleted regardless.
          o.logger.warn({ event: 'connection.revoke_failed', connectionId: conn.id, err }, 'credential revocation failed');
          revoke = 'failed';
        }
      }
    }
    const { deletedRows, walCheckpoint, checkpoint } = await o.connections.disconnect(conn.id, mode);
    o.logger.info({ event: 'connection.disconnected', connectionId: conn.id, mode, revoke, deletedRows }, 'provider connection disconnected');
    const view: DisconnectView = { revoke, dataDeleted: mode === 'delete_data', instanceBaseUrl: conn.instanceBaseUrl };
    if (walCheckpoint === 'pending') {
      o.logger.warn(
        { event: 'db.wal_checkpoint_pending', reason: 'disconnect', busy: checkpoint?.busy, log: checkpoint?.log, checkpointed: checkpoint?.checkpointed, attempts: checkpoint?.attempts },
        'another database reader blocked the WAL checkpoint; deleted pages may stay on disk until the next checkpoint (daily maintenance or a restart)',
      );
      view.walCheckpoint = 'pending';
    }
    return view;
  }

  /**
   * Validates `creds`, stores the connection and its encrypted credentials, and queues the initial sync. `epoch` is the
   * wipe epoch the request started under: if a wipe ran while the provider was answering, nothing is stored.
   */
  async function finishConnect(
    target: ProviderTarget,
    descriptor: AuthMethodDescriptor,
    creds: Credentials,
    signal: AbortSignal,
    epoch: number,
    /**
     * Pasted tokens only (`ask`): a key held by a live connection, or a connection under the earlier key, answers 409
     * until the user resubmits with `confirm`. OAuth flows cannot resubmit (single-use code) and re-authorize silently.
     */
    prompt: { ask: boolean; confirm?: 'replace' | 'add' | undefined } = { ask: false },
  ): Promise<ConnectionView> {
    let adapter: ProviderAdapter;
    let validation: Awaited<ReturnType<AuthStrategy['validate']>>;
    let checkScopes: string[] | undefined;
    try {
      // The resource owner is looked up once, by the validate below: the check runs without it.
      const checkCreds: Credentials = creds.kind === 'token' && creds.resourceOwner !== undefined ? withoutOwner(creds) : creds;
      adapter = await o.factory.adapterFor(target, inMemoryCredentials(target.id, checkCreds), signal);
      const check = await adapter.validateConnection(signal);
      if (!check.ok) throw new ConnectionError(422, KNOWN_CHECK_CODES.has(check.code) ? check.code : 'connection_check_failed');
      checkScopes = check.scopes;
      validation = await adapter.auth.validate(creds, signal);
    } catch (err) {
      throw toConnectError(err);
    }
    const fields = {
      id: target.id,
      provider: target.provider,
      instanceBaseUrl: target.instanceBaseUrl,
      authMethodId: target.authMethodId,
      externalAccountId: validation.account.externalAccountId,
      login: validation.account.username,
      credentialScopeKey: validation.credentialScopeKey,
      resourceOwner: validation.resourceOwner ?? null,
      scopes: [...(validation.scopes ?? checkScopes ?? [])],
      writeCapable: descriptor.access === 'read_write',
    };
    // Synchronous from this check through create, store and requestSync: a wipe cannot land in between.
    if (epoch !== wipeEpoch) throw new ConnectionError(409, 'instance_reset');
    // Fail-closed: no audit row, no connection (AuditUnavailableError propagates before anything is written).
    const entry = o.audit?.begin({
      action: 'connection.add',
      target: { kind: 'connection' },
      detail: { provider: target.provider, authMethodId: target.authMethodId },
    });
    try {
      const done = await storeConnection(fields, creds, validation, prompt);
      entry?.finish('ok', { targetId: done.id });
      return done;
    } catch (err) {
      entry?.finish(err instanceof ConnectionError && err.status < 500 ? 'denied' : 'error');
      throw err;
    }
  }

  /**
   * The write half of {@link finishConnect}. Synchronous up to the stored credentials and the queued sync, so no wipe
   * can land in between; only the rollback of a failed store awaits.
   */
  async function storeConnection(
    fields: Parameters<ConnectionStore['create']>[0],
    creds: Credentials,
    validation: Awaited<ReturnType<AuthStrategy['validate']>>,
    prompt: { ask: boolean; confirm?: 'replace' | 'add' | undefined },
  ): Promise<ConnectionView> {
    let created: ConnectionRecord;
    let reconnected: ConnectionRecord['status'] | undefined;
    // Checked before anything is written: a 409 leaves the existing connection and its credential untouched.
    const upgradeFrom = prompt.ask ? replaceCheck(fields, validation.legacyCredentialScopeKey, prompt.confirm) : undefined;
    try {
      if (upgradeFrom !== undefined) {
        const upgraded = o.connections.reconnect(fields, upgradeFrom);
        if (upgraded === undefined) throw new ConnectionError(409, 'already_connected');
        created = upgraded.connection;
        reconnected = upgraded.previousStatus;
        void o.credentials.invalidate(created.id);
      } else {
        created = o.connections.create(fields);
      }
    } catch (err) {
      if (!(err instanceof DuplicateConnection)) throw err;
      if (upgradeFrom !== undefined) throw new ConnectionError(409, 'already_connected');
      // The same account is connected already with the same kind of credential. The connection is re-authorized in
      // place, so its synced history stays (§12.3, K8): one that lost its credentials (needs_reauth), one disconnected
      // with its data kept, and a live one whose credential is renewed before it expires (bitbucket-setup.md).
      const again = o.connections.reconnect(fields);
      // Only when the conflicting row vanished in between (deleted by a concurrent disconnect).
      if (again === undefined) throw new ConnectionError(409, 'already_connected');
      created = again.connection;
      reconnected = again.previousStatus;
      // A refresh still running on the replaced tokens must not write them back over the new credentials. The abort
      // is synchronous; the refresh checks it right before it stores.
      void o.credentials.invalidate(created.id);
    }
    const stored: Credentials =
      creds.kind === 'token' && validation.expiresAt !== undefined && creds.expiresAt === undefined ? { ...creds, expiresAt: validation.expiresAt } : creds;
    try {
      o.credentials.store(created, stored);
    } catch (err) {
      // No connection without credentials: undo the insert, or put a re-authorized connection back (its synced data
      // is never deleted here). Its old credential rows are gone, so a live one now needs re-authorization.
      if (reconnected === undefined) {
        if ((await o.connections.disconnect(created.id, 'delete_data')).walCheckpoint === 'pending') {
          o.logger.warn({ event: 'db.wal_checkpoint_pending', reason: 'connect_rollback' }, 'another database reader blocked the WAL checkpoint; it is retried by the daily maintenance run or a restart');
        }
      } else o.connections.setStatus(created.id, reconnected === 'disabled' ? 'disabled' : 'needs_reauth');
      throw err;
    }
    o.logger.info(
      {
        event: reconnected === undefined ? 'connection.created' : 'connection.reconnected',
        connectionId: created.id,
        provider: created.provider,
        authMethodId: created.authMethodId,
      },
      reconnected === undefined ? 'provider connection created' : 'provider connection re-authorized',
    );
    try {
      o.engine.requestSync(created.id, 'initial');
    } catch (err) {
      o.logger.warn({ event: 'connection.initial_sync_failed', connectionId: created.id, err }, 'could not queue the initial sync');
    }
    return view(created);
  }

  /**
   * The credentials to revoke with. A stored access token that has expired (an App token lasts hours, the daily sync
   * refreshes it once) cannot identify the grant, so it is refreshed first when a live refresh token allows it. The
   * fresh tokens are not stored: disconnect deletes the credentials right after. A failed refresh falls back to the
   * stored tokens (revocation is best effort).
   */
  async function liveForRevoke(conn: ConnectionRecord, auth: AuthStrategy, creds: Credentials, signal: AbortSignal): Promise<Credentials> {
    if (creds.kind !== 'oauth' || auth.refresh === undefined) return creds;
    const { tokens } = creds;
    const now = o.clock.now().getTime();
    if (tokens.expiresAt === undefined || Date.parse(tokens.expiresAt) > now + REFRESH_SKEW_MS) return creds;
    if (tokens.refreshToken === undefined) return creds;
    if (tokens.refreshTokenExpiresAt !== undefined && Date.parse(tokens.refreshTokenExpiresAt) <= now) return creds;
    try {
      const fresh = await auth.refresh(tokens, signal);
      return { ...creds, tokens: { ...fresh, ...(fresh.refreshToken === undefined ? { refreshToken: tokens.refreshToken } : {}) } };
    } catch (err) {
      if (signal.aborted) throw err;
      o.logger.warn({ event: 'connection.revoke_refresh_failed', connectionId: conn.id, err }, 'could not refresh the access token before revoking it');
      return creds;
    }
  }

  /**
   * The OAuth method to run. OAuth runs against the primary instance only: the OAuth app (ODW_<ID>_CLIENT_ID) is
   * registered there, so naming an extra instance answers `method_unavailable`.
   */
  function oauthMethod(provider: string, authMethodId: string | undefined, flow: 'web' | 'device', instanceBaseUrl?: string) {
    const factory = factoryFor(provider);
    if (factory === undefined) throw invalidBody();
    const instance = instanceFor(provider, instanceBaseUrl);
    if (instance !== undefined && !instance.oauth) throw methodUnavailable();
    const descriptor = factory.manifest.authMethods.find(
      (m): m is Extract<AuthMethodDescriptor, { kind: 'oauth' }> => m.kind === 'oauth' && (authMethodId === undefined || m.id === authMethodId) && m.flows.includes(flow),
    );
    if (descriptor === undefined) throw authMethodId === undefined ? methodUnavailable() : invalidBody();
    if (!oauthFlows(provider, descriptor).includes(flow)) throw methodUnavailable();
    return { factory, descriptor };
  }

  function optInView(conn: ConnectionRecord, capability: string, cost: CapabilityOptIn, flags: Record<string, boolean>): OptInView {
    const pendingItems = o.optIns.pendingCount(conn.id, capability);
    return {
      capability,
      enabled: Object.hasOwn(flags, capability) && flags[capability] === true,
      pendingItems,
      requestsPerItem: cost.requestsPerItem,
      requestsPerHour: cost.requestsPerHour,
      estimatedHours: estimatedHours(pendingItems, cost.requestsPerItem, cost.requestsPerHour),
    };
  }

  /** The opt-in routes answer `not_found` (S4) rather than the older `connection_not_found`. */
  function optInConnection(id: string): ConnectionRecord {
    const r = id.length === 0 || id.length > 128 ? undefined : o.connections.get(asConnectionId(id));
    if (r === undefined) throw new ConnectionError(404, 'not_found');
    return r;
  }

  return {
    listProviders() {
      return o.registry.list().map((m) => {
        const instances = instancesFor(m.id).map((i) => ({
          baseUrl: i.baseUrl,
          label: i.label,
          primary: i.primary,
          // An extra instance has no OAuth app: only its token methods are offered.
          authMethods: i.factory.manifest.authMethods.filter((d) => i.oauth || d.kind === 'token').map((d) => methodView(m.id, d)),
        }));
        return { id: m.id, displayName: m.displayName, authMethods: m.authMethods.map((d) => methodView(m.id, d)), instances };
      });
    },

    list() {
      return o.connections.list().map(view);
    },

    get(id) {
      return view(row(id));
    },

    async connectWithToken(body, signal) {
      const epoch = wipeEpoch;
      const parsed = tokenBodySchema.safeParse(body);
      if (!parsed.success) throw invalidBody();
      const { provider, authMethodId, token, acknowledgeWriteScope, instanceBaseUrl, confirm } = parsed.data;
      if (factoryFor(provider) === undefined) throw invalidBody();
      // The instance's own factory: an extra instance has its own manifest (methods, routes) and no OAuth app.
      const factory = instanceFor(provider, instanceBaseUrl)?.factory ?? factoryFor(provider);
      if (factory === undefined) throw invalidBody();
      const descriptor = factory.manifest.authMethods.find(
        (m): m is Extract<AuthMethodDescriptor, { kind: 'token' }> => m.id === authMethodId && m.kind === 'token',
      );
      if (descriptor === undefined) throw invalidBody();
      // Extra fields are generic: each one the method lists is required, each one it does not list is refused.
      const listed = new Set<TokenExtraField>(descriptor.extraFields ?? []);
      const extras: Partial<Record<TokenExtraField, string>> = {};
      for (const field of EXTRA_FIELDS) {
        const value = parsed.data[field];
        if (listed.has(field) && value === undefined) throw new ConnectionError(400, 'missing_field');
        if (!listed.has(field) && value !== undefined) throw invalidBody();
        if (value !== undefined) extras[field] = value;
      }
      if (descriptor.access === 'read_write' && acknowledgeWriteScope !== true) throw new ConnectionError(422, 'write_scope_not_acknowledged');
      const target = newTarget(provider, authMethodId, factory);
      const creds: Credentials = { kind: 'token', authMethodId, token: createSecret(token), ...extras };
      return finishConnect(target, descriptor, creds, signal, epoch, { ask: true, confirm });
    },

    async startDevice(body, userId, signal) {
      prune();
      const parsed = deviceStartSchema.safeParse(body);
      if (!parsed.success) throw invalidBody();
      const { factory, descriptor } = oauthMethod(parsed.data.provider, parsed.data.authMethodId, 'device', parsed.data.instanceBaseUrl);
      const target = newTarget(parsed.data.provider, descriptor.id, factory);
      const auth = await authFor(target, signal);
      if (auth.beginDeviceAuthorization === undefined || auth.pollDeviceAuthorization === undefined) throw methodUnavailable();
      let da: Awaited<ReturnType<NonNullable<AuthStrategy['beginDeviceAuthorization']>>>;
      try {
        da = await auth.beginDeviceAuthorization(signal);
      } catch (err) {
        throw toConnectError(err);
      }
      const t = now();
      const ttlMs = Math.min(DEVICE_FLOW_TTL_MS, Math.max(0, da.expiresInSec) * 1000);
      const intervalMs = Math.max(1, da.intervalSec) * 1000;
      const flowId = randomToken();
      deviceFlows.set(flowId, {
        userId,
        target,
        descriptor,
        deviceCode: da.deviceCode,
        intervalMs,
        nextPollAt: t + intervalMs,
        expiresAt: t + ttlMs,
        polling: false,
      });
      o.logger.info({ event: 'connection.device_started', provider: target.provider }, 'device authorization started');
      return {
        flowId,
        userCode: da.userCode,
        verificationUri: da.verificationUri,
        expiresAt: new Date(t + ttlMs).toISOString(),
        intervalSec: intervalMs / 1000,
      };
    },

    async pollDevice(body, userId, signal) {
      const epoch = wipeEpoch;
      prune();
      const parsed = devicePollSchema.safeParse(body);
      if (!parsed.success) throw invalidBody();
      const flowId = parsed.data.flowId;
      const flow = deviceFlows.get(flowId);
      if (flow === undefined || flow.userId !== userId) return { status: 'expired' };
      const t = now();
      // Polling early, or while another poll is in flight, never reaches the provider.
      if (flow.polling || t < flow.nextPollAt) return { status: 'pending' };
      flow.polling = true;
      try {
        const auth = await authFor(flow.target, signal);
        if (auth.pollDeviceAuthorization === undefined) throw methodUnavailable();
        let res: Awaited<ReturnType<NonNullable<AuthStrategy['pollDeviceAuthorization']>>>;
        try {
          res = await auth.pollDeviceAuthorization(flow.deviceCode, signal);
        } catch (err) {
          flow.nextPollAt = now() + flow.intervalMs;
          throw toConnectError(err);
        }
        switch (res.status) {
          case 'pending':
            flow.nextPollAt = now() + flow.intervalMs;
            return { status: 'pending' };
          case 'slow_down':
            flow.intervalMs = Math.max(flow.intervalMs, Math.max(1, res.intervalSec) * 1000);
            flow.nextPollAt = now() + flow.intervalMs;
            return { status: 'slow_down' };
          case 'expired':
          case 'denied':
            deviceFlows.delete(flowId);
            return { status: res.status };
          case 'complete': {
            deviceFlows.delete(flowId);
            const creds: Credentials = { kind: 'oauth', authMethodId: flow.target.authMethodId, tokens: res.tokens };
            return { status: 'complete', connection: await finishConnect(flow.target, flow.descriptor, creds, signal, epoch) };
          }
        }
      } finally {
        flow.polling = false;
      }
    },

    async startWeb(provider, authMethodId, userId, signal, instanceBaseUrl) {
      prune();
      const { factory, descriptor } = oauthMethod(provider, authMethodId, 'web', instanceBaseUrl);
      const target = newTarget(provider, descriptor.id, factory);
      const auth = await authFor(target, signal);
      if (auth.beginAuthorization === undefined || auth.completeAuthorization === undefined) throw methodUnavailable();
      const state = randomToken();
      const verifier = descriptor.pkce === 'required' || descriptor.pkce === 'supported' ? randomToken() : undefined;
      const url = auth.beginAuthorization({ redirectUri, state, ...(verifier !== undefined ? { codeChallenge: pkceChallenge(verifier) } : {}) });
      webFlows.set(state, { userId, target, descriptor, verifier, expiresAt: now() + WEB_FLOW_TTL_MS });
      o.logger.info({ event: 'connection.web_started', provider: target.provider }, 'OAuth authorization started');
      return url;
    },

    async completeWeb(p, userId, signal) {
      const epoch = wipeEpoch;
      prune();
      const flow = p.state !== undefined ? webFlows.get(p.state) : undefined;
      // Single use: the state is gone after the first callback, whatever its outcome.
      if (p.state !== undefined) webFlows.delete(p.state);
      if (flow === undefined || flow.userId !== userId || flow.expiresAt <= now()) throw new ConnectionError(400, 'invalid_state');
      if (p.error !== undefined) throw new ConnectionError(422, p.error === 'access_denied' ? 'access_denied' : 'oauth_failed');
      if (p.code === undefined || p.code === '') throw new ConnectionError(422, 'oauth_failed');
      const auth = await authFor(flow.target, signal);
      if (auth.completeAuthorization === undefined) throw methodUnavailable();
      let tokens: TokenSet;
      try {
        tokens = await auth.completeAuthorization({
          code: p.code,
          redirectUri,
          ...(flow.verifier !== undefined ? { codeVerifier: flow.verifier } : {}),
        });
      } catch (err) {
        const mapped = toConnectError(err);
        throw mapped instanceof ConnectionError && mapped.status === 422 ? new ConnectionError(422, 'oauth_failed') : mapped;
      }
      const creds: Credentials = { kind: 'oauth', authMethodId: flow.target.authMethodId, tokens };
      return finishConnect(flow.target, flow.descriptor, creds, signal, epoch);
    },

    async disconnect(id, mode, signal) {
      const conn = row(id);
      const entry = o.audit?.begin({ action: 'connection.remove', target: { kind: 'connection', id: conn.id }, detail: { mode } });
      try {
        const view = await disconnectConnection(conn, mode, signal);
        entry?.finish('ok');
        return view;
      } catch (err) {
        entry?.finish('error');
        throw err;
      }
    },

    requestSync(id) {
      const conn = row(id);
      if (conn.status === 'disabled') throw new ConnectionError(409, 'connection_disabled');
      return o.engine.requestSync(conn.id, 'manual');
    },

    coverage(id) {
      return o.engine.coverage(row(id).id);
    },

    listOptIns(id) {
      const conn = optInConnection(id);
      const caps = o.connections.capabilities(conn.id);
      if (caps === null) return [];
      const flags = o.optIns.flags(conn.id);
      const out: OptInView[] = [];
      for (const capability of Object.keys(caps.states).sort()) {
        const cost = optInOf(caps, capability);
        if (cost !== undefined) out.push(optInView(conn, capability, cost, flags));
      }
      return out;
    },

    setOptIn(id, capability, body) {
      const conn = optInConnection(id);
      const cost = optInOf(o.connections.capabilities(conn.id), capability);
      if (cost === undefined) throw new ConnectionError(404, 'not_opt_in');
      const parsed = optInBodySchema.safeParse(body);
      if (!parsed.success) throw invalidBody();
      const enabled = parsed.data.enabled;
      if (!o.optIns.set(conn.id, capability, enabled, o.clock.now().toISOString())) throw new ConnectionError(404, 'not_found');
      o.logger.info({ event: 'connection.opt_in_changed', connectionId: conn.id, capability, enabled }, 'connection opt-in changed');
      if (enabled && conn.status !== 'disabled') {
        try {
          o.engine.requestSync(conn.id, 'manual');
        } catch (err) {
          o.logger.warn({ event: 'connection.opt_in_sync_failed', connectionId: conn.id, err }, 'could not queue the opt-in sync');
        }
      }
      return optInView(conn, capability, cost, o.optIns.flags(conn.id));
    },

    rename(id, body) {
      const conn = row(id);
      const parsed = renameBodySchema.safeParse(body);
      if (!parsed.success) throw invalidBody();
      if (!o.connections.setLabel(conn.id, parsed.data.label)) throw notFound();
      o.logger.info({ event: 'connection.renamed', connectionId: conn.id, named: parsed.data.label !== null }, 'provider connection renamed');
      return view(row(id));
    },

    clearFlows() {
      wipeEpoch += 1;
      deviceFlows.clear();
      webFlows.clear();
    },

    publicOrigin: o.publicOrigin,
  };
}

