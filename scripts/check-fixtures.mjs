#!/usr/bin/env node
// Fixture deny-list (report section 9.7 step 8, issue 15). Provider fixtures must be synthetic or redacted by the
// recorder, so every file under a `fixtures/` directory is scanned for things that must never be committed:
//
//   - provider token shapes: ghp_/gho_/ghu_/ghs_/ghr_, github_pat_, glpat-, Atlassian ATATT;
//   - PEM private key blocks;
//   - email addresses outside the reserved example domains (example.com, example.org, example.invalid and their
//     subdomains); GitHub noreply addresses are allowed only with octocat-N style local parts, in both noreply forms
//     (`octocat-1@users.noreply.github.com` and `123+octocat-1@users.noreply.github.com`);
//   - IPv4 addresses outside the documentation ranges 192.0.2.0/24, 198.51.100.0/24 and 203.0.113.0/24;
//   - `Authorization` / `Proxy-Authorization` and `Cookie` / `Set-Cookie` headers, in header-name position only
//     (a `Vary: Accept, Authorization` value is fine).
//
// Scanned: the repository `fixtures/` directory, `e2e/fixtures/`, and every directory named `fixtures` below
// packages/ and apps/ (node_modules, dist and build output excluded).
//
//   node scripts/check-fixtures.mjs            (root: $ODW_GUARD_ROOT or the current directory)
//
// Findings print file, line, rule and a masked excerpt; a matched secret is never printed in full.
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const SKIP_DIRS = new Set(["node_modules", "dist", ".git", "coverage", "test-results", "playwright-report", ".omc"]);
/** Inside a fixtures dir everything is fixture data (a `fixtures/coverage/` folder included); only these are skipped. */
const SKIP_IN_FIXTURES = new Set(["node_modules", ".git"]);
const SEARCH_ROOTS = ["packages", "apps"];
const DIRECT_ROOTS = ["fixtures", "e2e/fixtures"];

/** Reserved example domains (RFC 2606 / RFC 6761); subdomains are reserved too. */
const EXAMPLE_DOMAINS = ["example.com", "example.org", "example.invalid"];
const NOREPLY_DOMAIN = "users.noreply.github.com";
/** Synthetic GitHub logins: `octocat` or `octocat-N`, optionally with the `<id>+` prefix of the newer noreply form. */
const NOREPLY_LOCAL = /^(?:\d+\+)?octocat(?:-\d+)?$/i;

/** Pattern rules applied to whole file text. Every regex is global; `report` masks what gets printed. */
const TOKEN_RULES = [
  { rule: "github-token", re: /(?:ghp_|gho_|ghu_|ghs_|ghr_)[A-Za-z0-9]{20,}/g },
  { rule: "github-fine-grained-pat", re: /github_pat_[A-Za-z0-9_]{20,}/g },
  { rule: "gitlab-token", re: /glpat-[A-Za-z0-9_-]{20,}/g },
  { rule: "atlassian-token", re: /ATATT[A-Za-z0-9_-]{20,}/g },
  { rule: "private-key", re: /-----BEGIN [A-Z ]*PRIVATE KEY-----/g },
];

