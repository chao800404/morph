import { afterEach, expect, it, vi } from "vitest";
import { auth } from "./index";

afterEach(() => vi.unstubAllGlobals());
it("keeps the grant in same-origin browser requests and returns only the subject", async () => {
  const fetch = vi.fn(async () => Response.json({ id: "u", token: "never" }));
  vi.stubGlobal("fetch", fetch);
  vi.stubGlobal("window", {});
  expect(await auth.getViewer()).toEqual({ id: "u" });
  expect(fetch).toHaveBeenCalledWith(
    "/__morph/api/v1/auth/viewer",
    expect.objectContaining({
      credentials: "same-origin",
      redirect: "error",
      cache: "no-store",
      headers: { "X-Morph-Request": "1" },
    }),
  );
  expect(auth.signInUrl("/member")).toBe(
    "/__morph/staff-auth/begin?return=%2Fmember",
  );
  expect(() => auth.signInUrl("//another.example")).toThrow();
});
it("does not confuse preview refusal with a missing viewer", async () => {
  vi.stubGlobal("window", {});
  vi.stubGlobal(
    "fetch",
    vi
      .fn()
      .mockResolvedValueOnce(new Response(null, { status: 401 }))
      .mockResolvedValueOnce(new Response(null, { status: 403 })),
  );
  expect(await auth.getViewer()).toBeNull();
  await expect(auth.getViewer()).rejects.toMatchObject({ status: 403 });
});
