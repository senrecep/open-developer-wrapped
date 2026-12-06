import type { Page } from "@playwright/test";
import { expect, test } from "./mock-api";

// Repository settings and identity review (report §13.3, §13.4): what each control sends, optimistic updates that are
// put back when the server refuses, and the attribution recompute reported after every identity change.

async function openRepos(page: Page) {
  await page.goto("/repos");
  await expect(page.getByRole("heading", { name: "Repositories", level: 1 })).toBeVisible();
  await expect(page.getByRole("table", { name: "Repositories" })).toBeVisible();
}

const row = (page: Page, id: string) => page.locator(`tr[data-repo-id="${id}"]`);

test("the repository table shows access, filtered, fork and excluded as words", async ({ page }) => {
  await openRepos(page);
  await expect(page.getByRole("table", { name: "Repositories" }).locator("tbody tr")).toHaveCount(5);
  await expect(row(page, "repo-hello")).toContainText("Accessible");
  await expect(row(page, "repo-hello")).toContainText("Hello world copies");
  await expect(row(page, "repo-hello-fork")).toContainText("Fork");
  await expect(row(page, "repo-legacy")).toContainText("Access lost");
  await expect(row(page, "repo-vendored")).toContainText("Filtered");
  await expect(row(page, "repo-vendored")).toContainText("Excluded");
  await expect(row(page, "repo-vendored")).toContainText("Never");
  await expect(page.getByLabel("Exclude octocat/vendored-deps")).toBeChecked();
  await expect(page.getByLabel("Branches counted for octocat/hello-world")).toHaveValue("all_branches");
  await expect(page.getByLabel("Branches counted for octo-org/spoon-knife")).toHaveValue("default");
});

test("filtered mode and a commit walk stopped at the cost cap show as repository caveats", async ({ page, mock }) => {
  mock.on("GET", "/api/sync", () => ({
    json: {
      ...mock.sync,
      issues: [
        ...mock.sync.issues,
        {
          code: "heuristic_stop",
          connectionId: "conn-active",
          repoFullName: "octo-org/spoon-knife",
          stream: "commits",
          firstSeenAt: new Date().toISOString(),
          lastSeenAt: new Date().toISOString(),
          detail: null,
        },
      ],
    },
  }));
  await openRepos(page);
  await expect(row(page, "repo-vendored").locator('[data-repo-caveat="filtered_mode"]')).toHaveText("Filtered mode");
  await expect(row(page, "repo-spoon").locator('[data-repo-caveat="heuristic_stop"]')).toHaveText("Partly synced");
  await expect(row(page, "repo-hello").locator("[data-repo-caveat]")).toHaveCount(0);
  await expect(page.locator('[data-repo-caveat-legend="filtered_mode"]')).toContainText(
    "Repository switched to filtered mode (very large history). Only your own commits are listed for this large repository.",
  );
  await expect(page.locator('[data-repo-caveat-legend="heuristic_stop"]')).toContainText(
    "Commit walk stopped at the cost cap; it continues on the next sync. This repository's history is large; sync continues where it stopped on the next run.",
  );
  // The old legend described a repository filter that hides everything; filtered mode still counts your own commits.
  await expect(page.getByText("hidden by its connection's repository filter")).toHaveCount(0);
});

test("the repository table works when the sync overview cannot be loaded", async ({ page, mock }) => {
  mock.on("GET", "/api/sync", () => ({ status: 500, json: { error: "internal" } }));
  await openRepos(page);
  await expect(page.getByRole("table", { name: "Repositories" }).locator("tbody tr")).toHaveCount(5);
  await expect(row(page, "repo-vendored").locator('[data-repo-caveat="filtered_mode"]')).toHaveText("Filtered mode");
  await expect(page.locator("[data-repo-caveat=heuristic_stop]")).toHaveCount(0);
});

