#!/usr/bin/env node
// Licence audit (P6). Production dependencies (the image and the built web app) must use a licence from the
// production allow-list (which includes OFL-1.1 fonts and the MPL-2.0 resvg binary, used unmodified); development-only
// dependencies may also use CC-BY-4.0. Policy and SPDX handling
// live in scripts/lib/licenses.mjs.
//
//   node scripts/check-licenses.mjs                                     (runs pnpm -r licenses list in the repo root)
//   node scripts/check-licenses.mjs --prod-file prod.json --dev-file dev.json   (pre-recorded lists, used by tests)
//
// Exits 1 on any violation, on an empty production list (the `pnpm licenses list` without `-r` trap) and on input
// that is not the pnpm licence JSON.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { auditLicenses, countPackages, listLicenses, parseLicenseOutput } from "./lib/licenses.mjs";

export async function run(argv, root) {
  const { values } = parseArgs({
    args: argv,
    options: { "prod-file": { type: "string" }, "dev-file": { type: "string" } },
    strict: true,
  });
  const load = async (file, prod) => (file !== undefined ? parseLicenseOutput(readFileSync(resolve(file), "utf8")) : listLicenses(root, { prod }));
  const prod = await load(values["prod-file"], true);
  const dev = await load(values["dev-file"], false);

  const prodCount = countPackages(prod);
  if (prodCount === 0) {
    console.error("check-licenses: the production licence list is empty (was `pnpm licenses list` run without -r?)");
    return 1;
  }
  const { ok, violations } = auditLicenses(prod, dev);
  for (const v of violations) {
    console.error(`check-licenses: ${v.scope}: ${v.name}@${v.version} has licence "${v.license}", which is not allowed for ${v.scope === "prod" ? "production" : "development"} dependencies`);
  }
  if (!ok) {
    console.error(`check-licenses: ${violations.length} violation(s). Review the package, then replace it or change the policy in scripts/lib/licenses.mjs deliberately.`);
    return 1;
  }
  console.log(`check-licenses: ok (${prodCount} production and ${countPackages(dev)} total package versions)`);
  return 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  const root = process.env.ODW_GUARD_ROOT ?? resolve(fileURLToPath(new URL("..", import.meta.url)));
  run(process.argv.slice(2), root).then(
    (code) => process.exit(code),
    (err) => {
      console.error(`check-licenses: ${err instanceof Error ? err.message : String(err)}`);
      process.exit(1);
    },
  );
}
