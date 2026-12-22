// @vitest-environment node
import { describe, expect, it, vi } from "vitest";

// The SDK needs the Workers runtime; a stand-in whose `exec` each test sets.
const execImpl = vi.hoisted(() => ({
  current: (async () => ({ exitCode: 0 })) as (
    command: string,
    options?: unknown,
  ) => Promise<unknown>,
}));
vi.mock("@cloudflare/sandbox", () => {
  class Sandbox {
    async onStart() {}
    onStop(_params: unknown) {}
    exec(command: string, options?: unknown) {
      return execImpl.current(command, options);
    }
  }
  return { Sandbox };
});

import {
  classifySandboxStartError,
  SandboxStartProbeError,
} from "@/lib/storefront/compiler/sandbox-build-start";
import { Sandbox } from "./build-sandbox";

describe("the build container class", () => {
  it("probes with a command that has no effect, and answers ok", async () => {
    const exec = vi.fn(async () => ({ exitCode: 0 }));
    execImpl.current = exec;
    const sandbox = new (Sandbox as unknown as new () => Sandbox)();

    await expect(sandbox.probeStart(1234)).resolves.toEqual({ ok: true });
    expect(exec).toHaveBeenCalledWith("true", { cwd: "/", timeout: 1234 });
  });

  it("answers a failed start as a value that keeps the SDK's fields", async () => {
    execImpl.current = async () => {
      throw Object.assign(new Error("Container failed to start"), {
        name: "SandboxError",
        code: "INTERNAL_ERROR",
        context: { phase: "startup", error: "Container failed to start" },
      });
    };
    const sandbox = new (Sandbox as unknown as new () => Sandbox)();

    const answer = structuredClone(await sandbox.probeStart(1000));
    expect(answer).toMatchObject({
      ok: false,
      code: "INTERNAL_ERROR",
      context: { phase: "startup" },
    });
    if (answer.ok) throw new Error("unreachable");
    expect(classifySandboxStartError(new SandboxStartProbeError(answer))).toBe(
      "startup",
    );
  });
});

describe("the build container's own file reads", () => {
  type Handler = (
    request: Request,
    env: unknown,
    ctx: { containerId: string },
  ) => Promise<Response>;
  type Lifecycle = { onStart(): Promise<void>; onStop(params: unknown): unknown };
  const make = () => {
    const sandbox = new (Sandbox as unknown as new () => Sandbox & Lifecycle)();
    const names: string[] = [];
    const env = {
      Sandbox: {
        idFromString: (id: string) => (names.push(id), id),
        get: () => sandbox,
      },
      R2_BUCKET: {
        get: async (key: string) =>
          key === "blob" ? { size: 3, body: new Blob(["abc"]).stream() } : null,
      },
    };
    const handlers = (
      Sandbox as unknown as { outboundByHost: Record<string, Handler> }
    ).outboundByHost;
    const read = (token: string, path = "/0") =>
      handlers["files.morph.internal"]!(
        new Request(`http://files.morph.internal${path}`, {
          headers: { "x-morph-transfer": token },
        }),
        env,
        { containerId: "own-container" },
      );
    return { sandbox, read, names, handlers };
  };
  const files = [{ key: "blob", sizeBytes: 3 }];

  it("answers only its own host, so the build keeps its network", () => {
    const { handlers } = make();
    expect(Object.keys(handlers)).toEqual(["files.morph.internal"]);
    expect((Sandbox as unknown as { outbound?: unknown }).outbound).toBeUndefined();
  });

  it("reads a listed file of the container that asks", async () => {
    const { sandbox, read, names } = make();
    await sandbox.onStart();
    const token = await sandbox.openFileTransfer(files);
    const response = await read(token!);
    expect(await response.text()).toBe("abc");
    expect(names).toEqual(["own-container"]);
    expect((await read(token!, "/1")).status).toBe(403);
    expect((await read("a".repeat(64))).status).toBe(403);
  });

  it("opens nothing before a start it saw, after the seal, or after a stop", async () => {
    const { sandbox, read } = make();
    expect(await sandbox.openFileTransfer(files)).toBeNull();
    await sandbox.onStart();
    const token = await sandbox.openFileTransfer(files);
    await sandbox.sealFileTransfers();
    expect((await read(token!)).status).toBe(403);
    expect(await sandbox.openFileTransfer(files)).toBeNull();
    await sandbox.onStart();
    expect(await sandbox.openFileTransfer(files)).not.toBeNull();
    sandbox.onStop({});
    expect(await sandbox.openFileTransfer(files)).toBeNull();
  });
});
