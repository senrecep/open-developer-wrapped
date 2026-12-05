// config_hash (§10, issue 63): FNV-1a-64 over the canonical JSON of the inputs that change what a number means.
import { normalizeEmail, type IdentityAlias } from '@odw/domain';
import { selectedConnections } from './selection.js';
import type { AnalyticsInput, AnalyticsParams } from './types.js';

type Json = null | boolean | number | string | Json[] | { [k: string]: Json };

/** JSON with object keys sorted at every level; arrays keep their order. */
export function canonicalJson(value: Json): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k] ?? null)}`).join(',')}}`;
}

const FNV_OFFSET = 0xcbf29ce484222325n;
const FNV_PRIME = 0x100000001b3n;
const MASK = 0xffffffffffffffffn;

/** FNV-1a 64-bit over the UTF-8 bytes of `s`, as 16 lowercase hex digits. */
export function fnv1a64(s: string): string {
  let h = FNV_OFFSET;
  for (const byte of new TextEncoder().encode(s)) {
    h ^= BigInt(byte);
    h = (h * FNV_PRIME) & MASK;
  }
  return h.toString(16).padStart(16, '0');
}

function aliasKey(a: IdentityAlias): string {
  switch (a.kind) {
    case 'email':
      return `email:${normalizeEmail(a.email)}`;
    case 'provider_account':
      return `account:${a.provider}:${a.instanceBaseUrl}:${a.externalUserId}`;
    case 'git_name':
      return `name:${a.name}`;
  }
}

/**
 * Covers scope + per-repo overrides, the selected connection ids, the confirmed alias set, timezone, weekStartsOn,
 * weekendDays and dateBasis. The period is deliberately not part of it, so two periods can be compared (§10.5).
 */
export function configHash(input: AnalyticsInput, params: AnalyticsParams): string {
  const overrides: { [k: string]: Json } = {};
  for (const k of Object.keys(params.repoScopeOverrides).sort()) {
    const v = params.repoScopeOverrides[k];
    if (v !== undefined) overrides[k] = v;
  }
  const payload: Json = {
    scope: params.scope,
    repoScopeOverrides: overrides,
    connectionIds: selectedConnections(input, params)
      .map((c) => c.connectionId as string)
      .sort(),
    aliases: [...new Set(input.aliases.filter((l) => l.status === 'confirmed').map((l) => aliasKey(l.alias)))].sort(),
    timezone: params.timezone,
    weekStartsOn: params.weekStartsOn,
    weekendDays: [...new Set(params.weekendDays)].sort((a, b) => a - b),
    dateBasis: params.dateBasis,
  };
  return fnv1a64(canonicalJson(payload));
}
