// The built-in privacy policy (ODW_PUBLIC_LOOKUP=on without ODW_PRIVACY_FILE): rendered once at startup from the
// operator's env and the features that are actually on. Every retention period stated here is a constant of the code
// (lookup/service.ts LOOKUP_LIMITS, jobs/maintenance.ts); change both together.
import type { LookupContact } from '../config.js';
import { AUDIT_RAW_IP_RETENTION_DAYS, AUDIT_RETENTION_MONTHS, UNUSED_TOKEN_DAYS } from '../jobs/maintenance.js';
import { LOOKUP_LIMITS } from '../lookup/service.js';
import { escapeHtml } from './spa.js';

export interface PrivacyPageInput {
  /** ODW_PUBLIC_URL origin, no trailing slash. */
  publicOrigin: string;
  operatorName?: string;
  operatorContact?: LookupContact;
  /** Display names of the configured OAuth sign-in providers (empty: no sign-in for visitors). */
  signInProviders: readonly string[];
  gitlab: boolean;
  bitbucket: boolean;
  turnstile: boolean;
  analytics: boolean;
  auditRawIp: boolean;
  /** Days of dated backups kept, or null without ODW_BACKUP_DIR. */
  backupRetentionDays: number | null;
}

const HOUR_MS = 3_600_000;
const STYLE = `:root{color-scheme:light dark;--ink:#1c1b19;--muted:#5f5b53;--line:#ddd8cc;--bg:#f7f3ea;--accent:#9a3412}
@media (prefers-color-scheme:dark){:root{--ink:#ece8df;--muted:#a8a296;--line:#3a372f;--bg:#16150f;--accent:#fb923c}}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--ink);font:16px/1.65 system-ui,-apple-system,"Segoe UI",sans-serif}
main{max-width:46rem;margin:0 auto;padding:3rem 1.25rem 4rem}
h1,h2{font-family:Georgia,"Times New Roman",serif;font-weight:600;line-height:1.2}
h1{font-size:2.25rem;margin:.25rem 0 1rem}
h2{font-size:1.4rem;margin:2.5rem 0 .75rem;padding-top:1rem;border-top:1px solid var(--line)}
a{color:var(--accent);text-underline-offset:2px}
.kicker{color:var(--muted);font-size:.9rem}
.kicker a{color:inherit}
table{border-collapse:collapse;width:100%;font-size:.92rem}
.table{overflow-x:auto}
th,td{text-align:left;vertical-align:top;padding:.55rem .6rem;border-bottom:1px solid var(--line)}
th{color:var(--muted);font-weight:600}`;

function contactLink(c: LookupContact): string {
  const href = c.kind === 'email' ? `mailto:${c.value}` : c.value;
  return `<a href="${escapeHtml(href)}">${escapeHtml(c.value)}</a>`;
}

