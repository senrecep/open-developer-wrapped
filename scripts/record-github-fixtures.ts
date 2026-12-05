// Manual fixture recorder for @odw/provider-github (docs/provider-guide.md section 4).
//
// MANUAL USE ONLY. CI and automated agents never run this script: it talks to the real GitHub API with a real token.
// Hand-written fixtures are preferred; record only when a real response shape is needed, with a throwaway account or
// the narrowest read-only token, and revoke the token afterwards.
//
//   ODW_RECORD_TOKEN=... apps/server/node_modules/.bin/tsx --conditions=@odw/source scripts/record-github-fixtures.ts
//
// Environment:
//   ODW_RECORD_TOKEN        required; a fine-grained PAT (default) or a classic PAT. Never printed or written.
//   ODW_RECORD_AUTH_METHOD  fine_grained_pat (default) or classic_pat_full.
//   ODW_RECORD_REPO         optional owner/name; default: the first repository of the first repository page.
//   ODW_RECORD_OUT          output directory; default packages/provider-github/fixtures/recorded.
//   ODW_RECORD_OVERWRITE    set to 1 to replace existing files.
//
// Every request goes through the production chain createFetchHttpClient -> createGuardedHttpClient (route
// allow-list, host pinning) -> createRecordingHttpClient, so only allow-listed read routes and the persisted GraphQL
// queries can be reached. Request headers are never recorded. Every exchange passes redactExchange (one redaction
// context per run, so synthetic identities stay consistent across files) before it is written. Review the output by
// eye and run `node scripts/check-fixtures.mjs` before committing anything.
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ConnectionId, InstantUtc } from '../packages/domain/src/index.js';
import {
  ProviderFailure,
  createFetchHttpClient,
  createGuardedHttpClient,
  createRateGovernor,
  isProviderFailure,
  type AllowedRouteCategory,
  type Clock,
  type CredentialHandle,
  type Credentials,
  type HttpClient,
  type LogFields,
  type ConnectionConfig,
  type Page,
  type ProviderDeps,
  type PullRequestRef,
  type RedactingLogger,
  type RepoRef,
  type Secret,
} from '../packages/provider-sdk/src/index.js';
import {
  createRecordingHttpClient,
  createRedactionContext,
  redactExchange,
  type FixtureExchange,
} from '../packages/provider-sdk/src/testkit/index.js';
import { AUTH_METHOD, DEFAULT_BASE_URL, GRAPHQL_DOCUMENTS, GithubAdapter, githubManifest } from '../packages/provider-github/src/index.js';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const USER_AGENT = 'odw-fixture-recorder';
const INSTANCE_BASE_URL = 'https://github.com';
/** Upper bound on pages read per stream: fixtures need shapes, not whole histories. */
const MAX_PAGES = 2;

class UsageError extends Error {}

function secret(value: string): Secret {
  const hidden = '[redacted]';
  return Object.freeze({
    reveal: () => value,
    toString: () => hidden,
    toJSON: () => hidden,
    [Symbol.for('nodejs.util.inspect.custom')]: () => hidden,
  });
}

function readConfig() {
  const token = process.env['ODW_RECORD_TOKEN'];
  if (token === undefined || token.trim() === '') throw new UsageError('ODW_RECORD_TOKEN is not set.');
  const authMethodId = process.env['ODW_RECORD_AUTH_METHOD'] ?? AUTH_METHOD.fineGrained;
  if (authMethodId !== AUTH_METHOD.fineGrained && authMethodId !== AUTH_METHOD.classic) {
    throw new UsageError(`ODW_RECORD_AUTH_METHOD must be ${AUTH_METHOD.fineGrained} or ${AUTH_METHOD.classic}.`);
  }
  const repo = process.env['ODW_RECORD_REPO'];
  if (repo !== undefined && !/^[\w.-]+\/[\w.-]+$/.test(repo)) throw new UsageError('ODW_RECORD_REPO must look like owner/name.');
  const outDir = resolve(ROOT, process.env['ODW_RECORD_OUT'] ?? 'packages/provider-github/fixtures/recorded');
  return { token: token.trim(), authMethodId, repo, outDir, overwrite: process.env['ODW_RECORD_OVERWRITE'] === '1' };
}

