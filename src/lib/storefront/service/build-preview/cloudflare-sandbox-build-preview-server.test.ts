import { describe, expect, it, vi } from "vitest";
import type { BuildPreviewArtifact } from "./build-preview-artifact";
import { fixturePreviewFile } from "./build-preview-artifact.fixture";
import { BuildPreviewInstanceUnavailableError } from "./build-preview-server.types";
import {
  BUILD_PREVIEW_CONTAINER_COMMAND,
  BUILD_PREVIEW_CONTAINER_PORT,
  CloudflareSandboxBuildPreviewServer,
  buildPreviewSandboxName,
  type BuildPreviewSandboxSession,
} from "./cloudflare-sandbox-build-preview-server";

/**
 * The container transport against a stand-in sandbox. What it proves is the
 * transport's side of the contract: the layout, the command, the environment
 * it gives the process, readiness, idempotence and what a request becomes.
 * Whether a real container then runs it is not provable here; that needs a
 * real container run, as the Live Preview's sandbox transport does.
 */

const artifact: BuildPreviewArtifact = {
  buildId: "build-1",
  storefrontId: "sf-1",
  themeId: "th-1",
  artifactPrefix: "builds/1/",
  plan: {} as never,
  workerConfig: { main: "index.js", assets: { directory: "../client" } },
  modules: [fixturePreviewFile("index.js", "export default {}")],
  assets: [fixturePreviewFile("/assets/app.css", "body{}")],
  headersFile: "/*\n  X-Test: 1\n",
};

function fakeSession(
  options: {
    ready?: boolean;
    running?: boolean;
    /** A real container: output not delivered, the port check answers. */
    silent?: boolean;
    logs?: { stdout?: string; stderr?: string };
  } = {},
) {
  let running = options.running ?? false;
  const written = new Map<string, { content: string; encoding?: string }>();
  const commands: string[] = [];
  const session = {
    exec: vi.fn(async (command: string) => {
      commands.push(command);
      return { success: true };
    }),
    writeFile: vi.fn(
      async (path: string, content: string, opts?: { encoding?: string }) => {
        written.set(path, { content, encoding: opts?.encoding });
      },
    ),
    startProcess: vi.fn(
      async (
        command: string,
        opts?: {
          env?: Record<string, string>;
          onOutput?: (stream: "stdout" | "stderr", data: string) => void;
          onExit?: (code: number | null) => void;
        },
      ) => {
        commands.push(command);
        if (options.silent) {
          return {
            id: "p1",
            waitForPort: vi.fn(async () => {
              if (options.ready === false) throw new Error("port never opened");
              running = true;
            }),
          };
        }
        queueMicrotask(() => {
          if (options.ready === false) {
            opts?.onOutput?.("stderr", "✘ [ERROR] could not start");
            opts?.onExit?.(1);
            return;
          }
          running = true;
          opts?.onOutput?.(
            "stdout",
            "[wrangler:info] Ready on http://0.0.0.0:8788",
          );
        });
        return { id: "p1" };
      },
    ),
    listProcesses: vi.fn(async () =>
      running
        ? [
            {
              id: "p1",
              command: BUILD_PREVIEW_CONTAINER_COMMAND,
              status: "running",
            },
          ]
        : [],
    ),
    containerFetch: vi.fn(async () => new Response("from-container")),
    getProcessLogs: vi.fn(async () => options.logs ?? {}),
    killProcess: vi.fn(async () => undefined),
    setSleepAfter: vi.fn(async () => undefined),
    destroy: vi.fn(async () => undefined),
  };
  return { session, written, commands };
}

function server(session: BuildPreviewSandboxSession) {
  const getSandbox = vi.fn(async () => session);
  return {
    getSandbox,
    server: new CloudflareSandboxBuildPreviewServer({
      provider: { getSandbox },
      readyTimeoutMs: 1_000,
      startRetryDelayMs: 0,
    }),
  };
}

const start = (target: CloudflareSandboxBuildPreviewServer) =>
  target.start({
    instanceId: "Cap-1",
    artifact,
    contentOrigin: "https://bp-x.preview.example.test",
  });

