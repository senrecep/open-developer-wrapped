import { Hono } from 'hono';
import type { IdentityStore } from '../../connections/ports.js';
import type { ApiEnv } from '../env.js';

/** `/api/identity/*`: alias review (confirm or reject the suggested identities used for attribution). */
export function identityRoutes(identity: IdentityStore): Hono<ApiEnv> {
  const r = new Hono<ApiEnv>();

  r.get('/aliases', (c) => c.json({ aliases: identity.list() }));

  r.post('/aliases/confirm-all', (c) => c.json({ confirmed: identity.confirmAllSuggested() }));

  for (const action of ['confirm', 'reject'] as const) {
    r.post(`/aliases/:id/${action}`, (c) => {
      const id = c.req.param('id');
      const ok = id.length > 0 && id.length <= 128 && identity.setStatus(id, action === 'confirm' ? 'confirmed' : 'rejected');
      return ok ? c.json({ ok: true }) : c.json({ error: 'not_found' }, 404);
    });
  }

  return r;
}
