// Capability gates (§10.9): whether a metric can be computed for a set of connections, and why not.
import { notCollected, unavailable, type Availability, type CapabilityKey, type CapabilityState, type ConnectionId } from '@odw/domain';
import type { AliasIndex } from './canonical.js';
import type { AnalyticsInput, ConnectionInfo } from './types.js';

export type GateFailure = Extract<Availability<never>, { status: 'unavailable' | 'not_collected' }>;

/** A connection is identity-unresolved when no confirmed alias can match its data: no account for its provider, no email. */
export function isIdentityUnresolved(c: ConnectionInfo, aliases: AliasIndex): boolean {
  return aliases.emails.size === 0 && !aliases.providersWithAccount.has(c.providerId);
}

export function capabilityState(input: AnalyticsInput, connectionId: ConnectionId, cap: CapabilityKey): CapabilityState | undefined {
  return input.capabilities[connectionId]?.states[cap];
}

/** A missing capability state counts as unsupported. */
export function supports(input: AnalyticsInput, connectionId: ConnectionId, cap: CapabilityKey): boolean {
  const s = capabilityState(input, connectionId, cap);
  return s !== undefined && s.support !== 'unavailable';
}

export interface Gate {
  /** null when at least one synced, identity-resolved connection supports the capability. */
  check: (cap: CapabilityKey, connections?: readonly ConnectionInfo[]) => GateFailure | null;
  /** Synced, identity-resolved connections that support the capability. */
  usable: (cap: CapabilityKey, connections?: readonly ConnectionInfo[]) => ConnectionInfo[];
}

export function buildGate(input: AnalyticsInput, selected: readonly ConnectionInfo[], aliases: AliasIndex): Gate {
  const resolvedOf = (conns: readonly ConnectionInfo[]): ConnectionInfo[] =>
    conns.filter((c) => c.lastSuccessfulSyncAt !== null && !isIdentityUnresolved(c, aliases));
  const check = (cap: CapabilityKey, connections: readonly ConnectionInfo[] = selected): GateFailure | null => {
    const synced = connections.filter((c) => c.lastSuccessfulSyncAt !== null);
    if (synced.length === 0) return notCollected('not_synced_yet') as GateFailure;
    const resolved = resolvedOf(connections);
    if (resolved.length === 0) return unavailable('identity_unresolved') as GateFailure;
    if (resolved.some((c) => supports(input, c.connectionId, cap))) return null;
    const first = resolved[0];
    const reason = first === undefined ? undefined : capabilityState(input, first.connectionId, cap)?.reason;
    return unavailable(reason ?? 'provider_does_not_support') as GateFailure;
  };
  const usable = (cap: CapabilityKey, connections: readonly ConnectionInfo[] = selected): ConnectionInfo[] =>
    resolvedOf(connections).filter((c) => supports(input, c.connectionId, cap));
  return { check, usable };
}

/** Runs `fn` only when the gate passes. */
export function gated<T>(failure: GateFailure | null, fn: () => Availability<T>): Availability<T> {
  return failure ?? fn();
}
