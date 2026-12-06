#!/usr/bin/env node
// Generates THIRD_PARTY_NOTICES at the repository root from the production licence list (scripts/lib/notices.mjs).
//
//   node scripts/generate-notices.mjs                      (writes THIRD_PARTY_NOTICES)
//   node scripts/generate-notices.mjs --check              (exits 1 when the committed file is out of date)
//   node scripts/generate-notices.mjs --prod-file prod.json --out notices.txt   (pre-recorded list, used by tests)
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { listLicenses, parseLicenseOutput } from "./lib/licenses.mjs";
import { buildNotices } from "./lib/notices.mjs";

export async function run(argv, root) {
  const { values } = parseArgs({
    args: argv,
    options: { check: { type: "boolean", default: false }, "prod-file": { type: "string" }, out: { type: "string" } },
    strict: true,
  });
  const prod = values["prod-file"] !== undefined ? parseLicenseOutput(readFileSync(resolve(values["prod-file"]), "utf8")) : await listLicenses(root, { prod: true });
  const text = buildNotices(prod);
  const target = values.out !== undefined ? resolve(values.out) : resolve(root, "THIRD_PARTY_NOTICES");

  if (values.check) {
    const current = existsSync(target) ? readFileSync(target, "utf8").replace(/\r\n?/g, "\n") : null;
    if (current !== text) {
      console.error("generate-notices: THIRD_PARTY_NOTICES is out of date; run `node scripts/generate-notices.mjs` and commit the result");
      return 1;
    }
    console.log("generate-notices: THIRD_PARTY_NOTICES is up to date");
    return 0;
  }
  writeFileSync(target, text);
  console.log("generate-notices: wrote THIRD_PARTY_NOTICES");
  return 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  const root = process.env.ODW_GUARD_ROOT ?? resolve(fileURLToPath(new URL("..", import.meta.url)));
  run(process.argv.slice(2), root).then(
    (code) => process.exit(code),
    (err) => {
      console.error(`generate-notices: ${err instanceof Error ? err.message : String(err)}`);
      process.exit(1);
    },
  );
}
