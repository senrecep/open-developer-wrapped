import { randomBytes } from "node:crypto";
import type { Page } from "@playwright/test";
import { expect, initialConnections, providerFixture, readFixture, test, type MockApi } from "./mock-api";

const { provider, readOnlyToken, writeToken, oauth } = providerFixture();
const [activeConn, idleConn] = initialConnections();
if (!activeConn?.activeRun || !idleConn || idleConn.activeRun) throw new Error("connections fixture needs one active and one idle connection");

/** A token-shaped secret built at runtime: alphanumeric so no encoding (URL, JSON, HTML) can disguise a leak. */
const makeToken = () => `e2etok${randomBytes(20).toString("hex")}`;

const methodCard = (page: Page, methodId: string) => page.locator(`[data-method-id="${methodId}"]`);
const connectionCard = (page: Page, id: string) => page.locator(`[data-connection-id="${id}"]`);
const notices = (page: Page) => page.locator(".notices");

async function openConnections(page: Page) {
  await page.goto("/connections");
  await expect(page.getByRole("heading", { name: "Connections", level: 1 })).toBeVisible();
  await expect(connectionCard(page, activeConn!.id)).toBeVisible();
}

async function openIdentity(page: Page) {
  await page.goto("/identity");
  await expect(page.getByRole("heading", { name: "Identity", level: 1 })).toBeVisible();
}

/** The token must not be anywhere the browser keeps or shows things, and only the one connect request may carry it. */
async function expectTokenNowhere(page: Page, mock: MockApi, token: string) {
  expect(await page.content()).not.toContain(token);
  const storage = await page.evaluate(() => JSON.stringify({ local: { ...localStorage }, session: { ...sessionStorage }, href: location.href }));
  expect(storage).not.toContain(token);
  expect(page.url()).not.toContain(token);
  expect(mock.seen.filter((r) => r.url.includes(token))).toEqual([]);
  const carriers = mock.seen.filter((r) => r.body?.includes(token));
  expect(carriers.map((r) => `${r.method} ${new URL(r.url).pathname}`)).toEqual(["POST /api/connections/token"]);
}

test("dashboard links to connections and sync", async ({ page, mock }) => {
  await page.goto("/");
  const nav = page.getByRole("navigation", { name: "Primary" });
  await expect(nav.getByRole("link", { name: "Connections" })).toBeVisible();
  await expect(nav.getByRole("link", { name: "Sync" })).toBeVisible();
  await page.getByRole("link", { name: "Connect a code host" }).click();
  await expect(page).toHaveURL(/\/connections$/);
  await expect(page.getByRole("heading", { name: "Add connection" })).toBeVisible();
  // The Sync heading renders before the overview fetch leaves its effect, so wait for the request itself rather than
  // reading the mock's call log right after the heading appears. Registered before the click so it cannot be missed.
  const syncLoaded = page.waitForResponse((r) => r.request().method() === "GET" && new URL(r.url()).pathname === "/api/sync");
  await nav.getByRole("link", { name: "Sync" }).click();
  await expect(page.getByRole("heading", { name: "Sync", level: 1 })).toBeVisible();
  await syncLoaded;
  expect(mock.callsTo("GET", "/api/sync").length).toBeGreaterThan(0);
});

test("connection cards show status, method, expiry, last run and progress", async ({ page, mock }) => {
  await openConnections(page);
  const card = connectionCard(page, activeConn.id);
  await expect(card.getByRole("heading", { name: `${provider.displayName} · ${activeConn.login}` })).toBeVisible();
  await expect(card.locator(".badge")).toHaveText("Active");
  await expect(card).toContainText("Partially completed");
  await expect(card).toContainText("in 3 months");
  // done = succeeded + partial + failed + cancelled = 5 + 1 + 1 + 0; total also counts queued and running.
  await expect(card).toContainText("7 of 10 jobs done");
  const progress = card.getByLabel(`Sync progress for ${activeConn.login}`);
  await expect(progress).toHaveAttribute("value", "7");
  await expect(progress).toHaveAttribute("max", "10");
  await expect(card).toContainText(/Paused by the rate limit until .+ \(in 10 minutes\)/);
  await expect(card.getByRole("button", { name: "Cancel" })).toBeVisible();
  await expect(card.getByRole("note", { name: "Write access warning" })).toHaveCount(0);

  const idle = connectionCard(page, idleConn.id);
  await expect(idle).toContainText("No expiry");
  await expect(idle).toContainText("Completed");
  await expect(idle.getByRole("button", { name: "Cancel" })).toHaveCount(0);
  await expect(idle.getByRole("progressbar")).toHaveCount(0);
  expect(mock.callsTo("GET", "/api/connections").length).toBeGreaterThan(0);
});

