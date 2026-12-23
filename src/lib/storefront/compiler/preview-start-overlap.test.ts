// @vitest-environment node
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { themeToolchainForFramework } from "../theme-framework/theme-toolchains";
import {
  CloudflareSandboxVitePreviewServer,
  type PreviewServerSession,
} from "./cloudflare-sandbox-vite-preview-server";
import {
  checkPreviewStartAttempt,
  claimPreviewStartAttempt,
  endPreviewStartAttempts,
} from "./preview-start-attempt-guard";
import { planFencedStart, planFencedWrite } from "./preview-write-fence";
import {
  applyPreviewFenceRequest,
  extractInlineFenceRequest,
  PREVIEW_FENCE_LEDGER_PATH,
  type FencedWriteRequest,
  type FenceIo,
  type PreviewContentRequest,
} from "./preview-write-fence-sandbox";
import { ContainerFileTransfers } from "@/lib/storefront/service/container-file-transfer";
import { sandboxPackAware } from "./sandbox-file-sink.test-support";
import {
  installThemeDependencies,
  type SandboxDependencySession,
} from "./sandbox-toolchain";
import { answerToolchainCommand } from "./sandbox-toolchain.test-support";
import { planThemeDependencyInstall } from "./theme-dependency-install";
import {
  editedLockfile,
  memoryDependencyArchiveStore,
  themeDependencyFixtureFiles,
} from "./theme-dependency-install.test-support";

/**
 * Two Live Preview starts of one preview that overlap (review of 2026-12-22,
 * points 6 and 7).
 *
 * Both starts run the product's own start against one stand-in container.
 * The current-start record, the write fence and the dependency commands are
 * the product's own code; the dependency commands run in a real shell over
 * real files. A test holds one named container call of one start, and so
 * decides the order; none is decided by a wait.
 */

type StartInput = Parameters<CloudflareSandboxVitePreviewServer["start"]>[0];
type StartResult = Awaited<
  ReturnType<CloudflareSandboxVitePreviewServer["start"]>
>;
type Call = { who: string; name: string; detail: string };
type Hold = { reached: Promise<void>; release(): void };

const deferred = () => {
  let resolve!: () => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<void>((settle, fail) => {
    resolve = settle;
    reject = fail;
  });
  return { promise, resolve, reject };
};