test("a per-repository scope sends a PATCH with just that scope, and back to default sends null", async ({ page, mock }) => {
  await openRepos(page);
  const select = page.getByLabel("Branches counted for octo-org/spoon-knife");
  await select.selectOption("all_branches");
  await expect.poll(() => mock.callsTo("PATCH", "/api/repos/repo-spoon").map((c) => c.body)).toEqual([{ scope: "all_branches" }]);
  await expect(select).toHaveValue("all_branches");

  await select.selectOption("default");
  await expect.poll(() => mock.callsTo("PATCH", "/api/repos/repo-spoon").map((c) => c.body)).toEqual([{ scope: "all_branches" }, { scope: null }]);
  await expect(select).toHaveValue("default");
});

test("the exclude toggle sends a PATCH and keeps the new state", async ({ page, mock }) => {
  await openRepos(page);
  const box = page.getByLabel("Exclude octo-org/hello-world");
  await expect(box).not.toBeChecked();
  await box.check();
  await expect.poll(() => mock.callsTo("PATCH", "/api/repos/repo-hello").map((c) => c.body)).toEqual([{ excluded: true }]);
  await expect(box).toBeChecked();
  await expect(row(page, "repo-hello")).toContainText("Excluded");
});

test("a refused change is put back and explained", async ({ page, mock }) => {
  let release: () => void = () => undefined;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  await page.route("**/api/repos/repo-spoon", async (route) => {
    if (route.request().method() !== "PATCH") return route.fallback();
    await gate;
    return route.fallback();
  });
  mock.on("PATCH", "/api/repos/repo-spoon", () => ({ status: 500, json: { error: "internal_error" } }));
  await openRepos(page);
  const box = page.getByLabel("Exclude octo-org/spoon-knife");
  await box.check();
  // Optimistic: checked while the server has not answered yet.
  await expect(box).toBeChecked();
  release();
  await expect(page.getByRole("alert")).toContainText("Could not change octo-org/spoon-knife; it was put back.");
  await expect(box).not.toBeChecked();
});

test("the default scope and the exclusion mode are saved with PUT /api/repos/settings", async ({ page, mock }) => {
  await openRepos(page);
  await page.getByLabel("Branches counted by default").selectOption("all_branches");
  await expect.poll(() => mock.callsTo("PUT", "/api/repos/settings").map((c) => c.body)).toEqual([{ defaultScope: "all_branches" }]);
  // Repositories that follow the default follow it at once.
  await expect(page.getByLabel("Branches counted for octo-org/spoon-knife").locator("option[value=default]")).toHaveText("Default (All branches)");

  await page.getByRole("radio", { name: "This copy only" }).check();
  await expect.poll(() => mock.callsTo("PUT", "/api/repos/settings").at(-1)?.body).toEqual({ exclusionMode: "this_copy_only" });
  await expect(page.getByRole("radio", { name: "This copy only" })).toBeChecked();
});

test("a group needs a name and two repositories, and is sent as one POST", async ({ page, mock }) => {
  await openRepos(page);
  const form = page.getByRole("form", { name: "Create a group" });
  const create = form.getByRole("button", { name: "Create group" });
  await expect(create).toBeDisabled();
  await form.getByLabel("Group name").fill("Spoon copies");
  await form.getByLabel("Kind").selectOption("mirror_set");
  await form.getByRole("checkbox", { name: "octo-org/spoon-knife" }).check();
  await expect(create).toBeDisabled();
  await expect(form).toContainText("Pick at least two. 1 selected.");
  await form.getByRole("checkbox", { name: "octo-org/legacy-tools" }).check();
  await expect(create).toBeEnabled();
  await create.click();

  await expect.poll(() => mock.callsTo("POST", "/api/repos/groups").map((c) => c.body)).toEqual([
    { name: "Spoon copies", kind: "mirror_set", repositoryIds: ["repo-spoon", "repo-legacy"] },
  ]);
  await expect(page.getByRole("status").filter({ hasText: 'Group "Spoon copies" created.' })).toBeVisible();
  await expect(row(page, "repo-spoon")).toContainText("Spoon copies");
  await expect(page.getByRole("button", { name: "Delete group Spoon copies" })).toBeVisible();
});