const systemClock: Clock = {
  now: () => new Date(),
  sleep: (ms, signal) =>
    new Promise<void>((done, fail) => {
      if (signal.aborted) {
        fail(signal.reason);
        return;
      }
      const timer = setTimeout(() => {
        signal.removeEventListener('abort', onAbort);
        done();
      }, ms);
      const onAbort = (): void => {
        clearTimeout(timer);
        fail(signal.reason);
      };
      signal.addEventListener('abort', onAbort, { once: true });
    }),
};

/** Console logger for the adapter's structured logs. The adapter never logs credentials; fields are printed as-is. */
function consoleLogger(bindings: LogFields = {}): RedactingLogger {
  const line =
    (level: string) =>
    (fields: LogFields, msg: string): void => {
      process.stderr.write(`${level} ${msg} ${JSON.stringify({ ...bindings, ...fields })}\n`);
    };
  return {
    debug: () => undefined,
    info: line('info'),
    warn: line('warn'),
    error: line('error'),
    child: (more) => consoleLogger({ ...bindings, ...more }),
  };
}

interface Recorder {
  deps: ProviderDeps;
  /** Moves the exchanges recorded so far out of the shared sink. */
  take(): FixtureExchange[];
}

function createRecorder(credentials: Credentials): Recorder {
  const sink: FixtureExchange[] = [];
  const transport = createFetchHttpClient({ clock: systemClock, userAgent: USER_AGENT });
  const policy = { manifest: githubManifest, baseUrl: new URL(DEFAULT_BASE_URL), graphqlDocuments: GRAPHQL_DOCUMENTS };
  const chain = (categories: readonly AllowedRouteCategory[]): HttpClient =>
    createRecordingHttpClient(createGuardedHttpClient({ ...policy, categories, inner: transport }), sink, {
      graphqlDocuments: GRAPHQL_DOCUMENTS,
    });
  const handle: CredentialHandle = {
    connectionId: 'fixture-recorder' as ConnectionId,
    get: async () => credentials,
    // Personal access tokens cannot be refreshed; a 401 ends the run.
    refresh: async () => {
      throw new ProviderFailure({ kind: 'AuthExpired', refreshable: false });
    },
  };
  return {
    deps: {
      http: chain(['read', 'graphql_read']),
      // The recorder never runs token or revoke flows; this client only exists to satisfy ProviderDeps.
      authHttp: chain([]),
      governor: createRateGovernor({ clock: systemClock, seeds: githubManifest.rateBuckets }),
      credentials: handle,
      clock: systemClock,
      logger: consoleLogger(),
      baseUrl: DEFAULT_BASE_URL,
    },
    take: () => sink.splice(0, sink.length),
  };
}

async function firstPages<T>(it: AsyncIterable<Page<T>>, max = MAX_PAGES): Promise<T[]> {
  const out: T[] = [];
  let n = 0;
  for await (const page of it) {
    out.push(...page.items);
    if (++n >= max) break;
  }
  return out;
}

function describeError(e: unknown): string {
  if (isProviderFailure(e)) return `ProviderError ${e.error.kind}`;
  return e instanceof Error ? e.name : 'unknown error';
}

