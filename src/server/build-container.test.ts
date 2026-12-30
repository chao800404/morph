// @vitest-environment node
import { spawn } from "node:child_process";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// As in preview-container.test.ts: what the runtime does with a container is
// checked against a real one (the container E2E).
vi.mock("cloudflare:workers", () => {
  class Base {
    constructor(
      readonly ctx: unknown,
      readonly env: unknown,
    ) {}
  }
  return { DurableObject: Base, WorkerEntrypoint: Base, env: {} };
});

import {
  classifySandboxStartError,
  SandboxStartProbeError,
} from "@/lib/storefront/compiler/sandbox-build-start";
import { BuildContainer, BuildContainerEgress } from "./build-container";
import { ONCE_READ } from "./container-object";
import { newPreviewProcessId } from "./preview-container-processes";
import {
  FAKE_IMAGE,
  FakeContainer,
  fakeObjectState,
} from "./container-fake.test-support";

const NO_ROOM =
  "there is no container instance that can be provided to this durable object";

function setUp(options: { running?: boolean } = {}) {
  const container = new FakeContainer();
  if (options.running) {
    container.start({});
    container.asked.length = 0;
  }
  const state = fakeObjectState(container, "BuildContainerEgress");
  const object = new BuildContainer(state.ctx as never, {} as never);
  return { container, object, ...state };
}