// Common local-part characters; the domain needs an alphabetic TLD, so `pkg@1.2.3` is no email.
const EMAIL = /[A-Za-z0-9._%+-]+@((?:[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?\.)+[A-Za-z]{2,63})(?![A-Za-z0-9-])/g;
// Four dotted octets not embedded in a longer dotted number (so `1.2.3.4.5` and `v10.0.0.1.2` are skipped).
const IPV4 = /(?<![\d.])(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})(?!\.?\d)/g;
// Header-name position: start of line or after `{`, `,`, whitespace or a quote; optional closing quote; then `:` or `=`.
const HEADER = /(?:^|(?<=[\s{,"'[]))((?:proxy-)?authorization|cookie|set-cookie)["']?\s*[:=]/gim;
// HAR-style header objects: {"name": "Authorization", "value": "..."}.
const HAR_HEADER = /"name"\s*:\s*"((?:proxy-)?authorization|cookie|set-cookie)"/gi;

const DOC_NETS = [
  [192, 0, 2],
  [198, 51, 100],
  [203, 0, 113],
];

/** True for an address in 192.0.2.0/24, 198.51.100.0/24 or 203.0.113.0/24. */
export function isDocumentationIPv4(octets) {
  return DOC_NETS.some(([a, b, c]) => octets[0] === a && octets[1] === b && octets[2] === c);
}

/** True when an email address may appear in a fixture. */
export function isAllowedEmail(address) {
  const at = address.lastIndexOf("@");
  if (at <= 0) return false;
  const local = address.slice(0, at);
  const domain = address.slice(at + 1).toLowerCase();
  if (EXAMPLE_DOMAINS.some((d) => domain === d || domain.endsWith(`.${d}`))) return true;
  if (domain === NOREPLY_DOMAIN) return NOREPLY_LOCAL.test(local);
  return false;
}

/** Shows enough of a match to locate it without reproducing a secret or a personal address. */
export function mask(rule, text) {
  if (rule === "email") {
    const at = text.lastIndexOf("@");
    return `${text.slice(0, 1)}***@${text.slice(at + 1)}`;
  }
  if (rule === "ipv4") return `${text.split(".")[0]}.x.x.x`;
  if (rule === "credential-header" || rule === "private-key") return text;
  return `${text.slice(0, 4)}***(${text.length} chars)`;
}

function lineAt(text, index) {
  let line = 1;
  for (let i = text.indexOf("\n"); i !== -1 && i < index; i = text.indexOf("\n", i + 1)) line++;
  return line;
}

/**
 * Deny-list findings in one file's text: `{ rule, line, excerpt }`, ordered by position. `excerpt` is masked.
 */
export function scanText(text) {
  const hits = [];
  const add = (rule, index, matched) =>
    hits.push({ rule, index, line: lineAt(text, index), excerpt: mask(rule, matched) });

  for (const { rule, re } of TOKEN_RULES) {
    for (const m of text.matchAll(re)) add(rule, m.index, m[0]);
  }
  for (const m of text.matchAll(EMAIL)) {
    const address = m[0].replace(/^\.+/, "");
    const index = m.index + (m[0].length - address.length);
    // `git@host:owner/repo` is an SCP-style SSH remote (the `ssh_url` field of repository payloads), not a mailbox.
    if (address.startsWith("git@") && text[index + address.length] === ":") continue;
    if (!isAllowedEmail(address)) add("email", index, address);
  }
  for (const m of text.matchAll(IPV4)) {
    const octets = m.slice(1, 5).map(Number);
    if (octets.some((o) => o > 255)) continue;
    if (!isDocumentationIPv4(octets)) add("ipv4", m.index, m[0]);
  }
  for (const m of text.matchAll(HEADER)) add("credential-header", m.index, m[1]);
  for (const m of text.matchAll(HAR_HEADER)) add("credential-header", m.index, m[1]);

  hits.sort((a, b) => a.index - b.index || a.rule.localeCompare(b.rule));
  return hits.map(({ rule, line, excerpt }) => ({ rule, line, excerpt }));
}

function listFiles(dir, out) {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const e of entries) {
    const full = join(dir, e.name);
    if (e.isDirectory()) {
      if (!SKIP_IN_FIXTURES.has(e.name)) listFiles(full, out);
    } else if (e.isFile()) {
      out.push(full);
    }
  }
  return out;
}

function findFixtureDirs(dir, out) {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const e of entries) {
    if (!e.isDirectory() || SKIP_DIRS.has(e.name)) continue;
    const full = join(dir, e.name);
    if (e.name === "fixtures") out.push(full);
    else findFixtureDirs(full, out);
  }
  return out;
}

/** Every fixture file below `root`, as sorted POSIX paths relative to `root`. */
export function fixtureFiles(root) {
  const dirs = [];
  for (const d of DIRECT_ROOTS) {
    const full = join(root, d);
    if (existsSync(full) && statSync(full).isDirectory()) dirs.push(full);
  }
  for (const r of SEARCH_ROOTS) findFixtureDirs(join(root, r), dirs);
  const files = new Set();
  for (const d of dirs) for (const f of listFiles(d, [])) files.add(relative(root, f).split(sep).join("/"));
  return [...files].sort();
}

/** All deny-list findings below `root`: `{ file, rule, line, excerpt }`. */
export function findViolations(root) {
  const out = [];
  for (const file of fixtureFiles(root)) {
    // latin1 keeps every byte, so binary files are scanned too instead of being skipped.
    const text = readFileSync(join(root, file), "latin1");
    for (const hit of scanText(text)) out.push({ file, ...hit });
  }
  return out;
}

export function run(root) {
  const files = fixtureFiles(root);
  const violations = findViolations(root);
  if (violations.length > 0) {
    for (const v of violations) console.error(`${v.file}:${v.line}: ${v.rule} (${v.excerpt})`);
    console.error(`check-fixtures: ${violations.length} finding(s) in ${files.length} fixture file(s)`);
    return 1;
  }
  console.log(`check-fixtures: ok (${files.length} fixture file(s) scanned)`);
  return 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  process.exit(run(process.env.ODW_GUARD_ROOT ?? process.cwd()));
}
