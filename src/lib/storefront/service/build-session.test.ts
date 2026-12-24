// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from "vitest";

const sdk = vi.hoisted(() => ({
  getSandbox: vi.fn((_binding: unknown, id: string) => ({ sdk: id })),
}));
vi.mock("@cloudflare/sandbox", () => sdk);

import {
  buildContainersBound,
  buildPreviewContainersBound,
  buildPreviewSession,
  buildSession,
} from "./build-session";

function namespace(stub: Record<string, unknown>) {
  const names: string[] = [];
  return {
    names,
    binding: {
      idFromName: (name: string) => name,
      get: (name: string) => (names.push(name), stub),
    },
  };
}

beforeEach(() => sdk.getSandbox.mockClear());

describe("which class a build runs under", () => {
  it("is the runtime's own where it is bound, by the same name", async () => {
    const readFile = vi.fn(async () => ({ content: new Uint8Array([1]) }));
    const destroy = vi.fn(async () => undefined);
    const { names, binding } = namespace({ readFile, destroy });
    const bindings = { Sandbox: {}, BuildContainer: binding };
    const session = await buildSession(bindings, "build-1");
    await session.readFile("/a", { encoding: "none", sessionId: "other" });
    // Nothing two commands share: every one of them runs beside the others.
    await session.createSession!({ id: "other" });
    expect(readFile).toHaveBeenCalledWith("/a", { encoding: "none" });
    await session.destroy();
    expect(destroy).toHaveBeenCalledOnce();
    expect(new Set(names)).toEqual(new Set(["build-1"]));
    expect(sdk.getSandbox).not.toHaveBeenCalled();
  });

  it("is the SDK's where it is not, or where the way back is taken", async () => {
    const Sandbox = {};
    const { binding } = namespace({});
    for (const bindings of [
      { Sandbox },
      { Sandbox, BuildContainer: binding, MORPH_BUILD_CONTAINER: "sandbox" },
    ]) {
      expect(await buildSession(bindings, "build-1")).toEqual({
        sdk: "build-1",
      });
      expect(sdk.getSandbox).toHaveBeenLastCalledWith(Sandbox, "build-1");
    }
  });

  it("is none where neither is bound", () => {
    expect(buildContainersBound({})).toBe(false);
    expect(buildContainersBound(undefined)).toBe(false);
    expect(buildContainersBound({ BuildContainer: {} })).toBe(true);
    expect(buildContainersBound({ Sandbox: {} })).toBe(true);
    // The way back needs what it goes back to.
    expect(
      buildContainersBound({
        BuildContainer: {},
        MORPH_BUILD_CONTAINER: "sandbox",
      }),
    ).toBe(false);
  });
});

describe("which class a Build Preview runs under", () => {
  it("is the runtime's own, whose processes wait for their port", async () => {
    const waitForPort = vi.fn(async () => undefined);
    const { names, binding } = namespace({
      waitForPort,
      startProcess: async () => "proc-1",
      listProcesses: async () => [
        { id: "proc-1", command: "wrangler dev", status: "running" },
      ],
    });
    const session = await buildPreviewSession(
      { BuildPreviewSandbox: {}, BuildPreviewContainer: binding },
      "bp-1",
    );
    const options = { mode: "tcp" as const, timeout: 1000 };
    const started = await session.startProcess("wrangler dev");
    expect(started.id).toBe("proc-1");
    await started.waitForPort!(8787, options);
    const [listed] = await session.listProcesses();
    expect(listed).toMatchObject({
      command: "wrangler dev",
      status: "running",
    });
    await listed!.waitForPort!(8787, options);
    expect(waitForPort.mock.calls).toEqual([
      ["proc-1", 8787, options],
      ["proc-1", 8787, options],
    ]);
    expect(names).toContain("bp-1");
  });

  it("is the SDK's by the same way back", async () => {
    const bindings = {
      BuildPreviewSandbox: { old: true },
      BuildPreviewContainer: {},
      MORPH_BUILD_CONTAINER: "sandbox",
    };
    await buildPreviewSession(bindings, "bp-1");
    // Commands share nothing, so two can run at once.
    expect(sdk.getSandbox).toHaveBeenCalledWith({ old: true }, "bp-1", {
      enableDefaultSession: false,
    });
    expect(buildPreviewContainersBound(bindings)).toBe(true);
    expect(buildPreviewContainersBound({ Sandbox: {} })).toBe(false);
  });
});
