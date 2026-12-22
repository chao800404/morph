// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from "vitest";

const sdk = vi.hoisted(() => ({
  getSandbox: vi.fn(() => ({ sdk: true })),
  proxyToSandbox: vi.fn(async () => new Response("sdk")),
}));
vi.mock("@cloudflare/sandbox", () => sdk);

import {
  PREVIEW_CONTAINER_PORT_HEADER,
  PREVIEW_CONTAINER_TOKEN_HEADER,
  previewContainerRoute,
  previewContainerUrl,
} from "./preview-container-address";
import {
  forwardToPreviewContainer,
  previewContainersBound,
  previewSession,
} from "./preview-session";
import { validateSdkPreviewAddress } from "./theme-preview-server-origin";

const ID = "0123456789abcdef0123456789abcdef";
const TOKEN = "fedcba9876543210";
const HOST = "preview.example.test";

function bound(extra: Record<string, unknown> = {}) {
  const stub = {
    exposePort: vi.fn(async (port: number) => ({ port, token: TOKEN })),
    getExposedPorts: vi.fn(async () => [{ port: 5173, token: TOKEN }]),
    startProcess: vi.fn(async () => "proc-1"),
    listProcesses: vi.fn(async () => [{ id: "proc-1" }]),
    waitForPort: vi.fn(async () => undefined),
    fetch: vi.fn(async (_request: Request) => new Response("container")),
  };
  const names: string[] = [];
  return {
    stub,
    names,
    bindings: {
      PreviewContainer: {
        idFromName: (name: string) => {
          names.push(name);
          return name;
        },
        get: () => stub,
      },
      PreviewSandbox: { sandbox: true },
      ...extra,
    } as Record<string, unknown>,
  };
}

beforeEach(() => {
  sdk.getSandbox.mockClear();
  sdk.proxyToSandbox.mockClear();
});

describe("which class a Live Preview runs under", () => {
  it("is PreviewContainer where it is bound", async () => {
    const { bindings, names } = bound();
    expect(previewContainersBound(bindings)).toBe(true);
    const session = await previewSession(bindings, ID.toUpperCase());
    expect(await session.exposePort(5173, { hostname: HOST })).toEqual({
      url: `https://5173-${ID}-${TOKEN}.${HOST}/`,
    });
    // One object per preview, however its id was written.
    expect(names).toEqual([ID]);
    expect(sdk.getSandbox).not.toHaveBeenCalled();
  });

  it("is PreviewSandbox again where the deployment asks for it, for addresses too", async () => {
    const { bindings, stub } = bound({ MORPH_PREVIEW_CONTAINER: "sandbox" });
    expect(await previewSession(bindings, ID)).toEqual({ sdk: true });
    const request = new Request(`https://5173-${ID}-${TOKEN}.${HOST}/`);
    const response = await forwardToPreviewContainer(request, bindings);
    expect(await response!.text()).toBe("sdk");
    expect(stub.fetch).not.toHaveBeenCalled();
  });

  it("is PreviewSandbox where only that is bound, and none where neither is", async () => {
    const { bindings } = bound();
    delete bindings.PreviewContainer;
    expect(previewContainersBound(bindings)).toBe(true);
    expect(await previewSession(bindings, ID)).toEqual({ sdk: true });
    delete bindings.PreviewSandbox;
    // The build and deploy class never stands in for it.
    expect(previewContainersBound({ ...bindings, Sandbox: {} })).toBe(false);
    expect(previewContainersBound(undefined)).toBe(false);
  });
});

