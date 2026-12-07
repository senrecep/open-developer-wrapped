// Licence policy for the dependency tree (report section 14.2.1, P6 licence audit). Input is the JSON printed by
// `pnpm -r licenses list --json` (with `--prod` for the production closure): an object keyed by licence, each value a
// list of `{ name, versions[], paths[], license }`. Without `-r` pnpm prints `{}` at the workspace root, so an empty
// production list is treated as an error by the caller, never as a pass.
//
// A licence string is read as an SPDX expression: `A OR B` passes when any option passes, `A AND B` only when every
// part passes, and parentheses group. AND binds tighter than OR, as in the SPDX specification. Everything that is not
// a plain allow-listed identifier fails closed: UNKNOWN, UNLICENSED, "SEE LICENSE IN ...", `+` suffixes, `WITH`
// exceptions, LicenseRef-* and malformed expressions included. A failing package is reviewed by hand and the policy
// changed deliberately, never widened by the parser.

/** Licences allowed for anything distributed (the image and the built web app). */
export const PROD_ALLOWED = Object.freeze([
  "MIT",
  "ISC",
  "Apache-2.0",
  "BSD-2-Clause",
  "BSD-3-Clause",
  "0BSD",
  "BlueOak-1.0.0",
  "CC0-1.0",
  "Unlicense",
  "Python-2.0",
  // Climate Record redesign (maintainer acknowledgment required): the web fonts (@fontsource/ibm-plex-sans,
  // @fontsource/ibm-plex-mono, @fontsource/fraunces) and the vendored server raster TTFs are OFL-1.1 and bundled
  // unmodified; @resvg/resvg-js is MPL-2.0 (file-level copyleft) and is used unmodified as a prebuilt binary.
  "OFL-1.1",
  "MPL-2.0",
]);

/** Development-only packages are never distributed, so attribution licences are acceptable there as well. */
export const DEV_ALLOWED = Object.freeze([...PROD_ALLOWED, "CC-BY-4.0"]);

/** SPDX identifiers compare case-insensitively; the canonical spelling is kept for messages. */
function canonicalSet(list) {
  return new Map(list.map((id) => [id.toLowerCase(), id]));
}

const PROD_SET = canonicalSet(PROD_ALLOWED);
const DEV_SET = canonicalSet(DEV_ALLOWED);

class SpdxSyntaxError extends Error {}

/** Splits an expression into identifiers, operators and parentheses. */
function tokenize(expression) {
  const tokens = [];
  const re = /\s*(\(|\)|[^\s()]+)/gy;
  let m;
  let consumed = 0;
  while ((m = re.exec(expression)) !== null) {
    tokens.push(m[1]);
    consumed = re.lastIndex;
  }
  if (expression.slice(consumed).trim() !== "") throw new SpdxSyntaxError(`unexpected input in "${expression}"`);
  return tokens;
}

const OPERATORS = new Set(["or", "and", "with"]);

/**
 * Recursive-descent evaluation of `expr := and ("OR" and)*`, `and := atom ("AND" atom)*`,
 * `atom := "(" expr ")" | identifier`. Returns true when the expression is satisfied by `allowed`.
 * Every sub-expression is parsed even when the result is already known, so a malformed tail still fails.
 */
function evaluate(tokens, allowed) {
  let i = 0;
  const peek = () => tokens[i];
  const isOp = (t, op) => typeof t === "string" && t.toLowerCase() === op;

  function atom() {
    const t = tokens[i++];
    if (t === undefined) throw new SpdxSyntaxError("unexpected end of expression");
    if (t === "(") {
      const value = orExpr();
      if (tokens[i++] !== ")") throw new SpdxSyntaxError("missing closing parenthesis");
      return value;
    }
    if (t === ")" || OPERATORS.has(t.toLowerCase())) throw new SpdxSyntaxError(`unexpected "${t}"`);
    // `WITH <exception>` and `+` (or later) are outside the policy: fail closed, but keep parsing.
    if (isOp(peek(), "with")) {
      i++;
      const exception = tokens[i++];
      if (exception === undefined || exception === "(" || exception === ")") throw new SpdxSyntaxError("WITH needs an exception id");
      return false;
    }
    return allowed.has(t.toLowerCase());
  }

  function andExpr() {
    let value = atom();
    while (isOp(peek(), "and")) {
      i++;
      const right = atom();
      value = value && right;
    }
    return value;
  }

  function orExpr() {
    let value = andExpr();
    while (isOp(peek(), "or")) {
      i++;
      const right = andExpr();
      value = value || right;
    }
    return value;
  }

  const result = orExpr();
  if (i !== tokens.length) throw new SpdxSyntaxError(`unexpected "${tokens[i]}"`);
  return result;
}

