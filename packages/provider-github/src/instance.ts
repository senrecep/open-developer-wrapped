// The deployment an adapter talks to: github.com (cloud) or one GitHub Enterprise Server instance. Everything that
// differs between the two lives here, so the adapter, transport and auth code stay shared.
import { AUTH_ORIGIN, githubManifest } from './manifest.js';
import type { ProviderManifest } from './sdk-seam.js';
import { CLOUD_LAYOUT, type TransportLayout } from './transport.js';

export interface GithubInstance {
  /** 'cloud' for github.com, 'ghes' for GitHub Enterprise Server. */
  kind: 'cloud' | 'ghes';
  manifest: ProviderManifest;
  /** REST prefix, GraphQL path and persisted documents. */
  layout: TransportLayout;
  /** Origin of the OAuth endpoints (`/login/oauth/...`, `/login/device/code`). */
  authOrigin: string;
  /** Domain of the noreply commit addresses (`<id>+<login>@<domain>`). */
  noreplyDomain: string;
}

export const CLOUD_INSTANCE: GithubInstance = Object.freeze({
  kind: 'cloud',
  manifest: githubManifest,
  layout: CLOUD_LAYOUT,
  authOrigin: AUTH_ORIGIN,
  noreplyDomain: 'users.noreply.github.com',
});