test("add panel lists read-only methods first and keeps full coverage opt-in", async ({ page }) => {
  await openConnections(page);
  // The fixture lists the write-capable method first; the panel must still put it last, behind an opt-in.
  const ids = await page.locator("[data-method-id]").evaluateAll((els) => els.map((e) => e.getAttribute("data-method-id")));
  expect(ids.indexOf(writeToken.id)).toBe(ids.length - 1);
  expect(ids.indexOf(readOnlyToken.id)).toBeLessThan(ids.indexOf(writeToken.id));
  expect(ids.indexOf(oauth.id)).toBeLessThan(ids.indexOf(writeToken.id));
  await expect(methodCard(page, writeToken.id)).toBeHidden();
  await page.getByText("Full coverage (opt-in, grants write access)").click();
  await expect(methodCard(page, writeToken.id)).toBeVisible();
  await expect(methodCard(page, writeToken.id).locator(".badge")).toHaveText("Read and write");
  await expect(methodCard(page, readOnlyToken.id).locator(".badge")).toHaveText("Read-only");

  const card = methodCard(page, readOnlyToken.id);
  const input = card.getByLabel("Access token");
  await expect(input).toHaveAttribute("type", "password");
  await expect(input).toHaveAttribute("autocomplete", "off");
  await expect(input).toHaveAttribute("spellcheck", "false");
  expect(await input.getAttribute("name")).toBeNull();
  await expect(card.getByRole("link", { name: `Create a token on ${provider.displayName}` })).toHaveAttribute("href", readOnlyToken.createUrl ?? "");
  for (const scope of readOnlyToken.requiredScopes) await expect(card.locator("code", { hasText: scope })).toBeVisible();
});

test("read-only token: rejected then accepted, and the token never leaks", async ({ page, mock }) => {
  // Fail the first attempt the way the server does for a token without the read permissions.
  let attempts = 0;
  mock.on("POST", "/api/connections/token", () => (++attempts === 1 ? { status: 422, json: { error: "missing_scope" } } : undefined));

  await openConnections(page);
  const card = methodCard(page, readOnlyToken.id);
  const input = card.getByLabel("Access token");
  const connect = card.getByRole("button", { name: "Connect" });
  await expect(connect).toBeDisabled();

  // The fine-grained method also asks for the token's resource owner; it is plain text and survives a failed submit.
  await card.getByLabel("Resource owner").fill("octocat");
  const rejected = makeToken();
  await input.fill(rejected);
  await connect.click();
  await expect(card.getByRole("alert")).toContainText("missing a required read permission");
  await expect(input).toHaveValue("");
  await expect(connect).toBeDisabled();
  await expectTokenNowhere(page, mock, rejected);

  const token = makeToken();
  await input.fill(token);
  await connect.click();
  const created = mock.created(readOnlyToken.id);
  await expect(notices(page)).toContainText(`Connected ${provider.displayName} account ${created.login}. The first sync has started.`);
  await expect(connectionCard(page, created.id)).toBeVisible();
  await expect(input).toHaveValue("");

  const sent = mock.callsTo("POST", "/api/connections/token");
  expect(sent).toHaveLength(2);
  expect(sent[1]?.body).toEqual({ provider: provider.id, authMethodId: readOnlyToken.id, token, resourceOwner: "octocat" });
  await expectTokenNowhere(page, mock, token);

  // Still absent after a reload and a later poll.
  const polls = mock.callsTo("GET", "/api/connections").length;
  await page.reload();
  await expect(connectionCard(page, created.id)).toBeVisible();
  await expect.poll(() => mock.callsTo("GET", "/api/connections").length).toBeGreaterThan(polls + 1);
  await expectTokenNowhere(page, mock, token);
  await expectTokenNowhere(page, mock, rejected);
});

test("a token check refused for an instance older than the minimum version names that version", async ({ page, mock }) => {
  mock.on("POST", "/api/connections/token", () => ({ status: 422, json: { error: "instance_version_too_old" } }));
  await openConnections(page);
  const card = methodCard(page, readOnlyToken.id);
  await card.getByLabel("Access token").fill(makeToken());
  await card.getByLabel("Resource owner").fill("octocat");
  await card.getByRole("button", { name: "Connect" }).click();
  // The provider-specific text (with its minimum version), not the generic one.
  await expect(card.getByRole("alert")).toContainText(/is older than \d+(\.\d+)+\. Ask your administrator to upgrade\./);
  await expect(card.getByRole("alert")).not.toContainText("minimum version ODW supports");
});

