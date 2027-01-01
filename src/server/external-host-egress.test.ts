// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const spies = vi.hoisted(() => ({
  approvedOrigins: vi.fn(),
  recordAsked: vi.fn(),
  resolve4: vi.fn(),
  resolve6: vi.fn(),
  readSiteSecretsForHost: vi.fn(),
}));
vi.mock("node:dns/promises", () => ({
  default: spies,
  resolve4: spies.resolve4,
  resolve6: spies.resolve6,
}));
vi.mock("@/lib/storefront/external-hosts/storefront-external-host.dal", () => ({
  storefrontExternalHostDal: spies,
}));

vi.mock("@/lib/storefront/secrets/storefront-secrets.server", () => ({
  readSiteSecretsForHost: spies.readSiteSecretsForHost,
}));

import { siteSecretPlaceholder } from "@/lib/storefront/external-hosts/site-secret-placeholder";
import {
  answerContainerExternalHost,
  resetExternalHostEgress,
} from "./external-host-egress";

const env = { PUBLIC_URL: "https://admin.shop.example" };
const API = "https://api.example.com";
const readSite = vi.fn();
const outside = vi.fn();
const waiting: Promise<unknown>[] = [];

const ask = (url: string, containerId = "c1") =>
  answerContainerExternalHost(new Request(url), {
    containerId,
    readSite,
    env,
    waitUntil: (work) => void waiting.push(work),
  });

beforeEach(() => {
  resetExternalHostEgress();
  for (const spy of [...Object.values(spies), readSite, outside])
    spy.mockReset();
  readSite.mockResolvedValue("sf-1");
  spies.approvedOrigins.mockResolvedValue(new Map([[API, ["API_KEY"]]]));
  spies.recordAsked.mockResolvedValue(undefined);
  spies.resolve4.mockResolvedValue(["93.184.215.14"]);
  spies.resolve6.mockRejectedValue(new Error("ENODATA"));
  outside.mockImplementation(async () => new Response("data"));
  vi.stubGlobal("fetch", outside);
});
afterEach(async () => {
  await Promise.all(waiting.splice(0));
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("a preview container's request to another host", () => {
  it("is answered when its own site's admin allowed the host", async () => {
    const answer = await ask(`${API}/items`);
    expect(answer.kind === "answered" && (await answer.response.text())).toBe(
      "data",
    );
    expect(spies.approvedOrigins).toHaveBeenCalledWith("sf-1");
    expect(spies.recordAsked).not.toHaveBeenCalled();
  });

  // https://github.com/cloudflare/workerd/issues/6886
  it("is answered for a host behind an alias, which workerd lists as an address", async () => {
    spies.resolve4.mockResolvedValue(["shop.cdn.example.", "93.184.215.14"]);
    expect((await ask(API)).kind).toBe("answered");
  });

  it.each([
    ["a private address behind the alias", ["shop.cdn.example.", "10.0.0.7"]],
    ["an alias and no address", ["shop.cdn.example."]],
    ["something that is neither", ["93.184.215.14", "fe80::1%eth0"]],
  ])("is still refused for %s", async (_, answers) => {
    spies.resolve4.mockResolvedValue(answers);
    expect(await ask(API)).toEqual({ kind: "refused", reason: "NOT_PUBLIC" });
    expect(outside).not.toHaveBeenCalled();
  });

  it("is refused in a container Core never named a site for", async () => {
    for (const read of [
      async () => null,
      async () => {
        throw new Error("gone");
      },
    ]) {
      readSite.mockImplementation(read);
      expect(await ask(`${API}/items`)).toEqual({
        kind: "refused",
        reason: "UNAVAILABLE",
      });
    }
    expect(outside).not.toHaveBeenCalled();
    expect(spies.recordAsked).not.toHaveBeenCalled();
  });

  it("records a host nobody allowed once, by its origin alone", async () => {
    for (let n = 0; n < 5; n++)
      await ask(`https://other.example.com/private?key=secret-${n}`);
    expect(spies.recordAsked).toHaveBeenCalledTimes(1);
    expect(spies.recordAsked).toHaveBeenCalledWith({
      storefrontId: "sf-1",
      origin: "https://other.example.com",
      now: expect.any(String),
    });
    expect(outside).not.toHaveBeenCalled();
  });

  it("carries only the secrets its host was given", async () => {
    spies.readSiteSecretsForHost.mockResolvedValue(
      new Map([["API_KEY", "real-value"]]),
    );
    const send = (name: string) =>
      answerContainerExternalHost(
        new Request(API, {
          headers: { authorization: `Bearer ${siteSecretPlaceholder(name)}` },
        }),
        { containerId: "c1", readSite, env, waitUntil: () => undefined },
      );
    await send("API_KEY");
    expect(spies.readSiteSecretsForHost).toHaveBeenLastCalledWith("sf-1", [
      "API_KEY",
    ]);
    expect(outside.mock.lastCall![0].headers.get("authorization")).toBe(
      "Bearer real-value",
    );
    spies.readSiteSecretsForHost.mockResolvedValue(new Map());
    await send("OTHER_KEY");
    expect(spies.readSiteSecretsForHost).toHaveBeenLastCalledWith("sf-1", []);
    expect(
      outside.mock.lastCall![0].headers.get("authorization"),
    ).not.toContain("real-value");
  });

  it("does not offer a host that could never be allowed", async () => {
    await ask("https://admin.shop.example/api");
    await ask("http://other.example.com/");
    await ask("https://10.0.0.1/");
    expect(spies.recordAsked).not.toHaveBeenCalled();
  });

  it("is still refused when recording it fails", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    spies.recordAsked.mockRejectedValue(new Error("D1 is busy"));
    expect(await ask("https://other.example.com/")).toEqual({
      kind: "refused",
      reason: "NOT_APPROVED",
    });
  });

  it("reads the list once for a page's many requests, and again soon after", async () => {
    vi.useFakeTimers();
    await Promise.all([ask(`${API}/1`)]);
    for (let n = 0; n < 10; n++) await ask(`${API}/${n}`);
    expect(spies.approvedOrigins).toHaveBeenCalledTimes(1);
    expect(readSite).toHaveBeenCalledTimes(1);
    spies.approvedOrigins.mockResolvedValue(new Map());
    vi.advanceTimersByTime(5_001);
    expect(await ask(`${API}/late`)).toEqual({
      kind: "refused",
      reason: "NOT_APPROVED",
    });
  });

  it("is refused when the name has no public address", async () => {
    spies.resolve4.mockResolvedValue(["10.0.0.5"]);
    expect(await ask(`${API}/`)).toEqual({
      kind: "refused",
      reason: "NOT_PUBLIC",
    });
    resetExternalHostEgress();
    spies.resolve4.mockRejectedValue(new Error("ENOTFOUND"));
    expect(await ask(`${API}/`)).toEqual({
      kind: "refused",
      reason: "NOT_PUBLIC",
    });
  });

  it("gives up on a host that does not begin to answer", async () => {
    vi.useFakeTimers();
    outside.mockImplementation(
      (_request: Request, init: RequestInit) =>
        new Promise((_, reject) =>
          init.signal!.addEventListener("abort", () =>
            reject(new Error("aborted")),
          ),
        ),
    );
    const answer = ask(`${API}/slow`);
    await vi.advanceTimersByTimeAsync(30_001);
    expect(await answer).toEqual({ kind: "refused", reason: "UNREACHABLE" });
  });
});
