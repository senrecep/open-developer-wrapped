> **DRAFT - requires legal review before publication.** A template of the parties a hosted ODW instance sends data
> to. Fill in the `<placeholders>`, remove rows for features you do not turn on, have it reviewed, then publish it
> with your privacy policy. ODW does not serve this file.

# Subprocessors and data recipients

Last updated: `<date>`

## Processors acting for `<operator legal name>`

| Recipient | Role | Data it receives | When | Location |
|---|---|---|---|---|
| `<hosting provider>` | Runs the server and stores the database | Everything listed in the privacy policy | Always | `<region>` |
| `<CDN or reverse proxy provider>` | Delivers pages and caches public lookup answers for up to 10 minutes | Requests, including the visitor's IP address; cached public lookup answers | If a CDN is used | `<region>` |
| `<backup or object storage provider>` | Stores database backups or replicas | A full copy of the database (encrypted credentials included) | If off-site backups or replication are used | `<region>` |
| Cloudflare, Inc. (Turnstile) | Bot check on the lookup page | The challenge token and the instance's secret key, sent by the server; the visitor's browser loads the challenge from `challenges.cloudflare.com` | With the bot check on (required on https) | `<as reviewed>` |
| `<Umami operator: self-hosted by us, or a hosted Umami provider>` | Usage counts | An event name only, sent by the server; no IP address, browser string, referrer or username | Only with `ODW_ANALYTICS_SINK=umami` | `<region>` |
| `<email or support tool, if any>` | Answering requests sent to `<operator contact>` | What the person writes | If used | `<region>` |

## Sources the service reads from (not processors)

These providers are read with read-only requests; the service writes nothing to them. A visitor's IP address is not
sent to them: the server makes the request.

| Provider | What is read | With which access |
|---|---|---|
| GitHub | The public profile activity of a looked-up account; a signed-in user's own account | An instance token without scopes for lookups; the user's own read-only sign-in token for their own refresh |
| GitLab (gitlab.com) | The public event feed of a looked-up account; a signed-in user's own account | No token for lookups; the user's own read-only sign-in token for their own refresh |
| Bitbucket Cloud | A signed-in user's own account, repositories, pull requests and commits of one year | Only the user's own read-only sign-in token. There is no lookup of other Bitbucket accounts. |

Sign-in with any of them is OAuth: the provider learns that its user signed in to this instance.
