import { randomBytes } from "node:crypto";
import type { ProvidersResponse } from "../src/api-client";
import { extraFieldPresentation, optInPresentation } from "../src/capability-presentation";
import { expect, optInConnection, readFixture, test } from "./mock-api";

// P4 screens: a token method that also needs the account username (picked from the fixture by its extra field, never
// by a provider name) and the line-stats opt-in with its API-budget cost preview, toggled on and off.

const { providers } = readFixture<ProvidersResponse>("providers");
const provider = providers.find((p) => p.authMethods.some((m) => m.kind === "token" && m.extraFields?.includes("username")));
const method = provider?.authMethods.find((m) => m.kind === "token" && m.extraFields?.includes("username"));
if (!provider || !method) throw new Error("providers fixture needs a token method with a username field");

const makeToken = () => `e2etok${randomBytes(20).toString("hex")}`;

test("a token method with a username field sends the username with the token", async ({ page, mock }) => {
  await page.goto("/connections");
  await expect(page.getByRole("heading", { name: "Connections", level: 1 })).toBeVisible();
  await page.getByLabel("Code host").selectOption(provider.id);
  const card = page.locator(`[data-method-id="${method.id}"]`);
  const text = extraFieldPresentation(provider.id, method.id, "username");
  const username = card.getByLabel(text.label);
  await expect(username).toHaveAttribute("type", text.inputType);
  const token = card.getByLabel(method.tokenLabel?.trim() || "Access token");
  const connect = card.getByRole("button", { name: "Connect" });

  await token.fill(makeToken());
  await expect(connect).toBeDisabled();
  await username.fill("octo-bb@example.com");
  await expect(connect).toBeEnabled();
  await connect.click();
  const created = mock.created(method.id);
  await expect(page.locator(`[data-connection-id="${created.id}"]`)).toBeVisible();

  const sent = mock.callsTo("POST", "/api/connections/token");
  expect(sent).toHaveLength(1);
  expect(sent[0]?.body).toMatchObject({ provider: provider.id, authMethodId: method.id, username: "octo-bb@example.com" });
});

test("the line-stats opt-in shows its cost and toggles on and off", async ({ page, mock }) => {
  const conn = optInConnection();
  mock.connections = [...mock.connections, conn];
  const initial = mock.optIns[conn.id]?.[0];
  if (!initial) throw new Error("connections fixture needs an opt-in for the opt-in connection");
  const p = optInPresentation(conn.provider, initial.capability, initial);

  await page.goto("/connections");
  const optIn = page.locator(`[data-connection-id="${conn.id}"] [data-opt-in="${initial.capability}"]`);
  await expect(optIn.getByRole("heading", { name: p.title })).toBeVisible();
  await expect(optIn).toContainText("Off");
  expect(p.ctaLabel).toContain("~3 hours of API budget");
  expect(mock.callsTo("GET", `/api/connections/${conn.id}/opt-ins`).length).toBeGreaterThan(0);

  await optIn.getByRole("button", { name: p.ctaLabel }).click();
  await expect(optIn.getByRole("button", { name: "Turn off" })).toBeVisible();
  await expect(optIn).toContainText("On");
  const path = `/api/connections/${conn.id}/opt-ins/${initial.capability}`;
  expect(mock.callsTo("PUT", path).map((c) => c.body)).toEqual([{ enabled: true }]);

  await optIn.getByRole("button", { name: "Turn off" }).click();
  await expect(optIn.getByRole("button", { name: p.ctaLabel })).toBeVisible();
  expect(mock.callsTo("PUT", path).map((c) => c.body)).toEqual([{ enabled: true }, { enabled: false }]);
});