test("write-capable token is blocked until acknowledged and its warning persists", async ({ page, mock }) => {
  await openConnections(page);
  await page.getByText("Full coverage (opt-in, grants write access)").click();
  const card = methodCard(page, writeToken.id);
  const connect = card.getByRole("button", { name: "Connect" });
  await expect(card.getByRole("note")).toBeVisible();
  await card.getByLabel("Access token").fill(makeToken());
  await expect(connect).toBeDisabled();
  const ack = card.getByRole("checkbox");
  await ack.check();
  await expect(connect).toBeEnabled();
  await ack.uncheck();
  await expect(connect).toBeDisabled();
  expect(mock.callsTo("POST", "/api/connections/token")).toHaveLength(0);

  await ack.check();
  await connect.click();
  const created = mock.created(writeToken.id);
  const conn = connectionCard(page, created.id);
  await expect(conn).toBeVisible();
  expect(mock.callsTo("POST", "/api/connections/token")[0]?.body).toMatchObject({ authMethodId: writeToken.id, acknowledgeWriteScope: true });

  const banner = conn.getByRole("note", { name: "Write access warning" });
  await expect(banner).toBeVisible();
  await expect(banner.getByRole("button")).toHaveCount(0);
  await page.reload();
  await expect(connectionCard(page, created.id).getByRole("note", { name: "Write access warning" })).toBeVisible();
  // Survives the polling refreshes too.
  const polls = mock.callsTo("GET", "/api/connections").length;
  await expect.poll(() => mock.callsTo("GET", "/api/connections").length, { timeout: 10_000 }).toBeGreaterThan(polls);
  await expect(connectionCard(page, created.id).getByRole("note", { name: "Write access warning" })).toBeVisible();
});

test("device flow: pending, slow_down, then complete", async ({ page, mock }) => {
  test.setTimeout(60_000);
  const replies = ["pending", "slow_down", "complete"];
  const created = mock.created(oauth.id);
  mock.on("POST", "/api/connections/device/poll", () => {
    const status = replies.shift() ?? "unexpected";
    if (status !== "complete") return { json: { status } };
    mock.connections = [...mock.connections, created];
    return { json: { status, connection: created } };
  });
  const start = readFixture<{ start: { flowId: string; userCode: string; verificationUri: string } }>("device").start;

  await openConnections(page);
  const card = methodCard(page, oauth.id);
  await card.getByRole("button", { name: "Sign in with a device code" }).click();
  await expect(card.getByLabel("Device code")).toHaveText(start.userCode);
  await expect(card.getByRole("link", { name: start.verificationUri })).toHaveAttribute("href", start.verificationUri);
  expect(mock.callsTo("POST", "/api/connections/device/start")[0]?.body).toEqual({ provider: provider.id, authMethodId: oauth.id });

  await expect(notices(page)).toContainText(`Connected ${provider.displayName} account ${created.login}`, { timeout: 20_000 });
  await expect(connectionCard(page, created.id)).toBeVisible();
  await expect(card).toContainText(`Connected as ${created.login}.`);

  const polls = mock.callsTo("POST", "/api/connections/device/poll");
  expect(polls.map((p) => p.body)).toEqual([0, 1, 2].map(() => ({ flowId: start.flowId })));
  const [p1, p2, p3] = polls.map((p) => p.at);
  // intervalSec is 1; after slow_down the interval grows by 5 s.
  expect(p2! - p1!).toBeLessThan(3_000);
  expect(p3! - p2!).toBeGreaterThanOrEqual(5_500);
  await page.waitForTimeout(2_500);
  expect(mock.callsTo("POST", "/api/connections/device/poll")).toHaveLength(3);
});

