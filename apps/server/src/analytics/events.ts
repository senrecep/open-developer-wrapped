// Product analytics events (plan §14): a fixed vocabulary of funnel steps. The browser posts one of these names to
// `POST /_e`; nothing else of the request (no URL, referrer, user data, address or browser string) leaves the server.

export const ANALYTICS_EVENTS = [
  'landing_view',
  'lookup_submit',
  'report_view',
  'share_click',
  'login_start',
  'login_done',
  'outbound_click',
] as const;
export type AnalyticsEventName = (typeof ANALYTICS_EVENTS)[number];

/** Coarse destination of an outbound link: never the URL itself. */
export const OUTBOUND_TARGETS = ['provider', 'docs', 'repo'] as const;
export type OutboundTarget = (typeof OUTBOUND_TARGETS)[number];

/** One accepted event. `target` is present on `outbound_click` only. */
export interface AnalyticsEvent {
  name: AnalyticsEventName;
  target?: OutboundTarget;
}

const isEventName = (v: unknown): v is AnalyticsEventName => typeof v === 'string' && (ANALYTICS_EVENTS as readonly string[]).includes(v);
const isTarget = (v: unknown): v is OutboundTarget => typeof v === 'string' && (OUTBOUND_TARGETS as readonly string[]).includes(v);

/**
 * Allow-list projection of a beacon body `{ e, t? }`: the event name and, for `outbound_click`, its coarse target.
 * Every other field is dropped. Undefined when the name is unknown or an outbound click has no valid target.
 */
export function parseAnalyticsEvent(body: unknown): AnalyticsEvent | undefined {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) return undefined;
  const { e, t } = body as { e?: unknown; t?: unknown };
  if (!isEventName(e)) return undefined;
  if (e === 'outbound_click') return isTarget(t) ? { name: e, target: t } : undefined;
  return { name: e };
}

/**
 * Server-side operational event, never accepted from the browser (`parseAnalyticsEvent` does not know the name): a
 * lookup lane's instance quota dropped below ODW_LOOKUP_QUOTA_ALARM. Carries the lane's provider id and the remaining
 * request count only; no token, address or user data.
 */
export interface ProviderQuotaEvent {
  name: 'provider_quota';
  provider: string;
  remaining: number;
}

/** What the server forwards: a browser funnel event, or a server-side operational event. */
export type ForwardedEvent = AnalyticsEvent | ProviderQuotaEvent;

/** Forwards accepted events to the configured sink. Never throws and never waits on the network. */
export interface AnalyticsForwarder {
  forward(event: ForwardedEvent): void;
  /** Drops queued events and aborts the request in flight. */
  close(): Promise<void>;
}
