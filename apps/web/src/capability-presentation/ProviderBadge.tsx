import { providerInitials, providerLabel } from "./index";

/**
 * A provider mark drawn inline: a square (2px corners, like every other frame) with the provider's initials. No logo image is fetched from
 * anywhere, so Wrapped pages make no outbound request and the CSP stays at img-src 'self'.
 */
export function ProviderBadge({ providerId, displayName, size = 44 }: { providerId: string; displayName?: string; size?: number }) {
  const label = displayName === undefined ? providerLabel(providerId) : providerLabel(providerId, displayName);
  const initials = displayName === undefined ? providerInitials(providerId) : providerInitials(providerId, displayName);
  return (
    <svg className="provider-badge" role="img" aria-label={label} width={size} height={size} viewBox="0 0 44 44" focusable="false">
      <rect className="provider-badge-bg" x="1" y="1" width="42" height="42" rx="2" />
      <text className="provider-badge-text" x="22" y="27.5" textAnchor="middle">{initials}</text>
    </svg>
  );
}
