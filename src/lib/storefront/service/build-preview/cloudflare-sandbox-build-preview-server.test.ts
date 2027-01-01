import { describe, expect, it, vi } from "vitest";
import {
  BuildPreviewArtifactReadError,
  type BuildPreviewArtifact,
} from "./build-preview-artifact";
import { fixturePreviewFile } from "./build-preview-artifact.fixture";
import {
  BUILD_PREVIEW_PULL_SCRIPT,
  type BuildPreviewPullList,
} from "./build-preview-pull";
import { BuildPreviewInstanceUnavailableError } from "./build-preview-server.types";
import {
  BUILD_PREVIEW_CONTAINER_COMMAND,
  buildPreviewD1MigrationsCommand,
  BUILD_PREVIEW_CONTAINER_PORT,
  BUILD_PREVIEW_READ_AHEAD_FILES,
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
  siteBindings: { bindings: [], secrets: [], ignoredRoutingKeys: [] },
  siteD1Migrations: null,
};

const ROOT = "/workspace/build-preview";
/** The container fetching its static files; group 1 is the list it is given. */
const PULL = /^node '[^']+\/pull\.mjs' '([^']+)'$/;
/** What a pull leaves in the container, for a list read back from there. */
function pulled(listed: string) {
  const list = JSON.parse(
    Buffer.from(listed, "base64").toString("utf8"),
  ) as BuildPreviewPullList;
  return list.files.map((file) => [`${list.root}${file.path}`, file] as const);
}
/** The one command that moves a staged tree to `ROOT`; its stage is group 1. */
const PROMOTION = /mv -T '([^']+)' '?\/workspace\/build-preview'?(?=[\s;]|$)/;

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
  const waitForPort = vi.fn(async () => undefined);
  const session = {
    exec: vi.fn(async (command: string) => {
      commands.push(command);
      const list = PULL.exec(command)?.[1];
      if (list) {
        for (const [path] of pulled(written.get(list)!.content)) {
          written.set(path, { content: "", encoding: "base64" });
        }
      }
      const removed = /^rm -rf '([^']+)'$/.exec(command)?.[1];
      if (removed) {
        for (const path of [...written.keys()]) {
          if (path.startsWith(`${removed}/`)) written.delete(path);
        }
      }
      // The promotion: what was staged becomes the tree that is served.
      const stage = PROMOTION.exec(command)?.[1];
      if (stage) {
        for (const [path, file] of [...written]) {
          if (!path.startsWith(`${stage}/`)) continue;
          written.delete(path);
          written.set(`${ROOT}${path.slice(stage.length)}`, file);
        }
      }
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
        _opts?: {
          env?: Record<string, string>;
        },
      ) => {
        commands.push(command);
        return {
          id: "p1",
          waitForPort: vi.fn(async () => {
            if (options.ready === false) {
              throw new Error(
                options.silent
                  ? "port never opened"
                  : "BUILD_PREVIEW_CONTAINER_EXITED: 1",
              );
            }
            running = true;
          }),
        };
      },
    ),
    listProcesses: vi.fn(async () =>
      running
        ? [
            {
              id: "p1",
              command: BUILD_PREVIEW_CONTAINER_COMMAND,
              status: "running",
              waitForPort,
            },
          ]
        : [],
    ),
    containerFetch: vi.fn(async () => new Response("from-container")),
    getProcessLogs: vi.fn(async () =>
      options.logs ??
      (!options.silent && options.ready === false
        ? { stderr: "✘ [ERROR] could not start" }
        : {}),
    ),
    killProcess: vi.fn(async () => undefined),
    setSleepAfter: vi.fn(async () => undefined),
    destroy: vi.fn(async () => undefined),
  };
  return { session, written, commands, waitForPort };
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
    expect(session.setSleepAfter).toHaveBeenCalledWith("3m");
  });

  it("gives the process nothing of Morph's environment", async () => {
    const { session } = fakeSession();
    const { server: target } = server(session as never);
    await start(target);
    const env = session.startProcess.mock.calls[0]?.[1]?.env;
    // Wrangler looks nothing up for itself: the admin would be asked to allow
    // its hosts as if the site had asked for them.
    expect(env).toEqual({
      CLOUDFLARE_CF_FETCH_ENABLED: "false",
      WRANGLER_HIDE_BANNER: "true",
      WRANGLER_SEND_METRICS: "false",
      NODE_ENV: "production",
    });
  });

  it("does not attach streaming callbacks to startProcess so sleepAfter can expire", async () => {
    const { session } = fakeSession({ silent: true });
    const { server: target } = server(session as never);
    await start(target);
    const options = session.startProcess.mock.calls[0]?.[1] as
      | Record<string, unknown>
      | undefined;
    expect(options?.onOutput).toBeUndefined();
    expect(options?.onExit).toBeUndefined();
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
    expect(session.setSleepAfter).toHaveBeenCalledWith("3m");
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

  it("lays out the names build tools and authors give files", async () => {
    const { session, written, commands } = fakeSession();
    const { server: target } = server(session as never);
    await target.start({
      instanceId: "cap-1",
      artifact: {
        ...artifact,
        modules: [
          ...artifact.modules,
          fixturePreviewFile("_libs/@base-ui/react+[...].mjs", "export {};"),
        ],
        assets: [fixturePreviewFile("/photos/photo (1).png", "png")],
      },
      contentOrigin: "https://bp-x.preview.example.test",
    });
    expect(
      [...written.keys(), ...commands].some((said) =>
        said.includes("/server/_libs/@base-ui/react+[...].mjs"),
      ),
    ).toBe(true);
    expect(commands.some((command) => command.includes("/client/photos'"))).toBe(true);
  });

  it("lays out a page whose path has letters of any script", async () => {
    const { session, written, commands } = fakeSession();
    const { server: target } = server(session as never);
    await target.start({
      instanceId: "cap-1",
      artifact: {
        ...artifact,
        assets: [fixturePreviewFile("/works/案例二/index.html", "<p>二</p>")],
      },
      contentOrigin: "https://bp-x.preview.example.test",
    });
    // Staged first and promoted (the layout test above); the page keeps
    // its own name through both.
    expect(
      [...written.keys()].filter((path) =>
        path.endsWith("/client/works/案例二/index.html"),
      ),
    ).toHaveLength(1);
    expect(
      commands.some(
        (command) =>
          command.startsWith("mkdir -p ") &&
          command.includes("/client/works/案例二'"),
      ),
    ).toBe(true);
  });

  it("refuses a file path with a character the shell or a path reads", async () => {
    for (const path of [
      "/a'b/x",
      "/$(x)/y",
      "/a;b",
      "/a\\b",
      "/a\nb",
      "/a\u200bb/x",
      "/a//b",
      "/works/../x",
    ]) {
      const { session } = fakeSession();
      const { server: target } = server(session as never);
      await expect(
        target.start({
          instanceId: "cap-1",
          artifact: { ...artifact, assets: [fixturePreviewFile(path, "")] },
          contentOrigin: "https://bp-x.preview.example.test",
        }),
        JSON.stringify(path),
      ).rejects.toThrow("BUILD_PREVIEW_PATH_UNSAFE");
      expect(session.exec).not.toHaveBeenCalled();
    }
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

  // Another request's start: the process is there before its port opens, and
  // the SDK answers a request sent then with its own 500.
  it("waits for the port of a process another request is starting", async () => {
    const { session, waitForPort } = fakeSession({ running: true });
    let open = false;
    waitForPort.mockImplementation(async () => {
      open = true;
      return undefined;
    });
    session.containerFetch.mockImplementation(async () =>
      open
        ? new Response("from-container")
        : new Response("The container is not listening", { status: 500 }),
    );
    const { server: target } = server(session as never);
    const response = await target.fetch(
      "cap-1",
      new Request("https://bp-x.preview.example.test/api"),
    );
    expect(await response?.text()).toBe("from-container");
    expect(waitForPort).toHaveBeenCalledWith(BUILD_PREVIEW_CONTAINER_PORT, {
      mode: "tcp",
      timeout: 1_000,
    });
  });

  it("starts again when the process it waited for is gone", async () => {
    const { session, waitForPort } = fakeSession({ running: true });
    waitForPort.mockImplementation(async () => {
      session.listProcesses.mockResolvedValue([]);
      throw new Error("process exited");
    });
    const { server: target } = server(session as never);
    expect(
      await target.fetch(
        "cap-1",
        new Request("https://bp-x.preview.example.test/api"),
      ),
    ).toBeNull();
    expect(session.containerFetch).not.toHaveBeenCalled();
  });

  it("has the container fetch its static files itself", async () => {
    const { session, commands } = fakeSession();
    const { server: target } = server(session as never);
    const opened = vi.fn();
    const asset = {
      ...fixturePreviewFile("/img/\u6848\u4f8b.webp", "picture"),
      open: async () => (opened(), new Uint8Array()),
    };
    await target.start({
      instanceId: "Cap-1",
      artifact: { ...artifact, assets: [asset] },
      contentOrigin: "https://bp-x.preview.example.test",
    });
    // Not one of their bytes passes through Core's isolate.
    expect(opened).not.toHaveBeenCalled();
    const writes = session.writeFile.mock.calls;
    const listed = writes.find(([path]) => path.endsWith("/files.json"))!;
    const list = JSON.parse(
      Buffer.from(listed[1], "base64").toString("utf8"),
    ) as BuildPreviewPullList;
    // Plain HTTP: the request is answered beside the container and touches no
    // network, and only the policy ever sees it.
    expect(list.origin).toBe("http://bp-x.preview.example.test");
    expect(list.root).toMatch(/^\/workspace\/build-preview\.[0-9a-f-]+\/client$/);
    expect(list.files).toEqual([
      { path: asset.path, sizeBytes: asset.sizeBytes, sha256: asset.sha256 },
    ]);
    const script = writes.find(([path]) => path.endsWith("/pull.mjs"))!;
    expect(Buffer.from(script[1], "base64").toString("utf8")).toBe(
      BUILD_PREVIEW_PULL_SCRIPT,
    );
    // Before the tree is promoted, so what is served is whole.
    const at = commands.findIndex((command) => PULL.test(command));
    expect(at).toBeGreaterThan(-1);
    expect(at).toBeLessThan(
      commands.findIndex((command) => PROMOTION.test(command)),
    );
  });

  it("records how long each step of a start took, and names no file", async () => {
    const { session } = fakeSession();
    const lines: string[] = [];
    const target = new CloudflareSandboxBuildPreviewServer({
      provider: { getSandbox: async () => session as never },
      readyTimeoutMs: 1_000,
      log: (line) => lines.push(line),
    });
    await start(target);
    expect(lines).toHaveLength(1);
    const recorded = JSON.parse(lines[0]!.replace("[build-preview-start] ", ""));
    expect(recorded).toMatchObject({ buildId: "build-1", files: 1, bytes: 6 });
    expect(Object.keys(recorded.ms)).toEqual(
      expect.arrayContaining([
        "container",
        "modules",
        "assets",
        "worker",
        "total",
      ]),
    );
    // Already serving: nothing was started, so nothing is recorded.
    await start(target);
    expect(lines).toHaveLength(1);
  });

  it("serves nothing when the container could not fetch its files", async () => {
    for (const [stderr, reason] of [
      ["ARTIFACT_UNREADABLE: /assets/app.css", "ARTIFACT_UNREADABLE"],
      ["ARTIFACT_INTEGRITY: /assets/app.css", "ARTIFACT_INTEGRITY"],
      ["connect ECONNREFUSED", null],
    ] as const) {
      const { session, commands } = fakeSession();
      const exec = session.exec.getMockImplementation()!;
      session.exec.mockImplementation(async (command: string) =>
        PULL.test(command)
          ? ({ success: false, stderr } as never)
          : exec(command),
      );
      const { server: target } = server(session as never);
      const failure = await start(target).then(
        () => null,
        (error: unknown) => error as Error,
      );
      expect(failure?.message).toContain(stderr);
      expect(failure instanceof BuildPreviewArtifactReadError).toBe(
        reason !== null,
      );
      if (reason) {
        expect((failure as BuildPreviewArtifactReadError).reason).toBe(reason);
      }
      expect(commands.some((command) => PROMOTION.test(command))).toBe(false);
      expect(session.startProcess).not.toHaveBeenCalled();
      expect(commands.at(-1)).toMatch(/^rm -rf /);
    }
  });

  it("reads several stored modules at once", async () => {
    const { session } = fakeSession();
    let reading = 0;
    let most = 0;
    const slow = (index: number) => {
      const file = fixturePreviewFile(`chunks/${index}.js`, `let a = ${index};`);
      return {
        ...file,
        open: async () => {
          reading += 1;
          most = Math.max(most, reading);
          await new Promise((resolve) => setTimeout(resolve, 2));
          reading -= 1;
          return file.open();
        },
      };
    };
    const { server: target } = server(session as never);
    await target.start({
      instanceId: "Cap-1",
      artifact: {
        ...artifact,
        modules: Array.from({ length: 40 }, (_, index) => slow(index)),
      },
      contentOrigin: "https://bp-x.preview.example.test",
    });
    expect(most).toBeGreaterThan(4);
    expect(most).toBeLessThanOrEqual(BUILD_PREVIEW_READ_AHEAD_FILES);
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
});

/**
 * Two requests for one Build Preview, each with a server of its own (the
 * factory makes one per request) and nothing shared between them but the
 * container. The stand-in is that container: one set of files, one process
 * table and one port, whichever request asks. Its `wrangler` exits when the
 * tree it is started on is not the whole build, or when the port is taken.
 */
function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

type Requester = "A" | "B";
type PauseAt = "pack" | "headers" | "start";

function sharedContainer() {
  const files = new Map<string, string>();
  const processes: Array<{
    id: string;
    command: string;
    status: "running" | "failed" | "killed";
    /** The files under `ROOT` when this process read them. */
    tree: string[];
  }> = [];
  /** The directories under `/workspace` each request wrote into. */
  const wrote: Record<Requester, Set<string>> = { A: new Set(), B: new Set() };
  const removed: Array<{ by: Requester; path: string }> = [];
  const pauses = new Map<
    string,
    {
      reached: ReturnType<typeof deferred>;
      release: ReturnType<typeof deferred>;
    }
  >();
  const startProcess = vi.fn();

  const top = (path: string) => path.split("/").slice(0, 3).join("/");
  const unquote = (word: string) => word.replace(/^'|'$/g, "");
  const under = (prefix: string) =>
    [...files.keys()].filter(
      (path) => path === prefix || path.startsWith(`${prefix}/`),
    );
  const remove = (by: Requester, prefix: string) => {
    removed.push({ by, path: prefix });
    for (const path of under(prefix)) files.delete(path);
  };
  const pause = (by: Requester, at: PauseAt) => {
    const entry = { reached: deferred(), release: deferred() };
    pauses.set(`${by}:${at}`, entry);
    return {
      reached: entry.reached.promise,
      release: () => entry.release.resolve(),
    };
  };
  const arrive = async (by: Requester, at: PauseAt) => {
    const entry = pauses.get(`${by}:${at}`);
    if (!entry) return;
    pauses.delete(`${by}:${at}`);
    entry.reached.resolve();
    await entry.release.promise;
  };
  const serving = () =>
    processes.filter((process) => process.status === "running");

  const session = (by: Requester): BuildPreviewSandboxSession => ({
    exec: async (command) => {
      const list = PULL.exec(command)?.[1];
      if (list) {
        const listed = files.get(list);
        if (listed === undefined || !files.has(list.replace(/[^/]+$/, "pull.mjs"))) {
          return { success: false, stderr: `Cannot find module '${list}'` };
        }
        for (const [path] of pulled(listed)) {
          files.set(path, "");
          wrote[by].add(top(path));
        }
        return { success: true };
      }
      const stage = PROMOTION.exec(command)?.[1];
      if (stage) {
        // One command in the container: nothing comes between its check
        // and its move. The first whole stage becomes `ROOT`; a later one
        // is dropped.
        if (under(ROOT).length > 0) {
          remove(by, stage);
          return { success: true };
        }
        const staged = under(stage).map(
          (path) => [path.slice(stage.length), files.get(path)!] as const,
        );
        for (const path of under(stage)) files.delete(path);
        for (const [rest, content] of staged)
          files.set(`${ROOT}${rest}`, content);
        return { success: true };
      }
      const cuts = [
        ...command.matchAll(
          /tail -c \+(\d+) '([^']+)' \| head -c (\d+) > '([^']+)'/g,
        ),
      ];
      if (cuts.length > 0) {
        const pack = cuts[0]![2]!;
        const packed = files.get(pack);
        if (packed === undefined) {
          return {
            success: false,
            stderr: `tail: cannot open '${pack}' for reading: No such file or directory`,
          };
        }
        const bytes = Buffer.from(packed, "base64");
        for (const [, offset, , size, target] of cuts) {
          const from = Number(offset) - 1;
          files.set(
            target!,
            bytes.subarray(from, from + Number(size)).toString("base64"),
          );
          wrote[by].add(top(target!));
        }
        files.delete(pack);
        return { success: true };
      }
      for (const step of command.split(/&&|;/)) {
        const targets = /^\s*rm -r?f (.+)$/.exec(step)?.[1];
        if (!targets) continue;
        for (const word of targets.trim().split(/\s+/))
          remove(by, unquote(word));
      }
      return { success: true };
    },
    writeFile: async (path, content) => {
      files.set(path, content);
      wrote[by].add(top(path));
      if (/\/pack-\d+$/.test(path)) await arrive(by, "pack");
      if (path.endsWith("/client/_headers")) await arrive(by, "headers");
    },
    startProcess: async (command) => {
      startProcess(by, command);
      await arrive(by, "start");
      const tree = under(ROOT).sort();
      const taken = serving().length > 0;
      const whole = EXPECTED_TREE.every((path) => files.has(path));
      const process = {
        id: `p${processes.length + 1}`,
        command,
        status: taken || !whole ? ("failed" as const) : ("running" as const),
        tree,
      };
      processes.push(process);
      return {
        id: process.id,
        waitForPort: async () => {
          if (process.status !== "running") {
            throw new Error("BUILD_PREVIEW_CONTAINER_EXITED: 1");
          }
        },
      };
    },
    listProcesses: async () =>
      processes.map(({ id, command, status }) => ({ id, command, status })),
    killProcess: async (id) => {
      const process = processes.find((candidate) => candidate.id === id);
      if (process) process.status = "killed";
    },
    getProcessLogs: async () => ({}),
    containerFetch: async () => new Response("ok"),
    setSleepAfter: async () => undefined,
    destroy: async () => undefined,
  });

  return {
    files,
    processes,
    wrote,
    removed,
    pause,
    serving,
    session,
    startProcess,
    under,
  };
}

const racedArtifact: BuildPreviewArtifact = {
  ...artifact,
  // Two small modules travel in one pack, under the parts directory.
  modules: [
    fixturePreviewFile("index.js", "export default {}"),
    fixturePreviewFile("assets/chunk.js", "export const x = 1;"),
  ],
};

const EXPECTED_TREE = [
  `${ROOT}/client/_headers`,
  `${ROOT}/client/assets/app.css`,
  `${ROOT}/server/assets/chunk.js`,
  `${ROOT}/server/index.js`,
  `${ROOT}/server/wrangler.json`,
];

function restore(container: ReturnType<typeof sharedContainer>, by: Requester) {
  return server(container.session(by)).server.start({
    instanceId: "Cap-race",
    artifact: racedArtifact,
    contentOrigin: "https://bp-race.preview.example.test",
  });
}

/** What holds of two restores of one build, however they interleave. */
function expectOneWholePreview(container: ReturnType<typeof sharedContainer>) {
  const { files, wrote, removed, serving, under } = container;
  // Each restore wrote only into directories of its own, never the served
  // tree and never the other's.
  expect(wrote.A.size).toBeGreaterThan(0);
  expect(wrote.B.size).toBeGreaterThan(0);
  expect([...wrote.A].filter((directory) => wrote.B.has(directory))).toEqual(
    [],
  );
  expect(wrote.A.has(ROOT) || wrote.B.has(ROOT)).toBe(false);
  // Neither removed anything of the other's.
  const other = { A: "B", B: "A" } as const;
  expect(
    removed.filter(({ by, path }) =>
      [...wrote[other[by]]].some(
        (directory) =>
          path === directory ||
          path.startsWith(`${directory}/`) ||
          directory.startsWith(`${path}/`),
      ),
    ),
  ).toEqual([]);
  // The served tree, once laid out, was never removed.
  expect(removed.filter(({ path }) => path === ROOT)).toEqual([]);
  // One process serves, and the tree it read was the whole build.
  expect(serving()).toHaveLength(1);
  expect(serving()[0]!.tree).toEqual(EXPECTED_TREE);
  expect(under(ROOT).sort()).toEqual(EXPECTED_TREE);
  expect(atob(files.get(`${ROOT}/server/index.js`)!)).toBe("export default {}");
  expect(atob(files.get(`${ROOT}/server/assets/chunk.js`)!)).toBe(
    "export const x = 1;",
  );
  // Nothing of either restore is left beside the served tree.
  expect(
    [...files.keys()].filter((path) => !path.startsWith(`${ROOT}/`)),
  ).toEqual([]);
}

describe("two requests restoring one Build Preview at once", () => {
  it("keeps one restore's parts while another restores the whole build", async () => {
    const container = sharedContainer();
    const packed = container.pause("A", "pack");
    const first = restore(container, "A");
    await packed.reached;
    // A's pack waits in the container while B restores from start to end.
    await expect(restore(container, "B")).resolves.toBeUndefined();
    packed.release();
    await expect(first).resolves.toBeUndefined();

    expectOneWholePreview(container);
    expect(container.startProcess).toHaveBeenCalledTimes(1);
  });

  it("serves a whole tree when a second restore begins after the first has written its files", async () => {
    const container = sharedContainer();
    const written = container.pause("A", "headers");
    const packed = container.pause("B", "pack");
    const first = restore(container, "A");
    await written.reached;
    // A has written and verified every file; B begins and is mid-restore
    // when A goes on to start the process.
    const second = restore(container, "B");
    await packed.reached;
    written.release();
    await expect(first).resolves.toBeUndefined();
    packed.release();
    await expect(second).resolves.toBeUndefined();

    expectOneWholePreview(container);
    expect(container.startProcess).toHaveBeenCalledTimes(1);
  });

  it("answers the request whose process lost the port from the one that is serving", async () => {
    const container = sharedContainer();
    const startA = container.pause("A", "start");
    const startB = container.pause("B", "start");
    const first = restore(container, "A");
    const second = restore(container, "B");
    // Both found nothing running and both ask for a process.
    await Promise.all([startA.reached, startB.reached]);
    startA.release();
    await expect(first).resolves.toBeUndefined();
    startB.release();
    await expect(second).resolves.toBeUndefined();

    expectOneWholePreview(container);
    expect(container.startProcess).toHaveBeenCalledTimes(2);
    expect(container.processes.map((process) => process.status)).toEqual([
      "running",
      "killed",
    ]);
  });

  it("still reports a failed start when no other process is serving", async () => {
    const { session } = fakeSession({ ready: false });
    const { server: target } = server(session as never);
    await expect(start(target)).rejects.toThrow(
      "BUILD_PREVIEW_CONTAINER_EXITED",
    );
    expect(session.killProcess).toHaveBeenCalledWith("p1");
  });
});

describe("the container Build Preview of a site with a D1 database", () => {
  const withD1: BuildPreviewArtifact = {
    ...artifact,
    siteBindings: {
      bindings: [{ name: "AUTH_DB", type: "d1", migrationsDir: null }],
      secrets: [{ name: "BETTER_AUTH_SECRET" }],
      ignoredRoutingKeys: [],
    },
    siteD1Migrations: {
      binding: "AUTH_DB",
      files: [fixturePreviewFile("site-migrations/0001_auth.sql", "CREATE TABLE a (id INTEGER);")],
    },
  };
  const startWithD1 = (target: CloudflareSandboxBuildPreviewServer) =>
    target.start({
      instanceId: "Cap-1",
      artifact: withD1,
      contentOrigin: "https://bp-x.preview.example.test",
    });

  it("lays the migrations out beside the Worker config and applies them locally before wrangler dev", async () => {
    const { session, commands } = fakeSession();
    const { server: target } = server(session as never);
    await startWithD1(target);
    // Packed with the Worker's modules and checked by its digest on unpack.
    const unpack = commands.find((command) => command.includes("/server/site-migrations/0001_auth.sql'"));
    expect(unpack).toMatch(/> '\/workspace\/build-preview\.[0-9a-f-]+\/server\/site-migrations\/0001_auth\.sql' && \[ "\$\(sha256sum/);
    const migrate = commands.findIndex((command) => command.includes("'d1' 'migrations' 'apply'"));
    expect(migrate).toBeGreaterThan(-1);
    // In the restore's own stage, before it becomes the tree that is served.
    const promote = commands.findIndex((command) => PROMOTION.test(command));
    const stage = PROMOTION.exec(commands[promote]!)![1]!;
    expect(migrate).toBeLessThan(promote);
    expect(commands[migrate]).toBe(
      buildPreviewD1MigrationsCommand("AUTH_DB", stage),
    );
    expect(commands[migrate]).toContain("env -i ");
    expect(commands[migrate]).toContain("'--local'");
    expect(commands[migrate]).not.toContain("--remote");
    expect(commands.findIndex((command) => command.includes(" dev --config "))).toBe(commands.length - 1);
    expect(commands.length - 1).toBeGreaterThan(migrate);
  });

  it("fails the start, naming the binding, when a migration fails", async () => {
    const { session } = fakeSession();
    session.exec.mockImplementation(async (command: string) =>
      command.includes("'d1' 'migrations' 'apply'")
        ? { success: false, stderr: "0001_auth.sql: near \"TABL\": syntax error" }
        : { success: true },
    );
    const { server: target } = server(session as never);
    await expect(startWithD1(target)).rejects.toThrow(/SITE_D1_MIGRATION_FAILED: AUTH_DB: 0001_auth\.sql/);
    expect(session.startProcess).not.toHaveBeenCalled();
  });

  it("migrates while the static files are still arriving", async () => {
    const { session } = fakeSession();
    const exec = session.exec.getMockImplementation()!;
    const files = deferred();
    const migrated = deferred();
    session.exec.mockImplementation(async (command: string) => {
      if (PULL.test(command)) await files.promise;
      if (command.includes("'d1' 'migrations' 'apply'")) migrated.resolve();
      return exec(command);
    });
    const { server: target } = server(session as never);
    const started = startWithD1(target);
    // Would never come if the migrations waited for the files.
    await migrated.promise;
    expect(session.startProcess).not.toHaveBeenCalled();
    files.resolve();
    await started;
    expect(session.startProcess).toHaveBeenCalledTimes(1);
  });

  it("runs no migration command for a site without D1", async () => {
    const { session, commands } = fakeSession();
    const { server: target } = server(session as never);
    await start(target);
    expect(commands.some((command) => command.includes("migrations"))).toBe(false);
  });
});