test("device flow stops when the code expires and when the page is left", async ({ page, mock }) => {
  test.setTimeout(60_000);
  let expire = true;
  mock.on("POST", "/api/connections/device/poll", () => ({ json: { status: expire ? "expired" : "pending" } }));

  await openConnections(page);
  const card = methodCard(page, oauth.id);
  await card.getByRole("button", { name: "Sign in with a device code" }).click();
  await expect(card.getByRole("alert")).toContainText("The code expired before it was approved.");
  await page.waitForTimeout(2_500);
  expect(mock.callsTo("POST", "/api/connections/device/poll")).toHaveLength(1);

  // Start again; keep it pending, then navigate away: polling must stop with the unmount.
  expire = false;
  await card.getByRole("button", { name: "Start again with a device code" }).click();
  await expect(card.getByLabel("Device code")).toBeVisible();
  await expect.poll(() => mock.callsTo("POST", "/api/connections/device/poll").length).toBeGreaterThanOrEqual(2);
  await page.getByRole("navigation", { name: "Primary" }).getByRole("link", { name: "Sync" }).click();
  await expect(page.getByRole("heading", { name: "Sync", level: 1 })).toBeVisible();
  const after = mock.callsTo("POST", "/api/connections/device/poll").length;
  await page.waitForTimeout(2_500);
  expect(mock.callsTo("POST", "/api/connections/device/poll")).toHaveLength(after);
});

test("device flow can be stopped by the user", async ({ page, mock }) => {
  await openConnections(page);
  const card = methodCard(page, oauth.id);
  await card.getByRole("button", { name: "Sign in with a device code" }).click();
  await expect(card.getByLabel("Device code")).toBeVisible();
  await card.getByRole("button", { name: "Stop" }).click();
  await expect(card.getByRole("button", { name: "Sign in with a device code" })).toBeVisible();
  const after = mock.callsTo("POST", "/api/connections/device/poll").length;
  await page.waitForTimeout(2_000);
  expect(mock.callsTo("POST", "/api/connections/device/poll")).toHaveLength(after);
});

test("web flow links to the start URL and the return is reported", async ({ page }) => {
  await openConnections(page);
  const link = methodCard(page, oauth.id).getByRole("link", { name: `Sign in on ${provider.displayName}` });
  await expect(link).toHaveAttribute("href", `/api/connections/oauth/${provider.id}/start?authMethodId=${oauth.id}`);

  await page.goto(`/connections?connected=${encodeURIComponent(idleConn.id)}`);
  await expect(notices(page)).toContainText("Connected. The first sync has started.");
  await expect(page).toHaveURL(/\/connections$/);

  await page.goto("/connections?error=access_denied");
  await expect(notices(page).getByRole("alert")).toHaveText(/Access was denied on the code host\./);
  await expect(page).toHaveURL(/\/connections$/);

  // Unknown codes are never echoed back.
  const raw = "<b>injected_markup</b>";
  await page.goto(`/connections?error=${encodeURIComponent(raw)}`);
  await expect(notices(page).getByRole("alert")).toContainText("Connecting failed. Please try again.");
  expect(await page.content()).not.toContain("injected_markup");
});

test("Sync now and Cancel send the right requests", async ({ page, mock }) => {
  await openConnections(page);
  const active = connectionCard(page, activeConn.id);
  await active.getByRole("button", { name: "Sync now" }).click();
  await expect(notices(page)).toContainText(`A sync is already running for ${activeConn.login}.`);
  expect(mock.callsTo("POST", `/api/connections/${activeConn.id}/sync`)).toHaveLength(1);

  await active.getByRole("button", { name: "Cancel" }).click();
  await expect(notices(page)).toContainText(`Sync cancelled for ${activeConn.login}.`);
  expect(mock.callsTo("POST", `/api/sync/runs/${activeConn.activeRun!.runId}/cancel`)).toHaveLength(1);
  await expect(active.getByRole("button", { name: "Cancel" })).toHaveCount(0);
  await expect(active).toContainText("Cancelled");

  const idle = connectionCard(page, idleConn.id);
  await idle.getByRole("button", { name: "Sync now" }).click();
  await expect(notices(page)).toContainText(`Sync started for ${idleConn.login}.`);
  expect(mock.callsTo("POST", `/api/connections/${idleConn.id}/sync`)).toHaveLength(1);
  await expect(idle.getByRole("button", { name: "Cancel" })).toBeVisible();
  await expect(idle).toContainText("0 of 1 jobs done");
});

