import { GroupMembershipConflictError, UnknownRepositoryError, type DbExecutor } from '@odw/db';
import { Hono, type MiddlewareHandler } from 'hono';
import { z } from 'zod';
import { ConnectionError } from '../../connections/ports.js';
import { createRepoGroup, deleteRepoGroup, listRepos, patchRepo, updateRepoSettings } from '../../read-model/repos.js';
import type { ApiEnv } from '../env.js';
import { handle, jsonBody } from './errors.js';

const MAX_ID_LENGTH = 128;
const MAX_GROUP_NAME_LENGTH = 100;
const MAX_GROUP_REPOS = 500;

const scope = z.enum(['all_branches', 'default_branch']);
const id = z.string().min(1).max(MAX_ID_LENGTH);

const patchSchema = z
  .object({ scope: scope.nullable().optional(), excluded: z.boolean().optional() })
  .strict()
  .refine((b) => b.scope !== undefined || b.excluded !== undefined);

const settingsSchema = z
  .object({ defaultScope: scope.optional(), exclusionMode: z.enum(['sha_set', 'this_copy_only']).optional() })
  .strict()
  .refine((b) => b.defaultScope !== undefined || b.exclusionMode !== undefined);

const groupSchema = z
  .object({
    name: z
      .string()
      .transform((s) => s.trim())
      .pipe(z.string().min(1).max(MAX_GROUP_NAME_LENGTH)),
    kind: z.enum(['mirror_set', 'lineage', 'custom']),
    repositoryIds: z.array(id).min(2).max(MAX_GROUP_REPOS),
  })
  .strict();

const invalidBody = () => new ConnectionError(400, 'invalid_body');

/**
 * `/api/repos/*`: the repository list and its settings (owner only, like every route under it). The writes only change how the
 * stored data is read: commit scope per repository, exclusion, groups. Nothing here calls a provider.
 */
export function repoRoutes(db: DbExecutor, requireOwner: MiddlewareHandler<ApiEnv>): Hono<ApiEnv> {
  const r = new Hono<ApiEnv>();

  r.get('/', (c) => c.json(listRepos(db)));

  r.put('/settings', requireOwner, (c) =>
    handle(c, async () => {
      const parsed = settingsSchema.safeParse(await jsonBody(c));
      if (!parsed.success) throw invalidBody();
      const { defaultScope, exclusionMode } = parsed.data;
      return c.json(
        updateRepoSettings(db, {
          ...(defaultScope !== undefined ? { defaultScope } : {}),
          ...(exclusionMode !== undefined ? { exclusionMode } : {}),
        }),
      );
    }),
  );

  r.post('/groups', requireOwner, (c) =>
    handle(c, async () => {
      const parsed = groupSchema.safeParse(await jsonBody(c));
      if (!parsed.success) throw invalidBody();
      try {
        return c.json(createRepoGroup(db, parsed.data), 201);
      } catch (err) {
        if (err instanceof UnknownRepositoryError) throw new ConnectionError(404, 'repository_not_found');
        if (err instanceof GroupMembershipConflictError) throw new ConnectionError(409, 'group_conflict');
        if (err instanceof RangeError) throw invalidBody();
        throw err;
      }
    }),
  );

  r.delete('/groups/:id', requireOwner, (c) =>
    handle(c, async () => {
      await jsonBody(c);
      const groupId = c.req.param('id');
      if (groupId.length > MAX_ID_LENGTH || !deleteRepoGroup(db, groupId)) return c.json({ error: 'not_found' }, 404);
      return c.body(null, 204);
    }),
  );

  r.patch('/:id', requireOwner, (c) =>
    handle(c, async () => {
      const parsed = patchSchema.safeParse(await jsonBody(c));
      if (!parsed.success) throw invalidBody();
      const repoId = c.req.param('id');
      const { scope: s, excluded } = parsed.data;
      const item =
        repoId.length > MAX_ID_LENGTH
          ? undefined
          : patchRepo(db, repoId, { ...(s !== undefined ? { scope: s } : {}), ...(excluded !== undefined ? { excluded } : {}) });
      if (item === undefined) return c.json({ error: 'not_found' }, 404);
      return c.json(item);
    }),
  );

  return r;
}
