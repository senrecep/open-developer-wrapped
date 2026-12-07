// Several GitHub fine-grained tokens per account, through the server with the real GitHub provider (its validate
// runs against stubbed GitHub HTTP) and the real database: one connection per resource owner, the 409 that guards a
// live connection's credential, and the choice offered for a connection keyed before resource owners existed.
import { randomUUID } from 'node:crypto';
import { connectionsRepo } from '@odw/db';
import { asConnectionId } from '@odw/domain';
import { AUTH_METHOD } from '@odw/provider-github';
import { http, HttpResponse } from 'msw';
import { afterEach, describe, expect, it } from 'vitest';
import { PROVIDER_IDS, syntheticToken } from './fixtures/index.js';
import { createE2eHarness, type E2eHarness } from './harness.js';

const API = 'https://api.github.com';
const INSTANCE = API;
const VIEWER = { login: 'octocat', id: 1, node_id: 'U_kgDOAAAAAQ', type: 'User', name: null };
const ORG = { login: 'example-org', id: 2, node_id: 'O_kgDOAAAAAg', type: 'Organization' };

/** Distinct synthetic fine-grained token values (the fixtures' synthetic token with a numbered body). */
const token = (n: number) => syntheticToken().replace('0'.repeat(20), String(n).padStart(20, '0'));

/** GET /users/{login} requests: one per connect with an organization owner. */
let ownerLookups = 0;

const handlers = [
  http.get(`${API}/user`, () => HttpResponse.json(VIEWER, { headers: { 'x-github-api-version-selected': '2022-11-28' } })),
  // Logins are case-insensitive on GitHub.
  http.get(`${API}/users/:login`, ({ params }) => {
    ownerLookups += 1;
    return String(params['login']).toLowerCase() === ORG.login ? HttpResponse.json(ORG) : HttpResponse.json({ message: 'Not Found' }, { status: 404 });
  }),
];

let h: E2eHarness | undefined;

afterEach(async () => {
  await h?.close();
  h = undefined;
});

async function start(): Promise<{ h: E2eHarness; cookie: string }> {
  h = await createE2eHarness({ providers: [{ providerId: PROVIDER_IDS.github }], handlers });
  return { h, cookie: await h.signIn() };
}

/** A connection stored before resource owners existed: key `fg:<login>`, no owner, one synced coverage row. */
function seedLegacy(harness: E2eHarness): string {
  const id = randomUUID();
  connectionsRepo.create(harness.handle.db, {
    id: asConnectionId(id),
    provider: PROVIDER_IDS.github,
    instanceBaseUrl: INSTANCE,
    authMethodId: AUTH_METHOD.fineGrained,
    externalAccountId: VIEWER.node_id,
    login: VIEWER.login,
    credentialScopeKey: 'fg:octocat',
    scopes: [],
    writeCapable: false,
  });
  harness.handle.sqlite
    .prepare(`insert into coverage_item (connection_id, full_name, source, status, last_checked_at) values (?, 'example-org/app', 'membership', 'reachable', '2026-01-01T00:00:00.000Z')`)
    .run(id);
  return id;
}

const keys = (harness: E2eHarness) =>
  connectionsRepo
    .list(harness.handle.db)
    .map((c) => ({ id: c.id, key: c.credentialScopeKey, owner: c.resourceOwner }))
    .sort((a, b) => a.key.localeCompare(b.key));

const coverageRows = (harness: E2eHarness, id: string) =>
  (harness.handle.sqlite.prepare('select count(*) as n from coverage_item where connection_id = ?').get(id) as { n: number }).n;

function body(n: number, resourceOwner: string | undefined, confirm?: 'replace' | 'add') {
  return {
    provider: PROVIDER_IDS.github,
    authMethodId: AUTH_METHOD.fineGrained,
    token: token(n),
    ...(resourceOwner !== undefined ? { resourceOwner } : {}),
    ...(confirm !== undefined ? { confirm } : {}),
  };
}

async function post(harness: E2eHarness, cookie: string, b: unknown): Promise<{ status: number; json: Record<string, unknown> }> {
  const res = await harness.post('/api/connections/token', b, cookie);
  const json = (await res.json()) as Record<string, unknown>;
  await harness.engine.settled();
  return { status: res.status, json };
}

const connectionOf = (r: { json: Record<string, unknown> }) => r.json['connection'] as { id: string; resourceOwner: string | null; status: string };

