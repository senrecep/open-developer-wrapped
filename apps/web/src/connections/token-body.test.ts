import { describe, expect, it } from "vitest";
import { extraFieldValue, tokenConnectBody, tokenExtraFields } from "./token-body";

const BASE = { provider: "prov-alpha", authMethodId: "some_token", token: "synthetic-token" };
const asEmail = () => "email" as const;
const asText = () => "text" as const;

describe("tokenExtraFields", () => {
  it("keeps known fields in server order, once each", () => {
    expect(tokenExtraFields({ extraFields: ["username", "email", "username"] })).toEqual(["username", "email"]);
    expect(tokenExtraFields({})).toEqual([]);
  });

  it("knows the fine-grained resource owner field", () => {
    expect(tokenExtraFields({ extraFields: ["resourceOwner"] })).toEqual(["resourceOwner"]);
    expect(tokenConnectBody(BASE, ["resourceOwner"], { resourceOwner: "  example-org " }, asText)).toEqual({ ...BASE, resourceOwner: "example-org" });
    expect(tokenConnectBody(BASE, ["resourceOwner"], { resourceOwner: " " }, asText)).toBeNull();
  });
});

describe("extraFieldValue", () => {
  it("trims, enforces the 254-character limit and checks emails", () => {
    expect(extraFieldValue("  octocat@example.com ", "email")).toBe("octocat@example.com");
    expect(extraFieldValue("octocat", "email")).toBeNull();
    expect(extraFieldValue("octocat", "text")).toBe("octocat");
    expect(extraFieldValue("   ", "text")).toBeNull();
    expect(extraFieldValue(`${"a".repeat(242)}@example.com`, "email")).toBe(`${"a".repeat(242)}@example.com`);
    expect(extraFieldValue(`${"a".repeat(243)}@example.com`, "email")).toBeNull();
  });
});

describe("tokenConnectBody", () => {
  it("sends exactly the listed fields, trimmed", () => {
    expect(tokenConnectBody(BASE, ["username"], { username: " octocat@example.com ", email: "ignored@example.com" }, asEmail)).toEqual({
      ...BASE,
      username: "octocat@example.com",
    });
    expect(tokenConnectBody(BASE, [], { username: "octocat" }, asText)).toEqual(BASE);
  });

  it("returns null while a listed field is missing or invalid", () => {
    expect(tokenConnectBody(BASE, ["username"], {}, asEmail)).toBeNull();
    expect(tokenConnectBody(BASE, ["username"], { username: "not-an-email" }, asEmail)).toBeNull();
  });

  it("keeps the write-scope acknowledgement", () => {
    expect(tokenConnectBody({ ...BASE, acknowledgeWriteScope: true }, ["email"], { email: "hubot@example.com" }, asEmail)).toEqual({
      ...BASE,
      acknowledgeWriteScope: true,
      email: "hubot@example.com",
    });
  });
});
