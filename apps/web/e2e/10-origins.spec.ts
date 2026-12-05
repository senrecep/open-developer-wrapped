import { expect, readFixture, stamp, test } from "./mock-api";

// Privacy (report §13.8): the browser talks to this server only. No fonts, analytics, avatars or provider APIs are
// loaded from anywhere else, on any P3 screen.

const ROUTES = [
  { path: "/", heading: "Open Developer Wrapped" },
  { path: "/repos", heading: "Repositories" },
  { path: "/identity", heading: "Identity" },
  { path: "/about-data", heading: "About the data" },
  { path: "/connections", heading: "Connections" },
] as const;

test("every request on every screen goes to the app's own origin", async ({ page, mock, baseURL }) => {
  if (!baseURL) throw new Error("baseURL is not configured");
  const origin = new URL(baseURL).origin;
  mock.dashboard = stamp(readFixture("dashboard-mixed"));
  for (const route of ROUTES) {
    await page.goto(route.path);
    await expect(page.getByRole("heading", { level: 1, name: route.heading })).toBeVisible();
  }
  // Follow in-app links too: the identity call to action on a tile and the about-data anchors.
  await page.goto("/");
  await page.getByRole("link", { name: "Confirm your emails" }).click();
  await expect(page).toHaveURL(/\/identity$/);
  await page.goto("/about-data#reviews");
  await expect(page.getByRole("heading", { name: "Reviews", level: 2 })).toBeFocused();

  expect(mock.seen.length).toBeGreaterThan(0);
  const origins = new Set(mock.seen.map((r) => new URL(r.url).origin));
  expect([...origins]).toEqual([origin]);
  expect(mock.foreign).toEqual([]);
});