describe("the container Build Preview transport", () => {
  it("runs each capability in a container of its own", async () => {
    const { session } = fakeSession();
    const { server: target, getSandbox } = server(session as never);
    await start(target);
    expect(getSandbox).toHaveBeenCalledWith("bp-cap-1");
    expect(buildPreviewSandboxName("Cap-1")).toBe("bp-cap-1");
  });

  it("lays the build out as a deployment does and runs it with wrangler", async () => {
    const { session, written, commands } = fakeSession();
    const { server: target } = server(session as never);
    await start(target);
    expect([...written.keys()].sort()).toEqual([
      "/workspace/build-preview/client/_headers",
      "/workspace/build-preview/client/assets/app.css",
      "/workspace/build-preview/server/index.js",
      "/workspace/build-preview/server/wrangler.json",
    ]);
    expect(
      [...written.values()].every((file) => file.encoding === "base64"),
    ).toBe(true);
    expect(
      atob(written.get("/workspace/build-preview/server/index.js")!.content),
    ).toBe("export default {}");
    expect(commands.at(-1)).toBe(
      `/opt/morph-platform/node_modules/.bin/wrangler dev --config /workspace/build-preview/server/wrangler.json --ip 0.0.0.0 --port ${BUILD_PREVIEW_CONTAINER_PORT} --show-interactive-dev-session=false`,
    );
    expect(session.setSleepAfter).toHaveBeenCalledWith("10m");
  });

  it("gives the process nothing of Morph's environment", async () => {
    const { session } = fakeSession();
    const { server: target } = server(session as never);
    await start(target);
    const env = session.startProcess.mock.calls[0]?.[1]?.env;
    expect(env).toEqual({
      WRANGLER_SEND_METRICS: "false",
      NODE_ENV: "production",
    });
  });

  it("is ready by its port when no output arrives, as in a real container", async () => {
    const { session } = fakeSession({ silent: true });
    const { server: target } = server(session as never);
    await start(target);
    const started = await session.startProcess.mock.results[0]!.value;
    expect(started.waitForPort).toHaveBeenCalledWith(
      BUILD_PREVIEW_CONTAINER_PORT,
      { mode: "tcp", timeout: 1_000 },
    );
    expect(session.setSleepAfter).toHaveBeenCalledWith("10m");
  });

  it("names the cause from the process's own logs when it fails", async () => {
    const { session } = fakeSession({
      silent: true,
      ready: false,
      logs: { stderr: "✘ [ERROR] no such file: index.js" },
    });
    const { server: target } = server(session as never);
    await expect(start(target)).rejects.toThrow(
      "port never opened: ✘ [ERROR] no such file: index.js",
    );
    expect(session.killProcess).toHaveBeenCalledWith("p1");
  });

  it("does not start twice", async () => {
    const { session } = fakeSession({ running: true });
    const { server: target } = server(session as never);
    await start(target);
    expect(session.startProcess).not.toHaveBeenCalled();
  });

  it("reports a process that exits before it is ready", async () => {
    const { session } = fakeSession({ ready: false });
    const { server: target } = server(session as never);
    await expect(start(target)).rejects.toThrow(
      /BUILD_PREVIEW_CONTAINER_EXITED: 1: .*could not start/,
    );
  });

  it("refuses a file path that could leave its directory", async () => {
    const { session } = fakeSession();
    const { server: target } = server(session as never);
    await expect(
      target.start({
        instanceId: "cap-1",
        artifact: {
          ...artifact,
          assets: [fixturePreviewFile("/../../etc/x", "")],
        },
        contentOrigin: "https://bp-x.preview.example.test",
      }),
    ).rejects.toThrow("BUILD_PREVIEW_PATH_UNSAFE");
    expect(session.writeFile).not.toHaveBeenCalled();
  });

  it("answers a request from the container only while it runs", async () => {
    const { session } = fakeSession();
    const { server: target } = server(session as never);
    const request = new Request("https://bp-x.preview.example.test/");
    expect(await target.fetch("cap-1", request)).toBeNull();
    await start(target);
    const response = await target.fetch("cap-1", request);
    expect(await response?.text()).toBe("from-container");
    expect(session.containerFetch).toHaveBeenCalledWith(
      request,
      BUILD_PREVIEW_CONTAINER_PORT,
    );
  });

  it("asks a container that failed to start once more", async () => {
    const { session } = fakeSession({ running: true });
    session.listProcesses.mockRejectedValueOnce(
      new Error("Container failed to start"),
    );
    const { server: target } = server(session as never);
    const response = await target.fetch(
      "cap-1",
      new Request("https://bp-x.preview.example.test/"),
    );
    expect(await response?.text()).toBe("from-container");
    expect(session.listProcesses).toHaveBeenCalledTimes(2);
  });

  it("calls a container that fails to start twice unavailable, not broken", async () => {
    const { session } = fakeSession();
    session.listProcesses.mockRejectedValue(
      new Error("Container failed to start"),
    );
    const { server: target } = server(session as never);
    const failure = target.fetch(
      "cap-1",
      new Request("https://bp-x.preview.example.test/"),
    );
    await expect(failure).rejects.toBeInstanceOf(
      BuildPreviewInstanceUnavailableError,
    );
    await expect(failure).rejects.toThrow(
      "BUILD_PREVIEW_CONTAINER_UNAVAILABLE: Container failed to start",
    );
    await expect(start(target)).rejects.toBeInstanceOf(
      BuildPreviewInstanceUnavailableError,
    );
    expect(session.containerFetch).not.toHaveBeenCalled();
    expect(session.startProcess).not.toHaveBeenCalled();
  });

  it("does not call a build whose own process fails unavailable", async () => {
    const { session } = fakeSession({ ready: false });
    const { server: target } = server(session as never);
    await expect(start(target)).rejects.not.toBeInstanceOf(
      BuildPreviewInstanceUnavailableError,
    );
  });

  it("stops by destroying the container", async () => {
    const { session } = fakeSession();
    const { server: target } = server(session as never);
    await target.stop("cap-1");
    expect(session.destroy).toHaveBeenCalled();
  });

  it("serializes concurrent restores for the same container so one never wipes another's pack-0", async () => {
    const twoFileArtifact: BuildPreviewArtifact = {
      ...artifact,
      modules: [
        fixturePreviewFile("index.js", "export default {}"),
        fixturePreviewFile("assets/chunk.js", "export const x = 1;"),
      ],
    };
    const openSpy = vi.spyOn(twoFileArtifact.modules[0]!, "open");

    let running = false;
    const files = new Map<string, string>();
    let releaseFirstPack!: () => void;
    let firstPackWritten!: () => void;
    const firstPackReady = new Promise<void>((resolve) => {
      firstPackWritten = resolve;
    });
    const firstPackGate = new Promise<void>((resolve) => {
      releaseFirstPack = resolve;
    });
    let packWrites = 0;

    const session: BuildPreviewSandboxSession = {
      exec: vi.fn(async (command: string) => {
        // Simulate real `rm -rf <paths>`: remove any staged files under those prefixes.
        const rmMatch = /^rm -rf ([^&]+)/.exec(command);
        if (rmMatch) {
          for (const prefix of rmMatch[1]!.trim().split(/\s+/)) {
            const clean = prefix.replace(/^'+|'+$/g, "");
            for (const key of [...files.keys()]) {
              if (key === clean || key.startsWith(`${clean}/`)) files.delete(key);
            }
          }
          return { success: true };
        }
        // Simulate real `sandboxUnpackCommand`: fail with ENOENT if pack-0 was deleted,
        // and remove the pack after unpacking (as `rm -f '<pack>'` does).
        const packMatch = /'([^']*\/pack-\d+)'/.exec(command);
        if (packMatch) {
          if (!files.has(packMatch[1]!)) {
            return {
              success: false,
              stderr: `tail: cannot open '${packMatch[1]!}' for reading: No such file or directory`,
            };
          }
          files.delete(packMatch[1]!);
        }
        return { success: true };
      }),
      writeFile: vi.fn(async (path: string, content: string) => {
        files.set(path, content);
        if (/\/pack-0$/.test(path) && packWrites === 0) {
          packWrites += 1;
          firstPackWritten();
          await firstPackGate;
        }
      }),
      startProcess: vi.fn(async (_command, opts) => {
        queueMicrotask(() => {
          running = true;
          opts?.onOutput?.("stdout", "[wrangler:info] Ready on http://0.0.0.0:8788");
        });
        return { id: "p1" };
      }),
      listProcesses: vi.fn(async () =>
        running
          ? [{ id: "p1", command: BUILD_PREVIEW_CONTAINER_COMMAND, status: "running" }]
          : [],
      ),
      containerFetch: vi.fn(async () => new Response("ok")),
      getProcessLogs: vi.fn(async () => ({})),
      killProcess: vi.fn(async () => undefined),
      setSleepAfter: vi.fn(async () => undefined),
      destroy: vi.fn(async () => undefined),
    };

    // Two separate server instances (as `createBuildPreviewServer` creates per request)
    // targeting the same Build Preview container concurrently.
    const first = server(session).server.start({
      instanceId: "Cap-race",
      artifact: twoFileArtifact,
      contentOrigin: "https://bp-race.preview.example.test",
    });
    await firstPackReady;
    const second = server(session).server.start({
      instanceId: "Cap-race",
      artifact: twoFileArtifact,
      contentOrigin: "https://bp-race.preview.example.test",
    });
    // Let the second call enter `start()` while the first is still mid-restore.
    await new Promise((resolve) => setTimeout(resolve, 20));
    releaseFirstPack();

    await expect(Promise.all([first, second])).resolves.toEqual([
      undefined,
      undefined,
    ]);
    expect(session.startProcess).toHaveBeenCalledTimes(1);
    expect(openSpy).toHaveBeenCalledTimes(1);
  });

  it("clears the in-flight restore lock after a timeout so a later retry starts cleanly", async () => {
    let attempt = 0;
    let running = false;
    const session: BuildPreviewSandboxSession = {
      exec: vi.fn(async () => ({ success: true })),
      writeFile: vi.fn(async () => undefined),
      startProcess: vi.fn(async (_command, opts) => {
        attempt += 1;
        if (attempt === 1) {
          // Never emits READY_MARKER -> triggers BUILD_PREVIEW_CONTAINER_TIMEOUT.
          return { id: "p1" };
        }
        queueMicrotask(() => {
          running = true;
          opts?.onOutput?.("stdout", "[wrangler:info] Ready on http://0.0.0.0:8788");
        });
        return { id: "p2" };
      }),
      listProcesses: vi.fn(async () =>
        running
          ? [{ id: "p2", command: BUILD_PREVIEW_CONTAINER_COMMAND, status: "running" }]
          : [],
      ),
      containerFetch: vi.fn(async () => new Response("ok")),
      getProcessLogs: vi.fn(async () => ({})),
      killProcess: vi.fn(async () => undefined),
      setSleepAfter: vi.fn(async () => undefined),
      destroy: vi.fn(async () => undefined),
    };

    const timedOut = new CloudflareSandboxBuildPreviewServer({
      provider: { getSandbox: async () => session },
      readyTimeoutMs: 50,
      startRetryDelayMs: 0,
    });
    await expect(
      timedOut.start({
        instanceId: "Cap-retry",
        artifact,
        contentOrigin: "https://bp-retry.preview.example.test",
      }),
    ).rejects.toThrow("BUILD_PREVIEW_CONTAINER_TIMEOUT");

    // Next request must start a fresh restore and succeed.
    const retried = new CloudflareSandboxBuildPreviewServer({
      provider: { getSandbox: async () => session },
      readyTimeoutMs: 1_000,
      startRetryDelayMs: 0,
    });
    await expect(
      retried.start({
        instanceId: "Cap-retry",
        artifact,
        contentOrigin: "https://bp-retry.preview.example.test",
      }),
    ).resolves.toBeUndefined();
    expect(session.startProcess).toHaveBeenCalledTimes(2);
  });
});
