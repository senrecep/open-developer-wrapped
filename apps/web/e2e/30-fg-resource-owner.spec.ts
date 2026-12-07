import { randomBytes } from "node:crypto";
import type { Page } from "@playwright/test";
import type { ConnectionView } from "../src/api-client";
import { expect, providerFixture, test, type MockApi } from "./mock-api";

// Several fine-grained tokens of one account, one per resource owner: the form asks for the owner, a token that would
// replace a live connection's credential needs a confirm, and a connection from before owners were recorded can be
// upgraded or kept. Logins and owners are synthetic.
const { provider, readOnlyToken } = providerFixture();
const ORG = "example-org";

const makeToken = () => `e2etok${randomBytes(20).toString("hex")}`;
const methodCard = (page: Page, methodId: string) => page.locator(`[data-method-id="${methodId}"]`);
const connectionCard = (page: Page, id: string) => page.locator(`[data-connection-id="${id}"]`);

/** A fine-grained connection of the login the mock creates, stored before resource owners were recorded. */
function seedLegacy(mock: MockApi): ConnectionView {
  const legacy: ConnectionView = { ...mock.created(readOnlyToken.id), id: "conn-legacy", label: null, resourceOwner: null, lastRun: null, activeRun: null };
  mock.connections = [...mock.connections, legacy];
  return legacy;
}

async function connect(page: Page, owner: string, token: string) {
  const card = methodCard(page, readOnlyToken.id);
  await card.getByLabel("Access token").fill(token);
  await card.getByLabel("Resource owner").fill(owner);
  await card.getByRole("button", { name: "Connect" }).click();
}

/** Only the connect requests may carry the token; the page never shows or keeps it. */
async function expectTokenOnlyInConnects(page: Page, mock: MockApi, token: string) {
  expect(await page.content()).not.toContain(token);
  expect(mock.seen.filter((r) => r.url.includes(token))).toEqual([]);
  const carriers = mock.seen.filter((r) => r.body?.includes(token)).map((r) => `${r.method} ${new URL(r.url).pathname}`);
  expect(carriers.length).toBeGreaterThan(0);
  expect(new Set(carriers)).toEqual(new Set(["POST /api/connections/token"]));
}

test("upgrades a legacy fine-grained connection, adds an organization token beside it and confirms a replacement", async ({ page, mock }) => {
  const legacy = seedLegacy(mock);
  const name = provider.displayName;
  await page.goto("/connections");
  await expect(connectionCard(page, legacy.id)).toBeVisible();
  const form = methodCard(page, readOnlyToken.id);

  // The owner field is required: Connect stays disabled until it is filled.
  await form.getByLabel("Access token").fill(makeToken());
  await expect(form.getByRole("button", { name: "Connect" })).toBeDisabled();
  await form.getByLabel("Access token").fill("");

  // 1. The account's own token: the legacy connection is upgraded in place after the user picks "replace".
  const own = makeToken();
  await connect(page, legacy.login, own);
  const question = form.getByRole("dialog");
  await expect(question).toContainText(`${legacy.login} is already connected with a fine-grained token`);
  await question.getByRole("button", { name: `Replace ${legacy.login}'s token` }).click();
  await expect(question).toHaveCount(0);
  await expect(connectionCard(page, legacy.id)).toContainText("Resource owner");
  await expect(connectionCard(page, legacy.id)).toContainText(legacy.login);

  // 2. An organization token of the same account: a connection of its own; both names now carry their owner.
  const org = makeToken();
  await connect(page, ORG, org);
  const orgCard = connectionCard(page, "conn-fine");
  await expect(orgCard.getByRole("heading", { name: `${name} · ${legacy.login} (${ORG})`, exact: true })).toBeVisible();
  await expect(connectionCard(page, legacy.id).getByRole("heading", { name: `${name} · ${legacy.login} (${legacy.login})`, exact: true })).toBeVisible();

  // 3. Another token for the same owner would replace a live credential: cancel sends nothing, replace confirms.
  const again = makeToken();
  await connect(page, ORG, again);
  // The question names the organization connection, not the personal one of the same login.
  await expect(form.getByRole("dialog")).toContainText(`This token replaces the credential of ${legacy.login} (${ORG}). Its synced data stays.`);
  // A modal dialog: the form behind it is inert, so the owner field cannot change under the pending answer.
  expect(await form.getByRole("dialog").evaluate((d) => d.matches(":modal"))).toBe(true);
  const before = mock.callsTo("POST", "/api/connections/token").length;
  await form.getByRole("dialog").getByRole("button", { name: "Cancel" }).click();
  await expect(form.getByRole("dialog")).toHaveCount(0);
  await expect(form.getByLabel("Access token")).toBeFocused();
  expect(mock.callsTo("POST", "/api/connections/token")).toHaveLength(before);

  // Escape cancels too and sends nothing.
  await connect(page, ORG, makeToken());
  await expect(form.getByRole("dialog")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(form.getByRole("dialog")).toHaveCount(0);
  await expect(form.getByLabel("Access token")).toBeFocused();
  expect(mock.callsTo("POST", "/api/connections/token")).toHaveLength(before + 1);

  const confirmed = makeToken();
  await connect(page, ORG, confirmed);
  await form.getByRole("dialog").getByRole("button", { name: "Replace token" }).click();
  await expect(form.getByRole("dialog")).toHaveCount(0);
  expect(mock.connections.filter((c) => c.login === legacy.login)).toHaveLength(2);

  const sent = mock.callsTo("POST", "/api/connections/token").map((r) => r.body as Record<string, unknown>);
  expect(sent.map((b) => [b["resourceOwner"], b["confirm"] ?? null])).toEqual([
    [legacy.login, null],
    [legacy.login, "replace"],
    [ORG, null],
    [ORG, null],
    [ORG, null],
    [ORG, null],
    [ORG, "replace"],
  ]);
  for (const token of [own, org, again, confirmed]) await expectTokenOnlyInConnects(page, mock, token);
});

test("keeps a legacy fine-grained connection and adds the new token as its own connection", async ({ page, mock }) => {
  const legacy = seedLegacy(mock);
  await page.goto("/connections");
  await expect(connectionCard(page, legacy.id)).toBeVisible();

  await connect(page, ORG, makeToken());
  const question = methodCard(page, readOnlyToken.id).getByRole("dialog");
  await question.getByRole("button", { name: "Add as a new connection" }).click();
  await expect(question).toHaveCount(0);
  await expect(connectionCard(page, "conn-fine")).toContainText(ORG);
  expect(mock.connections.find((c) => c.id === legacy.id)?.resourceOwner ?? null).toBeNull();
  expect(mock.callsTo("POST", "/api/connections/token").map((r) => (r.body as Record<string, unknown>)["confirm"] ?? null)).toEqual([null, "add"]);
});