async function main(): Promise<void> {
  const cfg = readConfig();
  mkdirSync(cfg.outDir, { recursive: true });
  const credentials: Credentials = { kind: 'token', authMethodId: cfg.authMethodId, token: secret(cfg.token) };
  const recorder = createRecorder(credentials);
  const redaction = createRedactionContext();
  const signal = AbortSignal.timeout(10 * 60_000);

  const write = (name: string, description: string): void => {
    const exchanges = recorder.take().map((ex) => redactExchange(ex, redaction));
    const file = join(cfg.outDir, `${name}.json`);
    if (existsSync(file) && !cfg.overwrite) throw new UsageError(`${file} exists; set ODW_RECORD_OVERWRITE=1 to replace it.`);
    writeFileSync(file, `${JSON.stringify({ description: `Recorded and redacted: ${description}`, exchanges }, null, 2)}\n`);
    process.stdout.write(`wrote ${file} (${exchanges.length} exchanges)\n`);
  };

  /**
   * Runs one scenario and writes its exchanges. A ProviderFailure is recorded too (the failing exchange is part of the
   * fixture) and yields undefined; any other error discards the exchanges and stops the run.
   */
  const scenario = async <T>(name: string, description: string, run: () => Promise<T>): Promise<T | undefined> => {
    let result: T | undefined;
    try {
      result = await run();
    } catch (e) {
      if (!isProviderFailure(e)) {
        recorder.take();
        throw e;
      }
      process.stderr.write(`${name}: ${describeError(e)} (recorded)\n`);
    }
    write(name, description);
    return result;
  };

  const connection = (externalAccountId?: string): ConnectionConfig => {
    const c: ConnectionConfig = { connectionId: 'fixture-recorder' as ConnectionId, instanceBaseUrl: INSTANCE_BASE_URL, authMethodId: cfg.authMethodId };
    if (externalAccountId !== undefined) c.externalAccountId = externalAccountId;
    return c;
  };

  const validation = await new GithubAdapter(recorder.deps, connection(), { app: {} }).validateConnection(signal);
  write('recorded-validate', 'GET /user for the recording token.');
  if (!validation.ok) throw new UsageError(`Token validation failed: ${validation.code}.`);
  const adapter = new GithubAdapter(recorder.deps, connection(validation.account.externalAccountId), { app: {} });

  await scenario('recorded-viewer', 'viewer query and verified emails.', () => adapter.getViewer(signal));

  const repos = await scenario('recorded-repositories', 'first repository pages.', () => firstPages(adapter.listRepositories({}, signal)));
  const pick = cfg.repo === undefined ? repos?.[0] : repos?.find((r) => r.fullName.toLowerCase() === cfg.repo?.toLowerCase());
  if (pick === undefined) throw new UsageError('No repository to record (set ODW_RECORD_REPO to one in the first pages).');
  const repo: RepoRef = { externalRepositoryId: pick.externalRepositoryId, fullName: pick.fullName };
  if (pick.defaultBranch !== undefined) repo.defaultBranch = pick.defaultBranch;

  await scenario('recorded-branches', 'branch heads of one repository.', () => firstPages(adapter.listBranches(repo, {}, signal)));

  if (repo.defaultBranch !== undefined) {
    const branch = repo.defaultBranch;
    const commits = await scenario('recorded-commits', 'first commit history pages of the default branch (full fields).', () =>
      firstPages(adapter.listCommits(repo, { ref: branch, fields: 'full' }, signal)),
    );
    const first = commits?.[0];
    if (first !== undefined) {
      await scenario('recorded-commit-stats', 'REST commit stats for one commit (file list without patches).', () =>
        firstPages(adapter.getCommitStats(repo, [first.sha], signal), 1),
      );
    }
  }

  await scenario('recorded-languages', 'language byte counts.', () => adapter.getLanguages(repo, signal));

  const to = new Date();
  const from = new Date(to.getTime() - 364 * 86_400_000);
  const range = { from: from.toISOString() as InstantUtc, to: to.toISOString() as InstantUtc };
  await scenario('recorded-calendar', 'contribution calendar for the last year.', () => adapter.getContributionCalendar(range, signal));
  await scenario('recorded-contributed-repositories', 'contribution graph and pull request search for the last year.', () =>
    firstPages(adapter.listContributedRepositories(range, signal)),
  );

  const prs = await scenario('recorded-pull-requests', 'first pages of the viewer pull requests, most recently updated first.', () =>
    firstPages(adapter.listPullRequests({ scope: 'viewer', states: ['open', 'merged', 'closed'], order: 'updated_desc' }, signal)),
  );
  const pr = prs?.[0];
  if (pr !== undefined) {
    const ref: PullRequestRef = { repo: pr.repo, number: pr.number, externalPullRequestId: pr.externalPullRequestId };
    await scenario('recorded-pull-request-activity', 'commits, reviews and review comments of one pull request.', async () => {
      await firstPages(adapter.listPullRequestCommits(ref, {}, signal), 1);
      await firstPages(adapter.listReviews(ref, signal), 1);
      await firstPages(adapter.listReviewComments(ref, signal), 1);
    });
  }

  process.stdout.write('Done. Review every file by eye, then run: node scripts/check-fixtures.mjs\n');
}

main().catch((e: unknown) => {
  process.stderr.write(`record-github-fixtures: ${e instanceof UsageError ? e.message : describeError(e)}\n`);
  process.exitCode = 1;
});
