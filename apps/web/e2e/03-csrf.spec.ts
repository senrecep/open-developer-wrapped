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