describe("a PreviewContainer session", () => {
  it("lists its ports by the address it exposed them at", async () => {
    const { bindings } = bound();
    const session = await previewSession(bindings, ID);
    const { url } = await session.exposePort(5173, { hostname: HOST });
    expect(await session.getExposedPorts(HOST)).toEqual([
      { url, port: 5173, status: "active" },
    ]);
  });

  it("waits for a port through the process that serves it", async () => {
    const { bindings, stub } = bound();
    const session = await previewSession(bindings, ID);
    const process = await session.startProcess("vite", {});
    await process.waitForPort!(5173, { path: "/" } as never);
    expect(stub.waitForPort).toHaveBeenCalledWith("proc-1", 5173, {
      path: "/",
    });
    expect((await session.getProcess!("proc-1"))?.id).toBe("proc-1");
    expect(await session.getProcess!("proc-2")).toBeNull();
  });
});

describe("a preview's address inside the Worker", () => {
  it("passes the check every exposed address passes, and reads back", () => {
    const url = previewContainerUrl(
      { port: 5173, previewId: ID, token: TOKEN },
      HOST,
    );
    expect(
      validateSdkPreviewAddress({ url, hostname: HOST, port: 5173, env: {} }),
    ).toMatchObject({ ok: true });
    expect(previewContainerRoute(new URL(url).hostname)).toEqual({
      port: 5173,
      previewId: ID,
      token: TOKEN,
    });
  });

  it("is http, port kept, on this machine only", () => {
    const route = { port: 5173, previewId: ID, token: TOKEN };
    expect(previewContainerUrl(route, "localhost:3000")).toBe(
      `http://5173-${ID}-${TOKEN}.localhost:3000/`,
    );
    expect(previewContainerUrl(route, `localhost.${HOST}`)).toMatch(/^https:/);
  });

  it("is refused, not cut, where it would not fit a host name", () => {
    expect(() =>
      previewContainerUrl(
        { port: 5173, previewId: "a".repeat(50), token: TOKEN },
        HOST,
      ),
    ).toThrow("PREVIEW_ADDRESS_INVALID");
    expect(() =>
      previewContainerUrl({ port: 80, previewId: ID, token: TOKEN }, HOST),
    ).toThrow("PREVIEW_ADDRESS_INVALID");
  });

  it("is no other host's", () => {
    for (const host of [
      HOST,
      `pv-${ID}.${HOST}`,
      `80-${ID}-${TOKEN}.${HOST}`,
      `99999-${ID}-${TOKEN}.${HOST}`,
      `5173-${ID}.${HOST}`,
      `5173-${ID}-${TOKEN}`,
    ]) {
      expect(previewContainerRoute(host)).toBeNull();
    }
  });
});

describe("forwarding a request to a preview", () => {
  const url = `https://5173-${ID}-${TOKEN}.${HOST}/a?b=1`;

  it("names the port and token itself, whatever the request said", async () => {
    const { bindings, stub, names } = bound();
    await forwardToPreviewContainer(
      new Request(url, {
        headers: {
          [PREVIEW_CONTAINER_PORT_HEADER]: "22",
          [PREVIEW_CONTAINER_TOKEN_HEADER]: "forged",
        },
      }),
      bindings,
    );
    const sent = stub.fetch.mock.calls[0]![0];
    expect(sent.url).toBe(url);
    expect(sent.headers.get(PREVIEW_CONTAINER_PORT_HEADER)).toBe("5173");
    expect(sent.headers.get(PREVIEW_CONTAINER_TOKEN_HEADER)).toBe(TOKEN);
    expect(names).toEqual([ID]);
  });

  it("is not for a host that is no preview's", async () => {
    const { bindings, stub } = bound();
    expect(
      await forwardToPreviewContainer(
        new Request(`https://${HOST}/`),
        bindings,
      ),
    ).toBeNull();
    expect(stub.fetch).not.toHaveBeenCalled();
  });

  it("answers in the SDK's words when the object cannot be reached", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const { bindings, stub } = bound();
    stub.fetch.mockRejectedValue(new Error("reset"));
    const response = await forwardToPreviewContainer(
      new Request(url),
      bindings,
    );
    expect(response!.status).toBe(500);
    expect(await response!.text()).toBe("Proxy routing error");
  });
});
