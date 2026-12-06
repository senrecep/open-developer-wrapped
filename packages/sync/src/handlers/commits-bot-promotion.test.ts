// §10.3 "not o.author.isBot" must hold however the observation was written. A bot commit whose raw author email
// matches a confirmed email alias is never attributed: not when the observation pass fetches it in full, and not
// when a starved (walk cost cap) pass promotes its stored graph row instead (§10.4). The bot flag the graph walk saw
// is kept on repo_seen_sha so the promoted observation carries it. Synthetic data only.
import type { CommitDTO } from '@odw/provider-sdk';
import { afterEach, describe, expect, it } from 'vitest';
import { commit, createHarness, repo, sha, type Harness } from '../test-support/index.js';

let h: Harness | undefined;
afterEach(async () => {
  if (h !== undefined) {
    await h.engine.stop();
    h.close();
    h = undefined;
  }
});

interface Outcome {
  obs: Array<{ author_is_bot: number | null; origin: string | null }>;
  seen: Array<{ author_is_bot: number | null }>;
  attributed: string[];
}

/**
 * 20 linear commits by someone else; the oldest (c1) is a Bitbucket-style app_user commit (isBot) whose raw author
 * email is the developer's confirmed email. `maxPages` is the walk cost cap per run; runs repeat until the walk is done.
 */
async function scenario(maxPages: number): Promise<Outcome> {
  const commits: CommitDTO[] = Array.from({ length: 20 }, (_, i) => commit(i + 1, i === 0 ? [] : [i], 'someone-else'));
  commits[0] = {
    ...commits[0],
    author: { ...commits[0]?.author, externalUserId: 'app-bot', username: 'pipelines', isBot: true, email: 'dev@example.com' },
  } as CommitDTO;
  const x = createHarness({
    repos: [repo(1)],
    capabilities: { semantics: { branchExclude: true, walkCostCap: { defaultMaxPages: maxPages } } },
    commitQueries: [],
    graphs: new Map([['r1', { branches: [{ name: 'main', tipSha: sha(20) }], commits }]]),
  });
  h = x;
  x.addConnection('k1');
  x.handle.sqlite
    .prepare(
      `INSERT INTO identity_alias (id, developer_id, kind, email_norm, status, source, confirmed_at)
       VALUES ('alias-mail', 'dev-1', 'email', 'dev@example.com', 'confirmed', 'manual', '2026-01-01T00:00:00.000Z')`,
    )
    .run();
  for (let i = 0; i < 15; i++) {
    x.engine.start();
    x.engine.requestSync('k1', 'manual');
    await x.engine.settled();
  }
  const db = x.handle.sqlite;
  const out: Outcome = {
    obs: db
      .prepare(
        "SELECT author_is_bot, json_extract(source_json, '$.origin') AS origin FROM commit_observation WHERE sha = ?",
      )
      .all(sha(1)) as Outcome['obs'],
    seen: db.prepare('SELECT author_is_bot FROM repo_seen_sha WHERE sha = ?').all(sha(1)) as Outcome['seen'],
    attributed: (db.prepare("SELECT sha FROM commit_attribution WHERE developer_id = 'dev-1' ORDER BY sha").all() as Array<{
      sha: string;
    }>).map((r) => r.sha),
  };
  await x.engine.stop();
  x.close();
  h = undefined;
  return out;
}

describe('bot authorship under the walk cost cap (§10.3, §10.4)', () => {
  it('uncapped: the observation pass fetches the bot commit in full and it is not attributed', async () => {
    const uncapped = await scenario(1000);
    expect(uncapped.obs).toEqual([{ author_is_bot: 1, origin: null }]);
    expect(uncapped.seen).toEqual([{ author_is_bot: 1 }]);
    expect(uncapped.attributed).toEqual([]);
  });

  it('capped: the starved pass promotes the graph row with its bot flag; attribution equals the uncapped run', async () => {
    const uncapped = await scenario(1000);
    const capped = await scenario(2);
    // The promotion path is exercised: the observation comes from the stored graph row, not a listing.
    expect(capped.obs).toEqual([{ author_is_bot: 1, origin: 'promoted_from_seen' }]);
    expect(capped.seen).toEqual([{ author_is_bot: 1 }]);
    expect(capped.attributed).toEqual([]);
    expect(capped.attributed).toEqual(uncapped.attributed);
  });
});