/** The whole HTML document; every operator value is escaped. */
export function renderPrivacyPage(p: PrivacyPageInput): string {
  const operator = escapeHtml(p.operatorName ?? 'the operator of this instance');
  const origin = escapeHtml(p.publicOrigin);
  const erasure = `<a href="${origin}/privacy/erasure">${origin}/privacy/erasure</a>`;
  const contact = p.operatorContact === undefined ? undefined : contactLink(p.operatorContact);
  const signIn = p.signInProviders.length > 0;
  const hosts = ['GitHub', ...(p.gitlab ? ['GitLab (gitlab.com)'] : [])];
  const currentHours = LOOKUP_LIMITS.currentStaleMs / HOUR_MS;
  const pastDays = LOOKUP_LIMITS.pastYearMs / (24 * HOUR_MS);
  const loginHours = LOOKUP_LIMITS.loginMs / HOUR_MS;
  const pruneMinutes = LOOKUP_LIMITS.pruneEveryMs / 60_000;

  const rows: string[][] = [
    [
      `Public activity read from ${hosts.join(' and ')}: account id, login, profile link, contribution calendar, the provider's activity counts, names and commit counts of public repositories`,
      'Developers who are looked up',
      'Show the summary that was asked for',
      `Current year: ${currentHours} hours. A past year: up to ${pastDays} days. An unknown login or an organization: ${loginHours} hour. Expired copies are deleted every ${pruneMinutes} minutes.`,
    ],
    ['Block entry: provider, account id, reason, time', 'Developers who asked to be removed', 'Keep the account out of the lookup', 'Until the block is lifted.'],
    ...(signIn
      ? [
          [
            'Account of a signed-in user: provider account id, display name, encrypted access and refresh tokens, sessions; claimed and own reports. A report the user publishes is public at its link until they unpublish it.',
            'Signed-in users',
            'Sign-in and their own reports',
            `Until the user deletes the account. Tokens unused for ${UNUSED_TOKEN_DAYS} days are deleted.`,
          ],
        ]
      : []),
    [
      'Audit records: time, action, outcome, the account id of a signed-in user or of the developer looked up, request id, a coarse client class, a keyed hash of the IP address',
      'Visitors, users and developers who are looked up',
      'Security and abuse prevention',
      `${AUDIT_RETENTION_MONTHS} months.`,
    ],
    ...(p.auditRawIp ? [['Raw IP address in the audit records', 'Visitors and users', 'Abuse investigation', `${AUDIT_RAW_IP_RETENTION_DAYS} days.`]] : []),
    ['Rate-limit counters: a keyed hash of the IP address', 'Visitors', 'Limit lookups per address per day', 'One day.'],
    ...(p.analytics
      ? [['Usage events: an event name and, for some events, the kind of link or provider involved, sent by the server without the IP address, browser string or page address', 'Visitors', 'Count how the service is used', 'As kept by the analytics service.']]
      : []),
    ...(p.backupRetentionDays !== null
      ? [['Database backups', 'All of the above', 'Recovery after a failure', `The last ${p.backupRetentionDays} backups (at most one per day).`]]
      : []),
  ];
  const table = rows.map((r) => `<tr>${r.map((cell) => `<td>${cell}</td>`).join('')}</tr>`).join('\n');

  const recipients = [
    ...hosts.map((h) => `<li>${h}: the service reads public activity with read-only requests from its own server, so your IP address is not sent; nothing is written.</li>`),
    ...(p.bitbucket ? ['<li>Bitbucket Cloud: only a signed-in user\'s own account, read with their own read-only access. Other Bitbucket accounts cannot be looked up.</li>'] : []),
    ...(signIn ? [`<li>Sign-in providers (${p.signInProviders.map(escapeHtml).join(', ')}): signing in uses OAuth, so the provider learns that you signed in to this instance.</li>`] : []),
    ...(p.turnstile ? ['<li>Cloudflare Turnstile: the lookup page loads a bot check from Cloudflare, and Cloudflare receives your IP address and browser data from it. This server sends Cloudflare only the challenge token.</li>'] : []),
    ...(p.analytics ? ['<li>The analytics service chosen by the operator: receives the usage events above from this server.</li>'] : []),
  ];

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Privacy policy · Open Developer Wrapped</title>
<style>
${STYLE}
</style>
</head>
<body>
<main>
<p class="kicker"><a href="${origin}/">Open Developer Wrapped</a> · ${origin}</p>
<h1>Privacy policy</h1>

<h2>Who is responsible</h2>
<p>This instance of Open Developer Wrapped at ${origin} is run by ${operator} ("we"). ${
    contact === undefined ? 'For privacy questions and requests, contact the operator of this instance.' : `For privacy questions and requests, contact ${contact}.`
  }</p>
<p>Open Developer Wrapped is open-source software. Its authors do not run this instance and receive no data from it.</p>

<h2>What this service does</h2>
<p>Anyone can type a developer's username and see a summary of that account's public activity in one year: a contribution calendar, the provider's own counts of commits, pull requests, reviews and issues, and the public repositories with the most commits.${
    signIn ? ' People who sign in with their provider account can see and manage their own report.' : ''
  } The service never ranks, compares or scores anyone.</p>

<h2>What we process, why, and for how long</h2>
<div class="table"><table>
<tr><th>Data</th><th>Whose</th><th>Purpose</th><th>Kept</th></tr>
${table}
</table></div>

<h2>Legal basis</h2>
<p>We process this data on the basis of our legitimate interest under applicable data protection law: showing a summary of public activity that was asked for, and keeping the service safe.${
    signIn ? ' For signed-in users, we process their account to provide the features they asked for.' : ''
  } You can object at any time; see Removing your data.</p>

<h2>Who receives data</h2>
<ul>
${recipients.join('\n')}
</ul>

<h2>Your rights</h2>
<p>You can ask for access to, rectification or erasure of your data, restriction of its processing, or object to it, and you can complain to your data protection authority.${
    contact === undefined ? '' : ` Write to ${contact}.`
  }</p>

<h2>Removing your data</h2>
<p>To take an account out of the lookup, see ${erasure}.${signIn ? ' A signed-in user can also delete their account in the account settings.' : ''}</p>

<h2>Cookies</h2>
<p>${
    signIn
      ? 'People who sign in get a session cookie, and the sign-in flow sets short-lived cookies that protect the OAuth exchange. These are strictly necessary. Visitors who do not sign in get no cookie from this service.'
      : 'This service sets no cookie for visitors.'
  } There are no advertising cookies.${p.analytics ? ' Usage counting sets no cookie.' : ''}</p>

<h2>Changes</h2>
<p>We post changes on this page.</p>
</main>
</body>
</html>
`;
}