/**
 * True when `expression` satisfies the allow-list of `scope` ("prod" or "dev"). Malformed expressions, empty strings
 * and non-strings are false.
 */
export function isLicenseAllowed(expression, scope) {
  if (typeof expression !== "string" || expression.trim() === "") return false;
  const allowed = scope === "prod" ? PROD_SET : scope === "dev" ? DEV_SET : null;
  if (allowed === null) throw new Error(`unknown scope "${scope}"`);
  try {
    return evaluate(tokenize(expression.trim()), allowed);
  } catch (err) {
    if (err instanceof SpdxSyntaxError) return false;
    throw err;
  }
}

/**
 * Flattens the pnpm licence JSON into `{ name, version, license }` entries, one per package version.
 * Throws on a shape that is not the pnpm one, so a pnpm output change cannot pass silently.
 */
export function flattenLicenseList(json) {
  if (json === null || typeof json !== "object" || Array.isArray(json)) throw new TypeError("licence list must be a JSON object keyed by licence");
  const out = [];
  for (const [key, entries] of Object.entries(json)) {
    if (!Array.isArray(entries)) throw new TypeError(`licence list entry "${key}" is not an array`);
    for (const entry of entries) {
      if (entry === null || typeof entry !== "object" || typeof entry.name !== "string") throw new TypeError(`licence list entry under "${key}" has no package name`);
      const license = typeof entry.license === "string" && entry.license !== "" ? entry.license : key;
      const versions = Array.isArray(entry.versions) && entry.versions.length > 0 ? entry.versions : ["unknown"];
      for (const version of versions) out.push({ name: entry.name, version: String(version), license });
    }
  }
  return out;
}

/**
 * Checks the production and development lists. A package that fails in production is reported once, with scope
 * "prod"; the development list (pnpm without --prod lists every dependency) adds only what is not already reported.
 * Returns `{ ok, violations: [{ name, version, license, scope }] }`, sorted for stable output.
 */
export function auditLicenses(prodJson, devJson) {
  const violations = [];
  const seen = new Set();
  for (const [scope, json] of [
    ["prod", prodJson],
    ["dev", devJson],
  ]) {
    for (const { name, version, license } of flattenLicenseList(json)) {
      const id = `${name}@${version}`;
      if (isLicenseAllowed(license, scope)) continue;
      if (seen.has(id)) continue;
      seen.add(id);
      violations.push({ name, version, license, scope });
    }
  }
  violations.sort((a, b) => (a.scope === b.scope ? cmp(`${a.name}@${a.version}`, `${b.name}@${b.version}`) : a.scope === "prod" ? -1 : 1));
  return { ok: violations.length === 0, violations };
}

/** Code-point comparison: identical on every machine and locale. */
export function cmp(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** Number of package versions in a pnpm licence list. */
export function countPackages(json) {
  return flattenLicenseList(json).length;
}

/** Version-pinned pnpm, as everywhere else in the repository (never a global pnpm). */
export const PNPM = ["-y", "pnpm@12.26.0"];

/**
 * Runs `pnpm -r licenses list [--prod] --json` in `root` and returns the parsed list. `-r` is required: at the
 * workspace root pnpm prints `{}` without it. `exec` is injectable for tests.
 */
export async function listLicenses(root, { prod }, exec) {
  const run = exec ?? (await import("node:child_process")).execFileSync;
  const args = [...PNPM, "-r", "licenses", "list", ...(prod ? ["--prod"] : []), "--json"];
  const stdout = run("npx", args, { cwd: root, encoding: "utf8", maxBuffer: 256 * 1024 * 1024, stdio: ["ignore", "pipe", "inherit"] });
  return parseLicenseOutput(String(stdout));
}

/** Parses pnpm's JSON output, tolerating text pnpm or npx may print before the JSON object. */
export function parseLicenseOutput(text) {
  const start = text.indexOf("{");
  if (start === -1) throw new Error("pnpm licenses list printed no JSON object");
  return JSON.parse(text.slice(start));
}
