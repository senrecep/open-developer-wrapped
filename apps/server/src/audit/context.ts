// Request context for the audit log (plan §11): who made the request and from where, carried through async calls so
// a service several layers below the route (connections, credential refresh) records the same request id and actor.
// Outside a request (scheduled jobs, the CLI) there is no context and the actor is `system`.
import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import type { AuditUserAgentClass } from '@odw/db';

export interface AuditActor {
  kind: 'owner' | 'user';
  id: string;
}

export interface AuditRequestContext {
  requestId: string;
  /** Client address as resolved for the login throttle (trusted proxies honoured); undefined when unknown. */
  ip: string | undefined;
  userAgentClass: AuditUserAgentClass;
  /** Set once a session guard has identified the caller; null for anonymous requests. */
  actor: AuditActor | null;
}

const storage = new AsyncLocalStorage<AuditRequestContext>();

/** The context of the request being served, or undefined outside one. */
export function currentAuditContext(): AuditRequestContext | undefined {
  return storage.getStore();
}

/** Runs `fn` with a fresh context for one request. */
export function runWithAuditContext<T>(init: Pick<AuditRequestContext, 'ip' | 'userAgentClass'>, fn: () => T): T {
  return storage.run({ requestId: randomUUID(), ip: init.ip, userAgentClass: init.userAgentClass, actor: null }, fn);
}

/** Records the signed-in caller on the current request's context (no-op outside a request). */
export function setAuditActor(user: { id: string; role: string }): void {
  const ctx = storage.getStore();
  if (ctx !== undefined) ctx.actor = { kind: user.role === 'owner' ? 'owner' : 'user', id: user.id };
}

const BOT = /bot|crawl|spider|slurp|preview|fetcher|monitor|headless/i;
const CLI = /^(curl|wget|httpie|python-requests|python-urllib|aiohttp|node-fetch|node|undici|go-http-client|okhttp|java|libwww-perl|powershell|insomnia|postman)/i;

/**
 * Coarse user-agent class: the full header is never stored. Bots first (their strings often also start with
 * `Mozilla/5.0`), then command-line and library clients, then browsers.
 */
export function classifyUserAgent(ua: string | undefined): AuditUserAgentClass {
  if (ua === undefined || ua.trim() === '') return 'unknown';
  if (BOT.test(ua)) return 'bot';
  if (CLI.test(ua.trim())) return 'cli';
  if (/^Mozilla\/\d/.test(ua)) return 'browser';
  return 'unknown';
}
