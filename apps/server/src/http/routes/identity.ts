import { normalizeEmail } from '@odw/domain';
import { Hono, type Context } from 'hono';
import { z } from 'zod';
import { ConnectionError, DuplicateAlias, type AliasView, type IdentityStore, type SyncEnginePort } from '../../connections/ports.js';
import type { ApiEnv } from '../env.js';
import { handle, jsonBody } from './errors.js';

/** An alias as the review screen shows it: the stored alias plus how many commits it matches. */
export type AliasWithEvidence = AliasView & { evidenceCount: number };

/** Longest address RFC 5321 allows in a path. */
const MAX_EMAIL_LENGTH = 254;
const MAX_ALIAS_ID_LENGTH = 128;

/**
 * Shape check only: one `@`, a non-empty local part and domain, no whitespace or angle brackets. Git author emails
 * are free-form (noreply addresses, internal hosts), so nothing stricter is applied.
 */
const EMAIL_SHAPE = /^[^\s@<>]+@[^\s@<>]+$/;

const manualAliasSchema = z
  .object({
    kind: z.literal('email'),
    email: z
      .string()
      .max(MAX_EMAIL_LENGTH)
      .transform((s) => normalizeEmail(s))
      .refine((s) => EMAIL_SHAPE.test(s)),
  })
  .strict();

/**
 * `/api/identity/*`: alias review (confirm or reject the suggested identities used for attribution) and manual email
 * aliases. Every change re-runs attribution through `engine.reattribute()` (local data only, no provider calls) and
 * returns its result, so the dashboard read that follows already reflects the change.
 */
export function identityRoutes(identity: IdentityStore, engine: Pick<SyncEnginePort, 'reattribute'>): Hono<ApiEnv> {
  const r = new Hono<ApiEnv>();

  const withEvidence = (aliases: readonly AliasView[]): AliasWithEvidence[] => {
    const counts = identity.evidenceCounts();
    return aliases.map((a) => ({ ...a, evidenceCount: counts.get(a.id) ?? 0 }));
  };
  const one = (alias: AliasView): AliasWithEvidence => withEvidence([alias])[0] as AliasWithEvidence;

  r.get('/aliases', (c) => c.json({ aliases: withEvidence(identity.list()) }));

  r.post('/aliases', (c) =>
    handle(c, async () => {
      const parsed = manualAliasSchema.safeParse(await jsonBody(c));
      if (!parsed.success) throw new ConnectionError(400, 'invalid_alias');
      let alias: AliasView;
      try {
        alias = identity.add(parsed.data.email);
      } catch (err) {
        if (err instanceof DuplicateAlias) throw new ConnectionError(409, 'alias_exists');
        throw err;
      }
      const reattribution = engine.reattribute();
      return c.json({ alias: one(alias), reattribution }, 201);
    }),
  );

  r.post('/aliases/confirm-all', (c) =>
    handle(c, async () => {
      await emptyBody(c);
      const confirmed = identity.confirmAllSuggested();
      const reattribution = engine.reattribute();
      return c.json({ confirmed, aliases: withEvidence(identity.list()), reattribution });
    }),
  );

  for (const action of ['confirm', 'reject'] as const) {
    r.post(`/aliases/:id/${action}`, (c) =>
      handle(c, async () => {
        await emptyBody(c);
        const id = c.req.param('id');
        const ok = id.length > 0 && id.length <= MAX_ALIAS_ID_LENGTH && identity.setStatus(id, action === 'confirm' ? 'confirmed' : 'rejected');
        if (!ok) return c.json({ error: 'not_found' }, 404);
        const alias = identity.get(id);
        if (alias === undefined) return c.json({ error: 'not_found' }, 404);
        const reattribution = engine.reattribute();
        return c.json({ alias: one(alias), reattribution });
      }),
    );
  }

  return r;
}

/** Status changes take no body; one that is present must still be JSON (415/400 through the error mapping). */
async function emptyBody(c: Context): Promise<void> {
  await jsonBody(c);
}
