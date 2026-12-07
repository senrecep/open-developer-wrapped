import { randomBytes } from "node:crypto";
import type { Page } from "@playwright/test";
import type { ConnectionView, InstanceView } from "../src/api-client";
import { expect, initialConnections, providerFixture, test, type MockApi } from "./mock-api";

// Several connections of one provider (P8-A31): a second instance of the provider configured by the operator, and a
// second account on the primary instance. Ids and hosts are synthetic (documentation domains); the provider is the
// fixture's first one, picked by contract fields.
const { provider, readOnlyToken, oauth } = providerFixture();
const [activeConn, idleConn] = initialConnections();
if (!activeConn || !idleConn) throw new Error("connections fixture needs two connections");

const PRIMARY: InstanceView = { baseUrl: "https://api.code.example", label: "code.example", primary: true, authMethods: provider.authMethods };
const CORP: InstanceView = {
  baseUrl: "https://git.corp.example",
  label: "git.corp.example",
  primary: false,
  // Extra instances take tokens only: browser sign-in needs an OAuth app, which belongs to the primary instance.
  authMethods: provider.authMethods.filter((m) => m.kind === "token"),
};

const makeToken = () => `e2etok${randomBytes(20).toString("hex")}`;
const methodCard = (page: Page, methodId: string) => page.locator(`[data-method-id="${methodId}"]`);
const connectionCard = (page: Page, id: string) => page.locator(`[data-connection-id="${id}"]`);
const notices = (page: Page) => page.locator(".notices");

/** The server lists both instances, and the existing connections belong to the primary one. */
function serveTwoInstances(mock: MockApi): void {
  mock.providers = {
    providers: mock.providers.providers.map((p) => (p.id === provider.id ? { ...p, instances: [PRIMARY, CORP] } : p)),
  };
  mock.connections = mock.connections.map((c) =>
    c.provider === provider.id ? { ...c, instanceBaseUrl: PRIMARY.baseUrl, instanceLabel: PRIMARY.label, label: null } : c,
  );
}

/** Answers a token connect like the server: a new connection on the instance the body names (the primary if none). */
function connectAs(mock: MockApi, plan: Record<string, Pick<ConnectionView, "id" | "login">>): void {
  mock.on("POST", "/api/connections/token", (req) => {
    const b = req.body as Record<string, unknown>;
    const instance = b["instanceBaseUrl"] === undefined ? PRIMARY : [PRIMARY, CORP].find((i) => i.baseUrl === b["instanceBaseUrl"]);
    if (!instance || b["provider"] !== provider.id || b["authMethodId"] !== readOnlyToken.id) return { status: 400, json: { error: "unknown_instance" } };
    const who = plan[instance.baseUrl];
    if (!who) return { status: 400, json: { error: "invalid_body" } };
    const connection: ConnectionView = {
      ...mock.created(readOnlyToken.id),
      ...who,
      instanceBaseUrl: instance.baseUrl,
      instanceLabel: instance.label,
      label: null,
      activeRun: null,
      lastRun: null,
    };
    mock.connections = [...mock.connections, connection];
    return { status: 201, json: { connection } };
  });
}