const temporary: string[] = [];
const temporaryDirectory = () => {
  const directory = mkdtempSync(path.join(tmpdir(), "morph-overlap-"));
  temporary.push(directory);
  return directory;
};
afterEach(() => {
  vi.restoreAllMocks();
  for (const directory of temporary.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

const DEPS = "/opt/morph-deps";

/** One container and its Durable Object, shared by every start of a test. */
class Container {
  readonly files = new Map<string, string>();
  readonly processes: Array<{
    id: string;
    command: string;
    running: boolean;
    /** Settles when the dev server serves, or its shell has exited. */
    settled: Promise<void>;
  }> = [];
  destroyed = 0;
  /** `/opt/morph-deps`, on a real disk. */
  readonly depsRoot = temporaryDirectory();
  /** A Theme's root install script, run in the workspace. */
  rootScript: ((who: string) => Promise<void>) | null = null;
  /** Extra environment for one start's dependency commands. */
  readonly shellEnv = new Map<string, Record<string, string>>();
  /** The bytes of a stored part, by the key a transfer names. */
  storedPart: ((key: string) => Uint8Array | null) | null = null;
  private readonly transfers = new ContainerFileTransfers();
  private readonly record = new Map<string, unknown>();
  private readonly holds: Array<{
    when: (call: Call) => boolean;
    arrived: () => void;
    released: Promise<void>;
  }> = [];

  constructor() {
    this.transfers.containerStarted();
  }

  /** Stops the first call `when` names, before it takes effect. */
  hold(when: (call: Call) => boolean): Hold {
    const arrived = deferred();
    const released = deferred();
    this.holds.push({
      when,
      arrived: arrived.resolve,
      released: released.promise,
    });
    return { reached: arrived.promise, release: released.resolve };
  }

  async arrive(who: string, name: string, detail = ""): Promise<void> {
    const index = this.holds.findIndex((hold) =>
      hold.when({ who, name, detail }),
    );
    if (index < 0) return;
    const [hold] = this.holds.splice(index, 1);
    hold!.arrived();
    await hold!.released;
  }

  running() {
    return this.processes.filter((entry) => entry.running).map((e) => e.id);
  }

  onDisk(file: string) {
    return path.join(this.depsRoot, path.posix.relative(DEPS, file));
  }

  private readonly io: FenceIo & {
    renameInto(from: string, to: string): void;
  } = {
    readText: (file) => this.files.get(file) ?? null,
    writeText: (file, content) => void this.files.set(file, content),
    moveFile: (from, to) => {
      const content = this.files.get(from);
      if (content === undefined) throw new Error(`ENOENT: ${from}`);
      this.files.delete(from);
      this.files.set(to, content);
    },
    renameInto: (from, to) => this.io.moveFile(from, to),
    removeFile: (file) => void this.files.delete(file),
    removeTree: (directory) => {
      for (const file of [...this.files.keys()]) {
        if (file.startsWith(`${directory}/`)) this.files.delete(file);
      }
    },
    within: (root, relative) => path.posix.resolve(root, relative),
    replaceLink: () => undefined,
  };

  private fenceRequest(command: string) {
    const inline = /^node -e '(?:[^']|'\\'')*' '([A-Za-z0-9+/=]+)'$/s.exec(
      command,
    );
    if (inline) {
      return JSON.parse(
        Buffer.from(inline[1]!, "base64").toString("utf8"),
      ) as FencedWriteRequest | PreviewContentRequest;
    }
    const file = /^node (\S+)(?: (\S+))?$/.exec(command);
    if (!file) return null;
    if (file[2]) {
      const request = this.files.get(file[2]);
      return request
        ? (JSON.parse(request) as FencedWriteRequest | PreviewContentRequest)
        : null;
    }
    const script = this.files.get(file[1]!);
    return script ? extractInlineFenceRequest(script) : null;
  }

  /** One run of the fence script: a single step, as its lock makes it. */
  private fence(request: FencedWriteRequest | PreviewContentRequest) {
    return applyPreviewFenceRequest(
      this.io,
      PREVIEW_FENCE_LEDGER_PATH,
      request,
      { planFencedWrite, planFencedStart },
    );
  }

  /** A command on `/opt/morph-deps`, in a real shell. */
  private shell(who: string, command: string, cwd: string) {
    return new Promise<{
      success: boolean;
      exitCode: number;
      stdout: string;
      stderr: string;
    }>((resolve, reject) => {
      const child = spawn(
        "bash",
        ["-c", command.replaceAll(DEPS, this.depsRoot)],
        {
          cwd: cwd.startsWith(DEPS) ? this.onDisk(cwd) : "/",
          env: { ...process.env, ...this.shellEnv.get(who) },
          stdio: ["ignore", "pipe", "pipe"],
        },
      );
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (chunk) => (stdout += chunk));
      child.stderr.on("data", (chunk) => (stderr += chunk));
      child.on("error", reject);
      child.on("close", (code) =>
        resolve({
          success: code === 0,
          exitCode: code ?? 1,
          stdout,
          stderr,
        }),
      );
    });
  }

  /**
   * What `SANDBOX_FILE_PULL_SCRIPT` does for an archive: reads part by part
   * through the transfer, each asked of the Durable Object, and unpacks into
   * the caller's own directory. Fails on the first part it is refused.
   */
  private async pull(who: string, planFile: string) {
    const failed = (stderr: string) => ({
      success: false,
      exitCode: 1,
      stdout: "",
      stderr,
    });
    const { token, archive } = JSON.parse(this.files.get(planFile)!) as {
      token: string;
      archive: { directory: string; parts: Array<{ index: number }> };
    };
    const directory = this.onDisk(archive.directory);
    mkdirSync(directory, { recursive: true });
    const parts: Uint8Array[] = [];
    for (const { index } of archive.parts) {
      await this.arrive(who, "pull-part", String(index));
      const file = this.transfers.resolve(token, index, index, Date.now())?.[0];
      const bytes = file && this.storedPart!(file.key);
      if (!bytes) return failed("MORPH_PULL_STATUS_403");
      parts.push(bytes);
    }
    execFileSync("tar", ["-xzf", "-", "-C", directory], {
      input: Buffer.concat(parts),
    });
    return { success: true, exitCode: 0, stdout: "{}", stderr: "" };
  }

  private handle(id: string) {
    const entry = this.processes.find((process) => process.id === id);
    if (!entry) return null;
    return {
      id,
      waitForPort: async () => {
        await entry.settled;
        if (!entry.running) {
          throw new Error("Process exited before the port was ready.");
        }
      },
    };
  }

  /** What one start (`who`) reaches the container and its object through. */
  session(who: string): PreviewServerSession {
    const ok = { success: true, exitCode: 0, stdout: "", stderr: "" };
    const storage = {
      get: async (key: string) => this.record.get(key),
      put: async (key: string, value: unknown) =>
        void this.record.set(key, value),
    };
    const session = {
      mkdir: async () => undefined,
      writeFile: async (
        file: string,
        content: string,
        options?: { encoding?: string },
      ) => {
        await this.arrive(who, "writeFile", file);
        if (!file.startsWith(`${DEPS}/`)) {
          this.files.set(file, String(content));
          return;
        }
        writeFileSync(
          this.onDisk(file),
          Buffer.from(
            content,
            options?.encoding === "base64" ? "base64" : "utf8",
          ),
        );
      },
      readFile: async (file: string) => {
        const content = this.files.get(file);
        if (content === undefined) throw new Error(`ENOENT: ${file}`);
        return { content };
      },
      listFiles: async () => ({
        success: true,
        files: Array.from(this.files.keys(), (absolutePath) => ({
          absolutePath,
          type: "file" as const,
        })),
      }),
      deleteFile: async (file: string) => void this.files.delete(file),
      listProcesses: async () =>
        this.processes.map((entry) => ({
          id: entry.id,
          command: entry.command,
          status: entry.running ? "running" : "completed",
        })),
      getProcess: async (id: string) => {
        await this.arrive(who, "getProcess", id);
        return this.handle(id);
      },
      killProcess: async (id?: string) => {
        await this.arrive(who, "killProcess", id);
        if (id !== undefined && !this.running().includes(id)) {
          throw new Error(`Process not found: ${id}`);
        }
        for (const entry of this.processes) {
          if (id === undefined || entry.id === id) entry.running = false;
        }
      },
      // Answers once the shell runs, as the sandbox does; the serve gate and
      // then the dev server run after that.
      startProcess: async (command: string) => {
        const gate = /^sh -c 'node (\S+) (\S+) && exec .+'$/.exec(command);
        const settled = deferred();
        const entry = {
          id: `proc-${this.processes.length + 1}`,
          command,
          running: true,
          settled: settled.promise,
        };
        this.processes.push(entry);
        void (async () => {
          await this.arrive(who, "serve-gate", entry.id);
          if (gate) {
            const standing = this.fence(
              this.fenceRequest(`node ${gate[1]} ${gate[2]}`)!,
            ) as { ownership?: string };
            if (standing.ownership !== "owner") entry.running = false;
          }
          settled.resolve();
        })();
        return this.handle(entry.id)!;
      },
      exposePort: async (port: number, options: { hostname: string }) => ({
        url: `https://${port}-sbx-tok.${options.hostname}`,
      }),
      unexposePort: async () => undefined,
      setSleepAfter: async () => undefined,
      // The container and everything on its disk; the object's record stays.
      destroy: async () => {
        await this.arrive(who, "destroy");
        this.destroyed += 1;
        this.files.clear();
        for (const entry of this.processes) entry.running = false;
      },
      claimPreviewStart: (input: { attemptId: string; deadlineAt: number }) =>
        claimPreviewStartAttempt(storage, input),
      checkPreviewStart: (input: { attemptId: string; next?: string }) =>
        checkPreviewStartAttempt(storage, input, Date.now()),
      endPreviewStarts: () => endPreviewStartAttempts(storage),
      openFileTransfer: async (
        files: readonly { key: string; sizeBytes: number }[],
      ) => this.transfers.open(files, Date.now()),
      sealFileTransfers: async () => this.transfers.seal(),
      exec: async (command: string, options?: { cwd?: string }) => {
        const toolchain = answerToolchainCommand(command);
        if (toolchain) return toolchain;
        if (command.includes(DEPS) || options?.cwd?.startsWith(DEPS)) {
          await this.arrive(who, "dependencies", command);
          return this.shell(who, command, options?.cwd ?? "/");
        }
        if (/^npm run \S+ 2>&1$/.test(command)) {
          await this.rootScript?.(who);
          return ok;
        }
        if (command.startsWith("mkdir -p /tmp/update-check")) return ok;
        const removal = /^rm -rf (\S+)$/.exec(command);
        if (removal) {
          this.io.removeTree(removal[1]!);
          return ok;
        }
        const pull = /^node \/tmp\/morph-pull-\S+ (\S+)$/.exec(command);
        if (pull) return this.pull(who, pull[1]!);
        const request = this.fenceRequest(command);
        if (!request) throw new Error(`Unexpected command: ${command}`);
        await this.arrive(who, "fence", request.op);
        return { ...ok, stdout: JSON.stringify(this.fence(request)) };
      },
    };
    return session as unknown as PreviewServerSession;
  }

  server(
    who: string,
    options: ConstructorParameters<
      typeof CloudflareSandboxVitePreviewServer
    >[0] = {},
  ) {
    const session = sandboxPackAware(this.session(who), { text: true });
    return new CloudflareSandboxVitePreviewServer({
      sandboxProvider: { getSandbox: async () => session },
      sandboxBinding: {},
      ...options,
    });
  }
}

/** Waits for a hold, or fails if the start answered without reaching it. */
const reach = (hold: Hold, start: Promise<unknown>) =>
  Promise.race([
    hold.reached,
    start.then((result) => {
      throw new Error(
        `answered before the held call: ${JSON.stringify(result).slice(0, 600)}`,
      );
    }),
  ]);

const answerOf = (result: StartResult) =>
  result.ok
    ? "ready"
    : `${result.stage}: ${result.errorMessage.slice(0, 90)}`;

const quiet = () => {
  vi.spyOn(console, "log").mockImplementation(() => undefined);
  vi.spyOn(console, "info").mockImplementation(() => undefined);
};

const HERO = "src/components/Hero.tsx";
const theme = (heading = "h1") => [
  {
    path: "src/routes/__root.tsx",
    content: `import { createRootRoute, Outlet } from "@tanstack/react-router";\nexport const Route = createRootRoute({ component: () => <Outlet /> });\n`,
  },
  {
    path: HERO,
    content: `export default function Hero() { return <${heading}>Hi</${heading}>; }\n`,
  },
  {
    path: "src/pages/index.tsx",
    content: `import Hero from "../components/Hero";\nexport default () => <Hero />;\n`,
  },
];
const themeStart = (overrides: Partial<StartInput> = {}): StartInput => ({
  previewId: "preview-1",
  files: theme(),
  entry: "src/pages/index.tsx",
  previewHostname: "preview.example.com",
  platformHostEnv: { PUBLIC_URL: "https://admin.example.net" },
  ...overrides,
});

const astroStart = (files: StartInput["files"]): StartInput =>
  themeStart({
    framework: "astro",
    astroThemes: true,
    files,
    entry: "",
    previewContent: { templates: {}, pages: {}, contentTicket: 1 },
  } as Partial<StartInput>);

const sha256 = (bytes: Uint8Array) =>
  createHash("sha256").update(bytes).digest("hex");

/** Two packages, as `npm ci` would leave them; read back after a restore. */
const PACKAGES = ["aaa-first", "zzz-last"] as const;

/** The stored archive of `installKey`: a real one, in two parts. */
function storeArchive(
  store: ReturnType<typeof memoryDependencyArchiveStore>,
  installKey: string,
) {
  const source = temporaryDirectory();
  for (const name of PACKAGES) {
    const directory = path.join(source, "node_modules", name);
    mkdirSync(directory, { recursive: true });
    writeFileSync(path.join(directory, "index.js"), `// ${name}\n`);
  }
  const whole = execFileSync("tar", ["-czf", "-", "node_modules"], {
    cwd: source,
  });
  const middle = Math.floor(whole.byteLength / 2);
  const parts = [whole.subarray(0, middle), whole.subarray(middle)].map(
    (part) => new Uint8Array(part),
  );
  parts.forEach((part, index) => {
    store.parts.set(`${installKey}/${index}`, part);
  });
  store.manifests.set(installKey, {
    format: 1,
    installKey,
    sha256: sha256(whole),
    sizeBytes: whole.byteLength,
    parts: parts.map((part) => ({
      sha256: sha256(part),
      sizeBytes: part.byteLength,
    })),
  });
}

const installOf = (files: { path: string; content: string }[]) => {
  const planned = planThemeDependencyInstall(
    files,
    themeToolchainForFramework("astro"),
  );
  if (!planned.ok || !planned.install) throw new Error("nothing to install");
  return planned.install;
};

describe("two restores of one install key", () => {
  it("both starts of a Theme whose packages changed: the later one is ready", async () => {
    quiet();
    const container = new Container();
    const before = themeDependencyFixtureFiles();
    const after = themeDependencyFixtureFiles({
      lockfile: editedLockfile((lock) => {
        lock.packages["node_modules/ms/node_modules/vite"] = {
          version: "7.3.5",
          resolved: "https://registry.npmjs.org/vite/-/vite-7.3.5.tgz",
          integrity: "sha512-AAAA",
        };
      }),
    });
    const store = memoryDependencyArchiveStore();
    storeArchive(store, installOf(before).installKey);
    storeArchive(store, installOf(after).installKey);
    const options = { dependencyArchiveStore: store };
    // A container that already serves the Theme on its former packages.
    expect(
      answerOf(
        await container.server("first", options).start(astroStart(before)),
      ),
    ).toBe("ready");

    const aParts = container.hold(
      (call) => call.who === "A" && call.detail.includes("/.parts/"),
    );
    const bUnpack = container.hold(
      (call) => call.who === "B" && call.detail.includes("tar -xzf"),
    );
    const a = container.server("A", options).start(astroStart(after));
    await reach(aParts, a);
    const b = container.server("B", options).start(astroStart(after));
    await reach(bUnpack, b);
    // B has written every part of its archive; A now unpacks its own.
    aParts.release();
    expect(answerOf(await a)).toContain("preview-start-superseded");
    bUnpack.release();
    expect(answerOf(await b)).toBe("ready");
  });

  it("cold: the packages of the start answered ready stay, when an older one is still reading its archive", async () => {
    quiet();
    const container = new Container();
    const files = themeDependencyFixtureFiles();
    const install = installOf(files);
    const stored = memoryDependencyArchiveStore();
    storeArchive(stored, install.installKey);
    container.storedPart = (key) => stored.parts.get(key) ?? null;
    // As the R2 store: its objects can be read by the container itself.
    const store = {
      ...stored,
      partKey: (key: string, index: number) => `${key}/${index}`,
    };
    const present = () =>
      PACKAGES.filter((name) =>
        existsSync(
          container.onDisk(`${install.root}/node_modules/${name}/index.js`),
        ),
      );
    const readByA = vi.fn(async () => {
      throw new Error("the store did not answer");
    });
    const aLastPart = container.hold(
      (call) =>
        call.who === "A" && call.name === "pull-part" && call.detail === "1",
    );
    const a = container
      .server("A", {
        dependencyArchiveStore: {
          ...store,
          readPart: readByA,
        },
      })
      .start(astroStart(files));
    await reach(aLastPart, a);
    const b = await container
      .server("B", { dependencyArchiveStore: store })
      .start(astroStart(files));
    expect(answerOf(b)).toBe("ready");
    expect(present()).toEqual([...PACKAGES]);
    // B's launch closed the transfers, so A's is refused from here on.
    aLastPart.release();
    expect((await a).ok).toBe(false);
    const next = await container
      .server("next", { dependencyArchiveStore: store })
      .start(astroStart(files));
    // B's dev server still runs, and the next start trusts the same set.
    expect({
      running: container.running(),
      next: answerOf(next),
      packages: present(),
    }).toEqual({
      running: ["proc-1"],
      next: "ready",
      packages: [...PACKAGES],
    });
    // A found B's set, so it did not read the archive a second time.
    expect(readByA).not.toHaveBeenCalled();
  });

  /** One container, one stored archive, and starts that only restore it. */
  const restoring = () => {
    const container = new Container();
    const install = installOf(themeDependencyFixtureFiles());
    const store = memoryDependencyArchiveStore();
    storeArchive(store, install.installKey);
    return {
      container,
      install,
      store,
      restore: (who: string, from = store) =>
        installThemeDependencies(
          container.session(who) as unknown as SandboxDependencySession,
          install,
          { install: false, store: from, link: false, addLog: () => undefined },
        ),
      present: () =>
        PACKAGES.filter((name) =>
          existsSync(
            container.onDisk(`${install.root}/node_modules/${name}/index.js`),
          ),
        ),
      /** What the root holds apart from npm's home and the lock. */
      entries: () =>
        readdirSync(container.onDisk(install.root))
          .filter((name) => name !== ".home" && name !== ".publish-lock")
          .sort(),
    };
  };
  const COMPLETE = [".morph-installed", "node_modules"];

  /**
   * Gives `who` a `name` of its own on its PATH: `script`, in which "$REAL"
   * is the command itself.
   */
  const wrap = (
    container: Container,
    who: string,
    name: string,
    script: string,
  ) => {
    const directory = temporaryDirectory();
    const real = execFileSync("bash", ["-c", `command -v ${name}`], {
      encoding: "utf8",
    }).trim();
    writeFileSync(
      path.join(directory, name),
      `#!/bin/bash\nREAL=${real}\n${script}\n`,
      { mode: 0o755 },
    );
    container.shellEnv.set(who, {
      PATH: `${directory}:${process.env.PATH}`,
    });
  };
  /** A point of a script: it says it is there, and waits to be let go. */
  const pausePoint = () => {
    const directory = temporaryDirectory();
    const paused = path.join(directory, "paused");
    const go = path.join(directory, "go");
    execFileSync("mkfifo", [paused, go]);
    const reached = deferred();
    const wait = spawn("cat", [paused], { stdio: "ignore" });
    wait.on("error", reached.reject);
    wait.on("close", () => reached.resolve());
    return {
      script: `echo > ${paused}; cat ${go} > /dev/null`,
      reached: reached.promise,
      release: () => writeFileSync(go, "\n"),
    };
  };

  it("a restore that fails leaves alone the one still unpacking beside it", async () => {
    const { container, store, restore, present, entries } = restoring();
    const pause = pausePoint();
    wrap(container, "A", "tar", `"$REAL" "$@" && { ${pause.script}; }`);
    const a = restore("A");
    await reach({ reached: pause.reached, release: pause.release }, a);
    const b = await restore("B", {
      ...store,
      readPart: async () => {
        throw new Error("the store did not answer");
      },
    });
    expect(b).toMatchObject({ ok: false, code: "THEME_DEPS_ARCHIVE_FAILED" });
    pause.release();
    expect(await a).toEqual({ ok: true, source: "archive" });
    expect(present()).toEqual([...PACKAGES]);
    expect(entries()).toEqual(COMPLETE);
  });

  it("a start that puts its set in place while another is doing so waits, and keeps the other's", async () => {
    const { container, restore, present, entries } = restoring();
    const inside = pausePoint();
    wrap(container, "A", "mv", `${inside.script}; exec "$REAL" "$@"`);
    const atTheLock = pausePoint();
    const moved = path.join(temporaryDirectory(), "moved");
    wrap(container, "B", "perl", `${atTheLock.script}; exec "$REAL" "$@"`);
    // Beside that `perl`: a move of B's would mean it replaced A's set.
    const bin = container.shellEnv.get("B")!.PATH!.split(":")[0]!;
    writeFileSync(path.join(bin, "mv"), `#!/bin/bash\n: > ${moved}\nexit 1\n`, {
      mode: 0o755,
    });

    const a = restore("A");
    await reach({ reached: inside.reached, release: inside.release }, a);
    // A holds the lock, between taking the marker off and its set in place.
    expect(entries().filter((name) => !name.startsWith(".pull-"))).toEqual([]);
    const b = restore("B");
    await reach({ reached: atTheLock.reached, release: atTheLock.release }, b);
    atTheLock.release();
    inside.release();
    expect(await a).toEqual({ ok: true, source: "archive" });
    expect(await b).toEqual({ ok: true, source: "archive" });
    expect(existsSync(moved)).toBe(false);
    expect(present()).toEqual([...PACKAGES]);
    expect(entries()).toEqual(COMPLETE);
  });

  it.each([1, 2])(
    "killed before move %i of replacing another archive's set, no marker is left and the next start restores",
    async (step) => {
      const { container, install, restore, present, entries } = restoring();
      const root = container.onDisk(install.root);
      // The same packages from an archive since replaced: not this one's.
      mkdirSync(path.join(root, "node_modules", "former"), { recursive: true });
      const count = path.join(temporaryDirectory(), "count");
      wrap(
        container,
        "A",
        "mv",
        `echo >> ${count}; [ "$(wc -l < ${count})" -eq ${step} ] && { kill -9 $PPID; exit 1; }; exec "$REAL" "$@"`,
      );
      writeFileSync(path.join(root, ".morph-installed"), "of another key");
      expect(await restore("A")).toMatchObject({
        ok: false,
        code: "THEME_DEPS_RESTORE_FAILED",
      });
      // Those of the publish, and the clean-up's own.
      expect(readFileSync(count, "utf8")).toHaveLength(step + 1);
      expect(existsSync(path.join(root, "node_modules"))).toBe(step === 1);
      expect(existsSync(path.join(root, ".morph-installed"))).toBe(false);
      expect(await restore("next")).toEqual({ ok: true, source: "archive" });
      expect(present()).toEqual([...PACKAGES]);
      expect(entries()).toEqual(COMPLETE);
    },
  );

  it("a marker with no set beside it is not believed", async () => {
    const { container, install, restore, present } = restoring();
    expect((await restore("A")).ok).toBe(true);
    rmSync(container.onDisk(`${install.root}/node_modules`), {
      recursive: true,
    });
    expect(await restore("B")).toEqual({ ok: true, source: "archive" });
    expect(present()).toEqual([...PACKAGES]);
  });
});

describe("what a superseded start still does to the shared container", () => {
  it("a start answered ready keeps its dev server: an older start does not stop it afterwards", async () => {
    quiet();
    const container = new Container();
    expect(answerOf(await container.server("first").start(themeStart()))).toBe(
      "ready",
    );
    const changed = themeStart({ files: theme("h2") });
    // A has laid the change out and is about to replace the dev server.
    const aKill = container.hold(
      (call) => call.who === "A" && call.name === "killProcess",
    );
    const a = container.server("A").start(changed);
    await reach(aKill, a);
    const b = await container.server("B").start(changed);
    expect(answerOf(b)).toBe("ready");
    aKill.release();
    expect(answerOf(await a)).toContain("preview-start-superseded");
    // B's answer named a dev server; some dev server must be serving it.
    expect({
      answeredReady: b.ok && b.processId,
      running: container.running(),
    }).toEqual({
      answeredReady: expect.any(String),
      running: [expect.any(String)],
    });
  });

  it("the later start is ready also when the older one stops the former dev server just before it", async () => {
    quiet();
    const container = new Container();
    expect(answerOf(await container.server("first").start(themeStart()))).toBe(
      "ready",
    );
    const changed = themeStart({ files: theme("h2") });
    const aKill = container.hold(
      (call) => call.who === "A" && call.name === "killProcess",
    );
    const bKill = container.hold(
      (call) => call.who === "B" && call.name === "killProcess",
    );
    const a = container.server("A").start(changed);
    await reach(aKill, a);
    // B finds its own plan laid out, and the former server still running.
    const b = container.server("B").start(changed);
    await reach(bKill, b);
    aKill.release();
    expect(answerOf(await a)).toContain("preview-start-superseded");
    bKill.release();
    const later = await b;
    expect(answerOf(later)).toBe("ready");
    expect(container.running()).toEqual([later.ok && later.processId]);
  });
});
