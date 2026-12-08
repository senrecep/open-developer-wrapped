import type { DisconnectResponse } from "../api-client";
import { manualRevokeHelp } from "../capability-presentation";
import type { Notice } from "../components/Notices";

export type DisconnectNotice = Omit<Notice, "id">;

/**
 * Why the credential may still work after a disconnect that did not revoke it. Every text says plainly that the
 * credential stays (or may stay) valid until the user revokes it, so nobody assumes the token is dead.
 */
function notRevokedText(revoke: DisconnectResponse["revoke"], providerName: string): string {
  switch (revoke) {
    case "not_supported":
      return `${providerName} does not let this server revoke the credential. It stays valid until you revoke it.`;
    case "failed":
      return `Revoking the credential at ${providerName} failed. It may still be valid until you revoke it.`;
    case "no_credentials":
      return `This server held no credential for this connection any more, so it had nothing to revoke at ${providerName}. Access you granted earlier may still be listed there. It may still be valid until you revoke it.`;
    case "skipped_instance_changed":
      return `The credential was not revoked: this connection belongs to a different ${providerName} instance than the one this server is now configured for, so ODW sent it nowhere. It stays valid until you revoke it on that instance.`;
    default:
      // A result this client does not know yet: never claim the credential is gone.
      return `The credential may not have been revoked at ${providerName}. It may still be valid until you revoke it.`;
  }
}

/**
 * The notice shown after a disconnect. When the credential was not revoked, it carries the manual-revoke steps and a
 * link to the settings page on the connection's own instance (from the response, so a self-managed instance is never
 * sent to the hosted service).
 */
export function disconnectNotice(result: DisconnectResponse, providerId: string, providerName: string, login: string): DisconnectNotice {
  const pending = result.walCheckpoint === "pending";
  const data = result.dataDeleted
    ? `Its synced data was deleted.${pending ? " Erasing it fully from disk finishes within a day." : ""}`
    : `Its synced data was kept.${pending ? " The deleted credential is erased fully from disk within a day." : ""}`;
  if (result.revoke === "revoked") return { tone: "ok", text: `Disconnected ${login}. The credential was revoked at ${providerName}. ${data}` };
  const help = manualRevokeHelp(providerId, result.instanceBaseUrl);
  const notice: DisconnectNotice = { tone: "info", text: `Disconnected ${login}. ${data} ${notRevokedText(result.revoke, providerName)} ${help.text}` };
  if (help.url) notice.link = { href: help.url, label: "Open settings" };
  return notice;
}
