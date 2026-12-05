import { readFileSync } from "node:fs";
import { join } from "node:path";

export const admin = { name: "Test Admin", email: "admin@example.com", password: "correct-horse-battery-staple" };

export function readSetupToken(): string {
  const dir = process.env["ODW_E2E_DIR"];
  if (!dir) throw new Error("ODW_E2E_DIR is not set");
  return readFileSync(join(dir, "data", "setup-token"), "utf8").trim();
}
