import { expect, test } from "@playwright/test";

test("state-changing request with a foreign Origin is rejected", async ({ request }) => {
  const res = await request.post("/api/setup/admin", {
    headers: { Origin: "http://evil.example" },
    data: { setupToken: "x", name: "n", email: "a@example.com", password: "irrelevant-password" },
  });
  expect(res.status()).toBe(403);
  expect(await res.json()).toEqual({ error: "csrf" });
});

test("healthz is reachable without auth", async ({ request }) => {
  const res = await request.get("/healthz");
  expect(res.status()).toBe(200);
  expect(await res.json()).toEqual({ status: "ok" });
});

for (const method of ["PUT", "DELETE"] as const) {
  test(`${method} /api/publications with a foreign Origin is rejected before any session check`, async ({ request }) => {
    const res = await request.fetch("/api/publications/report-x", {
      method,
      headers: { Origin: "http://evil.example" },
      ...(method === "PUT" ? { data: { options: {} } } : {}),
    });
    expect(res.status()).toBe(403);
    expect(await res.json()).toEqual({ error: "csrf" });
  });
}
