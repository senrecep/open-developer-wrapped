import { Hono } from 'hono';
import type { ConnectionsService } from '../../connections/service.js';
import type { ApiEnv } from '../env.js';

/** `GET /api/providers`: enabled providers and their auth methods (availability reflects the configured OAuth app). */
export function providerRoutes(service: ConnectionsService): Hono<ApiEnv> {
  const r = new Hono<ApiEnv>();
  r.get('/', (c) => c.json({ providers: service.listProviders() }));
  return r;
}
