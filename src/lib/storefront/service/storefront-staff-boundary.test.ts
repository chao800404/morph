import { describe, expect, it, vi } from "vitest";
import { dispatchApi, type StaffPrincipal } from "./storefront-api";

const path = "/__morph/api/v1/auth/viewer";
const cookie = "__Host-morph-staff=opaque-fixture";
function request(host = "member.example.test", credential = cookie) {
  return new Request(`https://${host}${path}?storefrontId=wrong`, {
    headers: {
      cookie: credential,
      origin: `https://${host}`,
      "X-Morph-Request": "1",
      "X-Morph-Viewer": "forged",
    },
  });
}
function fixture() {
  const viewer: StaffPrincipal = {
    kind: "cookie",
    subject: "local-user",
    credentialId: "private-credential-id",
    storefrontId: "site-a",
    scopes: ["auth:viewer"],
    expiresAt: Date.now() + 60_000,
  };
  const verify = vi.fn(
    async (
      _grant: string,
      _site: string,
      _host: string,
    ): Promise<StaffPrincipal | null> => viewer,
  );
  return { storefrontId: viewer.storefrontId, verify, audit: vi.fn() };
}

describe("staff viewer boundary before the D1 verifier is connected", () => {
  it.each([
    "",
    "__Host-morph-staff=",
    cookie + "; " + cookie,
    "__Host-morph-staffb-exchange=binder",
    "morph-pv-example=preview",
  ])(
    "rejects absent or ambiguous grant [%s] before verification",
    async (raw) => {
      const options = fixture();
      const response = await dispatchApi(request(undefined, raw), options);
      expect(response.status).toBe(401);
      expect(options.verify).not.toHaveBeenCalled();
    },
  );

  it("rejects a cookie without an installed verifier", async () => {
    const response = await dispatchApi(request(), {
      storefrontId: "site-a",
      audit: vi.fn(),
    });
    expect(response.status).toBe(401);
  });

  it("rechecks the same cookie after revocation and never returns grant data", async () => {
    const options = fixture();
    const first = await dispatchApi(request(), options);
    expect(first.status).toBe(200);
    expect(await first.json()).toEqual({ id: "local-user" });
    expect(first.headers.has("set-cookie")).toBe(false);
    options.verify.mockResolvedValueOnce(null);
    const second = await dispatchApi(request(), options);
    expect(second.status).toBe(401);
    expect(options.verify).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(options.audit.mock.calls)).not.toContain(
      "opaque-fixture",
    );
  });

  it("passes the resolved tenant and hostname to the verifier and refuses a mismatched result", async () => {
    const options = { ...fixture(), storefrontId: "site-b" };
    const response = await dispatchApi(request("second.example.test"), options);
    expect(options.verify).toHaveBeenCalledWith(
      "opaque-fixture",
      "site-b",
      "second.example.test",
    );
    expect(response.status).toBe(401);
  });

  it("does not verify a real staff cookie on preview hosts", async () => {
    const options = { ...fixture(), preview: true, storefrontId: null };
    const response = await dispatchApi(
      request("pv-example.example.test"),
      options,
    );
    expect(response.status).toBe(403);
    expect(options.verify).not.toHaveBeenCalled();
  });

  it("fails closed on a verifier outage without exposing the error", async () => {
    const options = fixture();
    options.verify.mockRejectedValueOnce(new Error("private database failure"));
    const response = await dispatchApi(request(), options);
    expect(response.status).toBe(500);
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect(await response.json()).toEqual({
      code: "internal_error",
      message: "Request failed.",
    });
  });
});