test("disconnect keeps data by default and deletes it only after typed confirmation", async ({ page, mock }) => {
  await openConnections(page);
  await connectionCard(page, activeConn.id).getByRole("button", { name: "Disconnect" }).click();
  const dialog = page.getByRole("dialog", { name: `Disconnect ${provider.displayName} account ${activeConn.login}?` });
  await expect(dialog).toBeVisible();
  await expect(dialog.getByRole("radio", { name: /Keep synced data/ })).toBeChecked();
  await dialog.getByRole("button", { name: "Keep connection" }).click();
  await expect(dialog).toBeHidden();
  expect(mock.callsTo("DELETE", `/api/connections/${activeConn.id}`)).toHaveLength(0);

  await connectionCard(page, activeConn.id).getByRole("button", { name: "Disconnect" }).click();
  await dialog.getByRole("radio", { name: /Delete synced data/ }).check();
  const submit = dialog.getByRole("button", { name: "Disconnect and delete data" });
  await expect(submit).toBeDisabled();
  const confirm = dialog.getByLabel(`Type ${activeConn.login} to confirm deleting its data`);
  await confirm.fill(`${activeConn.login}x`);
  await expect(submit).toBeDisabled();
  await confirm.fill(activeConn.login);
  await submit.click();

  await expect(dialog).toBeHidden();
  const calls = mock.callsTo("DELETE", `/api/connections/${activeConn.id}`);
  expect(calls).toHaveLength(1);
  expect(calls[0]?.search.get("data")).toBe("delete");
  await expect(notices(page)).toContainText(`Disconnected ${activeConn.login}. The credential was revoked at ${provider.displayName}. Its synced data was deleted.`);
  await expect(connectionCard(page, activeConn.id)).toHaveCount(0);
});

// A self-managed instance (documentation domain): the manual-revoke link must point at it, never at the hosted service.
const SELF_MANAGED_INSTANCE = "https://code.example.com";
const SELF_MANAGED_LINK = /^https:\/\/code\.example\.com\//;

const disconnectIdleWith = async (page: Page, mock: MockApi, revoke: string) => {
  mock.on("DELETE", /^\/api\/connections\//, (req) => {
    mock.connections = mock.connections.filter((c) => !req.path.endsWith(`/${c.id}`));
    return { json: { revoke, dataDeleted: false, instanceBaseUrl: SELF_MANAGED_INSTANCE } };
  });
  await openConnections(page);
  await connectionCard(page, idleConn.id).getByRole("button", { name: "Disconnect" }).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog).toContainText(`ODW asks ${provider.displayName} to revoke it where the provider allows this.`);
  await dialog.getByRole("button", { name: "Disconnect", exact: true }).click();
  expect(mock.callsTo("DELETE", `/api/connections/${idleConn.id}`)[0]?.search.get("data")).toBe("keep");
};

test("disconnect reports a credential that could not be revoked", async ({ page, mock }) => {
  await disconnectIdleWith(page, mock, "not_supported");
  await expect(notices(page)).toContainText(
    `Disconnected ${idleConn.login}. Its synced data was kept. ${provider.displayName} does not let this server revoke the credential. It stays valid until you revoke it.`,
  );
  const link = notices(page).getByRole("link", { name: "Open settings" });
  await expect(link).toBeVisible();
  await expect(link).toHaveAttribute("href", SELF_MANAGED_LINK);
  await expect(connectionCard(page, idleConn.id)).toHaveCount(0);
});

test("disconnect explains a revoke skipped because the instance changed", async ({ page, mock }) => {
  await disconnectIdleWith(page, mock, "skipped_instance_changed");
  await expect(notices(page)).toContainText(
    `Disconnected ${idleConn.login}. Its synced data was kept. The credential was not revoked: this connection belongs to a different ${provider.displayName} instance than the one this server is now configured for, so ODW sent it nowhere. It stays valid until you revoke it on that instance.`,
  );
  await expect(notices(page).getByRole("link", { name: "Open settings" })).toHaveAttribute("href", SELF_MANAGED_LINK);
  await expect(connectionCard(page, idleConn.id)).toHaveCount(0);
});

test("coverage report lists unreachable repositories with reasons", async ({ page, mock }) => {
  await openConnections(page);
  const card = connectionCard(page, activeConn.id);
  const table = card.getByRole("table", { name: `Unreachable repositories for ${activeConn.login}` });
  await expect(table).toBeVisible();
  const rows = table.locator("tbody tr");
  await expect(rows).toHaveCount(3);
  await expect(rows.nth(0)).toContainText("example-org/private-tool");
  await expect(rows.nth(0)).toContainText("SAML single sign-on authorization required");
  await expect(rows.nth(0)).toContainText("Organization membership");
  await expect(rows.nth(1)).toContainText("Owner not covered by this token");
  // Unknown reason keys get a readable fallback instead of the raw key.
  await expect(rows.nth(2)).toContainText("Brand new reason");
  await expect(card).toContainText("12 repositories reachable, 1 excluded by you, 3 not reachable.");
  await expect(card.getByRole("list", { name: `Restricted contributions for ${activeConn.login}` })).toHaveText("2026: 42");
  await expect(card).toContainText("How to raise coverage:");

  // The server sends an empty report (no check time) before the first coverage check; it must not read as "0 reachable".
  await expect(connectionCard(page, idleConn.id)).toContainText("No coverage report yet.");
  await expect(connectionCard(page, idleConn.id)).not.toContainText("repositories reachable");
  expect(mock.callsTo("GET", `/api/connections/${idleConn.id}/coverage`).length).toBeGreaterThan(0);
});