test("a repository already in a group of that kind is refused with an explanation", async ({ page, mock }) => {
  await openRepos(page);
  const form = page.getByRole("form", { name: "Create a group" });
  await form.getByLabel("Group name").fill("More copies");
  await form.getByLabel("Kind").selectOption("mirror_set");
  await form.getByRole("checkbox", { name: "octo-org/hello-world" }).check();
  await form.getByRole("checkbox", { name: "octo-org/spoon-knife" }).check();
  await form.getByRole("button", { name: "Create group" }).click();
  await expect.poll(() => mock.callsTo("POST", "/api/repos/groups").length).toBe(1);
  await expect(page.getByRole("alert")).toContainText("Could not create the group. One of these repositories is already in a group of this kind.");
  await expect(page.getByRole("button", { name: "Delete group More copies" })).toHaveCount(0);
  // The form keeps what was typed so the selection can be fixed.
  await expect(form.getByLabel("Group name")).toHaveValue("More copies");
});

test("deleting a group removes it from the table", async ({ page, mock }) => {
  await openRepos(page);
  await page.getByRole("button", { name: "Delete group Hello world copies" }).click();
  await expect.poll(() => mock.callsTo("DELETE", "/api/repos/groups/group-mirror").length).toBe(1);
  await expect(page.getByRole("button", { name: "Delete group Hello world copies" })).toHaveCount(0);
  await expect(row(page, "repo-hello")).not.toContainText("Hello world copies");
});

async function openIdentity(page: Page) {
  await page.goto("/identity");
  await expect(page.getByRole("heading", { name: "Identity", level: 1 })).toBeVisible();
  await expect(page.getByRole("table", { name: "Suggested aliases" })).toBeVisible();
}

test("adding an email reports how many commits were attributed", async ({ page, mock }) => {
  await openIdentity(page);
  await page.getByLabel("Email address").fill("dev@example.com");
  await page.getByRole("button", { name: "Add email" }).click();
  await expect.poll(() => mock.callsTo("POST", "/api/identity/aliases").map((c) => c.body)).toEqual([{ kind: "email", email: "dev@example.com" }]);
  const status = page.locator(".notices[role=status]");
  await expect(status).toContainText("Recomputed: 42 commits attributed.");
  await expect(status).toContainText("Updated statistics arrive with the next background job.");
  await expect(page.getByLabel("Email address")).toHaveValue("");
  await expect(page.getByRole("table", { name: "Your aliases" })).toContainText("dev@example.com");
});

test("an invalid or duplicate email is refused with a message", async ({ page, mock }) => {
  await openIdentity(page);
  await page.getByLabel("Email address").fill("not an email");
  await page.getByRole("button", { name: "Add email" }).click();
  await expect(page.getByRole("alert")).toHaveText("Enter a valid email address.");
  expect(mock.callsTo("POST", "/api/identity/aliases")).toHaveLength(0);

  const existing = mock.aliases.find((a) => a.kind === "email");
  if (!existing) throw new Error("aliases fixture has no email alias");
  await page.getByLabel("Email address").fill(existing.value);
  await page.getByRole("button", { name: "Add email" }).click();
  await expect.poll(() => mock.callsTo("POST", "/api/identity/aliases").length).toBe(1);
  await expect(page.getByRole("alert")).toHaveText("This email is already in your list of aliases.");
  await expect(page.getByLabel("Email address")).toHaveValue(existing.value);
  await expect(page.locator(".notices .notice")).toHaveCount(0);
});

test("confirming all suggestions reports the recompute", async ({ page, mock }) => {
  mock.reattribution = { attributed: 7, unattributed: 2, promoted: 0, statsJobsEnqueued: 1 };
  await openIdentity(page);
  await page.getByRole("button", { name: "Confirm all" }).click();
  await expect.poll(() => mock.callsTo("POST", "/api/identity/aliases/confirm-all").length).toBe(1);
  const status = page.locator(".notices[role=status]");
  await expect(status).toContainText("Recomputed: 7 commits attributed.");
  await expect(status).toContainText("2 commits still match no confirmed alias.");
  await expect(page.getByText("No suggestions waiting for review.")).toBeVisible();
});