beforeEach(() => {
  vi.spyOn(console, "info").mockImplementation(() => undefined);
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("starting a build container", () => {
  it("gives it the network, and answers two hosts itself from before it starts", async () => {
    const { object, container } = setUp();
    await object.exec("true");
    expect(container.asked.slice(0, 3)).toEqual([
      'http files.morph.internal {"containerId":"object-1"}',
      'http external.morph.internal {"containerId":"object-1"}',
      "start",
    ]);
    expect(container.starts[0]).toMatchObject({
      image: FAKE_IMAGE,
      enableInternet: true,
      instance: { vcpu: 4, memoryMib: 12288, diskMb: 12000 },
    });
  });

  it("points no program at a certificate that is not there", async () => {
    const { object, container } = setUp();
    await object.exec("true", { env: { NODE_ENV: "production" } });
    expect(container.starts[0]!.env).toEqual({ HOME: "/root" });
    expect(container.environments.at(-1)).toEqual({
      HOME: "/root",
      NODE_ENV: "production",
    });
  });

  it("asks again where the platform has no room, and no more once stopped", async () => {
    vi.useFakeTimers();
    const { object, container } = setUp();
    let refusals = 2;
    container.refuse = () => (refusals-- > 0 ? NO_ROOM : null);
    const made = object.mkdir("/workspace/a", { recursive: true });
    await vi.advanceTimersByTimeAsync(60_000);
    await made;
    expect(container.starts).toHaveLength(3);

    await object.destroy();
    refusals = Infinity;
    const stopped = object.mkdir("/workspace/b").catch((error) => error);
    await vi.advanceTimersByTimeAsync(1);
    await object.destroy();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(String(await stopped)).toMatch(/no container instance|stopped/);
    expect(container.starts).toHaveLength(4);
  });

  it("does not start again what failed for another reason", async () => {
    const { object, container } = setUp();
    container.refuse = () => "image is gone";
    await expect(object.mkdir("/workspace/a")).rejects.toThrow("image is gone");
    expect(container.starts).toHaveLength(1);
  });
});

describe("the start probe", () => {
  const kind = async (object: BuildContainer) => {
    // As it arrives from another object.
    const answer = structuredClone(await object.probeStart(5_000));
    return answer.ok
      ? "ok"
      : classifySandboxStartError(new SandboxStartProbeError(answer));
  };

  it("starts the container once and answers", async () => {
    const { object, container } = setUp();
    expect(await kind(object)).toBe("ok");
    expect(await kind(object)).toBe("ok");
    expect(container.starts).toHaveLength(1);
  });

  it("tells no room from a container that did not come up", async () => {
    const { object, container } = setUp();
    container.refuse = () => NO_ROOM;
    expect(await kind(object)).toBe("container-unavailable");
    container.refuse = () => "image is gone";
    expect(await kind(object)).toBe("startup");
    // Asking again is its caller's, who knows how long the build has.
    expect(container.starts).toHaveLength(2);
  });

  it("does not have a start tried again that somebody stopped", async () => {
    const { object, container } = setUp();
    let answered!: () => void;
    container.answer = () =>
      new Promise((resolve) => {
        answered = () => resolve({});
      });
    const probed = kind(object);
    await vi.waitFor(() => expect(container.commands).toHaveLength(1));
    await object.destroy();
    answered();
    expect(await probed).toBeNull();
    expect(container.running).toBe(false);
  });

  it("gives up at the time it was given", async () => {
    vi.useFakeTimers();
    const { object, container } = setUp();
    container.answer = () => new Promise(() => {});
    const probed = kind(object);
    await vi.advanceTimersByTimeAsync(5_001);
    expect(await probed).toBe("startup");
    expect(container.asked).toContain("destroy");
  });
});

describe("a build's commands", () => {
  it("says so when one ran out of its time", async () => {
    vi.useFakeTimers();
    const { object, container } = setUp();
    await object.exec("true");
    container.answer = (argv) =>
      argv[0] === "timeout"
        ? new Promise((resolve) =>
            setTimeout(
              () => resolve({ exitCode: 124, stderr: "building..." }),
              3_000,
            ),
          )
        : {};
    const ran = object.exec("vite build", { timeout: 3_000 });
    await vi.advanceTimersByTimeAsync(3_001);
    expect(await ran).toMatchObject({
      success: false,
      exitCode: 124,
      stderr: "building...\nCommand timed out after 3000 ms",
    });
    // A command that ended itself with that code did not.
    container.answer = () => ({ exitCode: 124, stderr: "own" });
    expect((await object.exec("x", { timeout: 3_000 })).stderr).toBe("own");
  });

  it("keeps the container while one is under way, and stops it once none is", async () => {
    vi.useFakeTimers();
    const { object, container } = setUp();
    await object.exec("true");
    let end!: () => void;
    container.answer = () =>
      new Promise((resolve) => {
        end = () => resolve({});
      });
    const ran = object.exec("npm ci", { timeout: 11 * 60_000 });
    await vi.advanceTimersByTimeAsync(10 * 60_000 + 30_000);
    await object.alarm();
    expect(container.running).toBe(true);
    end();
    await ran;
    container.answer = () => ({});
    await vi.advanceTimersByTimeAsync(10 * 60_000 + 1);
    await object.alarm();
    expect(container.running).toBe(false);
  });

  // moby/moby#53614: unread, about 1.5 MB locks Docker up for good.
  it("lets nothing that may write a lot begin before its output is read", async () => {
    const { object, container } = setUp();
    await object.mkdir("/a");
    container.commands.length = 0;
    container.inputs.length = 0;
    container.answer = () => ({ stdout: "x".repeat(1_500_000) });
    expect((await object.exec("vite build")).stdout).toHaveLength(1_500_000);
    expect((await object.readFile("/a")).content).toHaveLength(1_500_000);
    expect((await object.listFiles("/a")).success).toBe(true);
    const { stdout, stderr } = await object.getProcessLogs(
      newPreviewProcessId(),
    );
    expect(stdout.length + stderr.length).toBe(3_000_000);
    expect(container.commands).toHaveLength(5);
    expect(container.commands[1]).toEqual(["cat", "--", "/a"]);
    for (const input of container.inputs) {
      expect(await new Response(input).text()).toBe("\n");
    }
  });

  it("holds a command back in a real shell, and then runs it as it was given", async () => {
    const script = 'printf "%s|" "$@"; cat; exit 7';
    const child = spawn("bash", [
      ...["-c", ONCE_READ, "morph"],
      ...["bash", "-c", script, "x", "a b", "$(id)", "c'\nd"],
    ]);
    let written = "";
    child.stdout.on("data", (chunk) => (written += chunk));
    const ended = new Promise((resolve) => child.on("close", resolve));
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(written).toBe("");
    child.stdin.end("\nits own input");
    expect(await ended).toBe(7);
    expect(written).toBe("a b|$(id)|c'\nd|its own input");
  });

  it("hands a large file on as a stream, and a small one as it is", async () => {
    const { object, container } = setUp();
    await object.mkdir("/");
    container.answer = () => ({ stdout: "x".repeat(17 * 1024 * 1024) });
    const large = await object.readFile("/a", { encoding: "none" });
    expect(large.content).toBeInstanceOf(ReadableStream);
    expect(
      (await new Response(large.content as ReadableStream).arrayBuffer())
        .byteLength,
    ).toBe(17 * 1024 * 1024);
    container.answer = () => ({ stdout: "abc" });
    expect((await object.readFile("/a", { encoding: "none" })).content).toEqual(
      new TextEncoder().encode("abc"),
    );
  });
});

describe("the stored files a build container reads", () => {
  const files = [{ key: "blob", sizeBytes: 3 }];
  const reader = (object: BuildContainer) => {
    const asked: string[] = [];
    const egress = new BuildContainerEgress(
      { props: { containerId: "own-container" } } as never,
      {
        BuildContainer: {
          idFromString: (id: string) => (asked.push(id), id),
          get: () => object,
        },
        R2_BUCKET: {
          get: async () => ({ size: 3, body: new Blob(["abc"]).stream() }),
        },
      } as never,
    );
    const read = (token: string, path = "/0") =>
      egress.fetch(
        new Request(`http://files.morph.internal${path}`, {
          headers: { "x-morph-transfer": token },
        }),
      );
    return { read, asked };
  };

  it("are its own listed ones, and nothing else is answered", async () => {
    const { object } = setUp();
    const { read, asked } = reader(object);
    await object.exec("true");
    const token = (await object.openFileTransfer(files))!;
    expect(await (await read(token)).text()).toBe("abc");
    expect(asked).toEqual(["own-container"]);
    expect((await read(token, "/1")).status).toBe(403);
    expect((await read("a".repeat(64))).status).toBe(403);
  });

  it("are none before a start, after the seal, and after a stop", async () => {
    const { object } = setUp();
    const { read } = reader(object);
    expect(await object.openFileTransfer(files)).toBeNull();
    await object.exec("true");
    const token = (await object.openFileTransfer(files))!;
    await object.sealFileTransfers();
    expect((await read(token)).status).toBe(403);
    expect(await object.openFileTransfer(files)).toBeNull();
    await object.destroy();
    await object.exec("true");
    expect(await object.openFileTransfer(files)).not.toBeNull();
    await object.destroy();
    expect(await object.openFileTransfer(files)).toBeNull();
  });

  it("are none for a container found running: what ran in it is not known", async () => {
    const { object } = setUp({ running: true });
    expect(await object.openFileTransfer(files)).toBeNull();
  });
});