test("suggested aliases can be confirmed, rejected and confirmed all at once", async ({ page, mock }) => {
  const { aliases } = readFixture<{ aliases: { id: string; value: string; status: string }[] }>("aliases");
  const [first, second] = aliases.filter((a) => a.status === "suggested");
  await openIdentity(page);
  const panel = page.getByRole("table", { name: "Suggested aliases" });
  await expect(panel.locator("tbody tr")).toHaveCount(3);
  await expect(panel.locator("tbody tr", { hasText: first!.value })).toContainText("Verified email at the code host");
  await expect(panel.locator("tbody tr", { hasText: "Octo Cat" })).toContainText("Git author name");
  await expect(panel.locator("tbody tr", { hasText: first!.value })).toContainText(`${provider.displayName} · ${activeConn.login}`);
  await expect(page.getByText("1 confirmed, 0 rejected, 3 waiting for review.")).toBeVisible();

  await page.getByRole("button", { name: `Confirm ${first!.value}` }).click();
  await expect(page.getByText("2 confirmed, 0 rejected, 2 waiting for review.")).toBeVisible();
  expect(mock.callsTo("POST", `/api/identity/aliases/${first!.id}/confirm`)).toHaveLength(1);

  await page.getByRole("button", { name: `Reject ${second!.value}` }).click();
  await expect(page.getByText("2 confirmed, 1 rejected, 1 waiting for review.")).toBeVisible();
  expect(mock.callsTo("POST", `/api/identity/aliases/${second!.id}/reject`)).toHaveLength(1);
  // A single remaining suggestion needs no bulk action.
  await expect(page.getByRole("button", { name: "Confirm all" })).toHaveCount(0);
});

test("confirm all confirms every waiting suggestion", async ({ page, mock }) => {
  await openIdentity(page);
  await page.getByRole("button", { name: "Confirm all" }).click();
  await expect(page.getByText("4 confirmed, 0 rejected, 0 waiting for review.")).toBeVisible();
  await expect(page.getByText("No suggestions waiting for review.")).toBeVisible();
  expect(mock.callsTo("POST", "/api/identity/aliases/confirm-all")).toHaveLength(1);
});

test("connections link to the identity review", async ({ page }) => {
  await openConnections(page);
  await page.getByRole("link", { name: "Review aliases" }).click();
  await expect(page).toHaveURL(/\/identity$/);
  await expect(page.getByRole("table", { name: "Suggested aliases" })).toBeVisible();
});

test("polls every 2 s while a run is active, slows down when idle, stops on leaving", async ({ page, mock }) => {
  test.setTimeout(60_000);
  await openConnections(page);
  const gets = () => mock.callsTo("GET", "/api/connections");
  await expect.poll(() => gets().length, { timeout: 10_000 }).toBeGreaterThanOrEqual(3);
  const times = gets().map((c) => c.at);
  const gap = times[2]! - times[1]!;
  expect(gap).toBeGreaterThanOrEqual(1_500);
  expect(gap).toBeLessThan(4_000);

  // No active run any more: the next refresh is 15 s away.
  await connectionCard(page, activeConn.id).getByRole("button", { name: "Cancel" }).click();
  await expect(connectionCard(page, activeConn.id).getByRole("button", { name: "Cancel" })).toHaveCount(0);
  const idleCount = gets().length;
  await page.waitForTimeout(4_500);
  expect(gets()).toHaveLength(idleCount);

  // Active again, then leave the page: the connections poll stops with the unmount.
  await connectionCard(page, idleConn.id).getByRole("button", { name: "Sync now" }).click();
  await expect(connectionCard(page, idleConn.id).getByRole("button", { name: "Cancel" })).toBeVisible();
  await page.getByRole("navigation", { name: "Primary" }).getByRole("link", { name: "Overview" }).click();
  await expect(page.getByRole("heading", { name: "Overview", level: 1 })).toBeVisible();
  const leftAt = gets().length;
  await page.waitForTimeout(4_500);
  expect(gets()).toHaveLength(leftAt);
});