describe('several fine-grained tokens per GitHub account', () => {
  it('runs the acceptance sequence: legacy upgrade, a second owner, renewal with and without the prompt', async () => {
    const { h, cookie } = await start();
    const legacy = seedLegacy(h);

    // The personal token, owner octocat: the legacy connection is offered, nothing is written yet.
    const asked = await post(h, cookie, body(1, 'octocat'));
    expect(asked).toEqual({ status: 409, json: { error: 'legacy_owner_choice', connectionId: legacy, label: null, login: 'octocat', resourceOwner: null } });
    expect(keys(h)).toEqual([{ id: legacy, key: 'fg:octocat', owner: null }]);

    // "Replace": the same connection, re-keyed for its owner, its synced data kept.
    const replaced = await post(h, cookie, body(1, 'octocat', 'replace'));
    expect(replaced.status).toBe(201);
    expect(connectionOf(replaced)).toMatchObject({ id: legacy, resourceOwner: 'octocat' });
    expect(keys(h)).toEqual([{ id: legacy, key: 'fg:octocat:octocat', owner: 'octocat' }]);
    expect(coverageRows(h, legacy)).toBe(1);

    // The organization token: a second connection, no prompt. The owner is looked up once.
    ownerLookups = 0;
    const org = await post(h, cookie, body(2, 'example-org'));
    expect(org.status).toBe(201);
    expect(ownerLookups).toBe(1);
    const orgId = connectionOf(org).id;
    expect(orgId).not.toBe(legacy);
    expect(keys(h)).toEqual([
      { id: orgId, key: 'fg:octocat:example-org', owner: 'example-org' },
      { id: legacy, key: 'fg:octocat:octocat', owner: 'octocat' },
    ]);

    // Renewing the organization token (owner in any case) while it holds a credential asks first, then re-authorizes the same row.
    const renew = await post(h, cookie, body(3, 'Example-Org'));
    expect(renew).toEqual({ status: 409, json: { error: 'would_replace', connectionId: orgId, label: null, login: 'octocat', resourceOwner: 'example-org' } });
    const renewed = await post(h, cookie, body(3, 'Example-Org', 'replace'));
    expect(renewed.status).toBe(201);
    expect(connectionOf(renewed).id).toBe(orgId);
    expect(keys(h)).toHaveLength(2);

    // Sync against this stub fails (no repository routes), so the connection is in `error`: still a credential.
    expect(connectionsRepo.get(h.handle.db, asConnectionId(orgId))?.status).not.toBe('needs_reauth');
    // A connection that needs re-authorization is repaired without the prompt.
    connectionsRepo.setStatus(h.handle.db, asConnectionId(orgId), 'needs_reauth');
    const repaired = await post(h, cookie, body(4, 'example-org'));
    expect(repaired.status).toBe(201);
    expect(connectionOf(repaired)).toMatchObject({ id: orgId });
    expect(keys(h)).toHaveLength(2);

    // No token and no owner in the logs.
    const logs = h.logs.join('\n');
    for (const n of [1, 2, 3, 4]) expect(logs).not.toContain(token(n));
    expect(logs).not.toContain('example-org');
  });

  it('"add as a new connection" keeps the legacy connection as it is', async () => {
    const { h, cookie } = await start();
    const legacy = seedLegacy(h);
    expect((await post(h, cookie, body(1, 'example-org'))).json['error']).toBe('legacy_owner_choice');
    const added = await post(h, cookie, body(1, 'example-org', 'add'));
    expect(added.status).toBe(201);
    expect(connectionOf(added).id).not.toBe(legacy);
    expect(keys(h)).toEqual([
      { id: legacy, key: 'fg:octocat', owner: null },
      { id: connectionOf(added).id, key: 'fg:octocat:example-org', owner: 'example-org' },
    ]);
    expect(coverageRows(h, legacy)).toBe(1);
  });

  it('requires the resource owner and refuses an unknown one', async () => {
    const { h, cookie } = await start();
    expect(await post(h, cookie, body(1, undefined))).toEqual({ status: 400, json: { error: 'missing_field' } });
    expect(await post(h, cookie, body(1, 'nobody-here'))).toEqual({ status: 422, json: { error: 'unknown_resource_owner' } });
    expect(await post(h, cookie, body(1, 'not/an owner'))).toEqual({ status: 422, json: { error: 'unknown_resource_owner' } });
    expect(keys(h)).toEqual([]);
  });
});