test("adds a second connection of the same provider on another instance and as another account, then names it", async ({ page, mock }) => {
  serveTwoInstances(mock);
  connectAs(mock, {
    [CORP.baseUrl]: { id: "conn-corp", login: activeConn.login },
    [PRIMARY.baseUrl]: { id: "conn-second", login: "hubot" },
  });

  await page.goto("/connections");
  await expect(page.getByRole("heading", { name: "Connections", level: 1 })).toBeVisible();
  const name = provider.displayName;
  // One instance per connection so far: the familiar "<Provider> · <login>".
  await expect(connectionCard(page, activeConn.id).getByRole("heading", { name: `${name} · ${activeConn.login}`, exact: true })).toBeVisible();

  // The extra instance offers only tokens; browser sign-in stays with the primary instance.
  const picker = page.getByLabel("Instance");
  await expect(picker).toHaveValue(PRIMARY.baseUrl);
  // The hint names the primary instance as a word of its own ("code.example only", never "code.exampleonly").
  await expect(picker).toHaveAccessibleDescription(new RegExp(`works on ${PRIMARY.label.replaceAll(".", "\\.")} only; the other instances take a token\\.$`));
  await expect(methodCard(page, oauth.id)).toBeVisible();
  await picker.selectOption({ label: CORP.label });
  await expect(methodCard(page, oauth.id)).toHaveCount(0);

  // Same login, other instance: a connection of its own.
  const corpToken = makeToken();
  await methodCard(page, readOnlyToken.id).getByLabel("Access token").fill(corpToken);
  await methodCard(page, readOnlyToken.id).getByLabel("Resource owner").fill(activeConn.login);
  await methodCard(page, readOnlyToken.id).getByRole("button", { name: "Connect" }).click();
  await expect(notices(page)).toContainText(`Connected ${name} account ${activeConn.login} on ${CORP.label}. The first sync has started.`);
  const corp = connectionCard(page, "conn-corp");
  await expect(corp.getByRole("heading", { name: `${name} · ${activeConn.login} (${CORP.label})`, exact: true })).toBeVisible();
  await expect(corp).toContainText(CORP.label);
  // The provider now spans two instances, so every one of its connections names its instance.
  await expect(connectionCard(page, activeConn.id).getByRole("heading", { name: `${name} · ${activeConn.login} (${PRIMARY.label})`, exact: true })).toBeVisible();

  // Another account on the primary instance.
  await picker.selectOption({ label: PRIMARY.label });
  const secondToken = makeToken();
  await methodCard(page, readOnlyToken.id).getByLabel("Access token").fill(secondToken);
  await methodCard(page, readOnlyToken.id).getByLabel("Resource owner").fill("hubot");
  await methodCard(page, readOnlyToken.id).getByRole("button", { name: "Connect" }).click();
  await expect(connectionCard(page, "conn-second").getByRole("heading", { name: `${name} · hubot (${PRIMARY.label})`, exact: true })).toBeVisible();

  const sent = mock.callsTo("POST", "/api/connections/token").map((r) => r.body);
  expect(sent).toEqual([
    { provider: provider.id, authMethodId: readOnlyToken.id, token: corpToken, instanceBaseUrl: CORP.baseUrl, resourceOwner: activeConn.login },
    { provider: provider.id, authMethodId: readOnlyToken.id, token: secondToken, resourceOwner: "hubot" },
  ]);
  // Each token went out once, in its own connect request, and is not kept anywhere in the page.
  for (const token of [corpToken, secondToken]) {
    expect(await page.content()).not.toContain(token);
    expect(mock.seen.filter((r) => r.url.includes(token))).toEqual([]);
    expect(mock.seen.filter((r) => r.body?.includes(token)).map((r) => `${r.method} ${new URL(r.url).pathname}`)).toEqual(["POST /api/connections/token"]);
  }

  // Name the new connection; the name replaces the login in its heading.
  await corp.getByRole("button", { name: "Add name" }).click();
  await corp.getByLabel("Connection name").fill("  Work  ");
  await corp.getByRole("button", { name: "Save name" }).click();
  await expect(corp.getByRole("heading", { name: `${name} · Work (${CORP.label})`, exact: true })).toBeVisible();
  expect(mock.callsTo("PATCH", "/api/connections/conn-corp").map((r) => r.body)).toEqual([{ label: "Work" }]);

  // Dialogs that name the login also say which connection it is.
  await corp.getByRole("button", { name: "Disconnect" }).click();
  const dialog = page.getByRole("dialog", { name: `Disconnect ${name} account ${activeConn.login} "Work" on ${CORP.label}?` });
  await expect(dialog).toBeVisible();
  await dialog.getByRole("button", { name: "Keep connection" }).click();
  await expect(dialog).toBeHidden();

  // Clearing the name brings the login back.
  await corp.getByRole("button", { name: "Rename" }).click();
  await corp.getByLabel("Connection name").fill("");
  await corp.getByRole("button", { name: "Save name" }).click();
  await expect(corp.getByRole("heading", { name: `${name} · ${activeConn.login} (${CORP.label})`, exact: true })).toBeVisible();
  expect(mock.callsTo("PATCH", "/api/connections/conn-corp").map((r) => r.body)).toEqual([{ label: "Work" }, { label: null }]);
});

test("a name the server would refuse is reported without a request", async ({ page, mock }) => {
  await page.goto("/connections");
  const card = connectionCard(page, idleConn.id);
  await card.getByRole("button", { name: "Add name" }).click();
  // maxLength stops typing past 64; a pasted line separator is still refused before any request.
  await card.getByLabel("Connection name").fill("a b");
  await card.getByRole("button", { name: "Save name" }).click();
  await expect(card.getByRole("alert")).toContainText("at most 64 characters");
  expect(mock.callsTo("PATCH", /^\/api\/connections\//)).toEqual([]);
  await card.getByRole("button", { name: "Cancel" }).click();
  await expect(card.getByRole("button", { name: "Add name" })).toBeVisible();
});
