// @vitest-environment node
import { createHash } from "node:crypto";
import { sandboxPackAware } from "./sandbox-file-sink.test-support";
import {
  routeRecordAnswerFor,
  routeRecordKindAnswer,
  routeRecordTextAnswer,
} from "../theme-framework/route-manifest-record.test-support";
import { heldThemeBuildResult } from "./theme-build-artifact-file.test-support";
import { sandboxListingAnswerForTest } from "./theme-build-outputs.test-support";
import { posix as posixPath } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TAILWIND_VERSION } from "./tailwind-builtin-stylesheets";
import { withThemeManagedStartBuildIdentity } from "./theme-morph-sdk";
import {
  CloudflareSandboxViteThemeBuildRunner,
  type CloudflareSandboxProvider,
  type CloudflareSandboxReadFileOptions,
  type CloudflareSandboxSession,
} from "./cloudflare-sandbox-vite-theme-build-runner";
import type { ThemeBuildRunnerInput } from "./theme-build-runner.types";
import { THEME_PREVIEW_FS_ALLOW_ROOTS } from "./theme-preview-dev-server";
import {
  START_TOOLCHAIN,
  answerToolchainCommand,
} from "./sandbox-toolchain.test-support";
import { themeToolchainForFramework } from "../theme-framework/theme-toolchains";
import {
  MANAGED_START_ROUTE_CONFIG,
  MANAGED_START_ROUTE_GENERATOR_VERSION,
  ROUTE_MANIFEST_HOOKS_PATH,
  ROUTE_MANIFEST_PREPASS_PATH,
  ROUTE_MANIFEST_BUILD_READ_TIMEOUT_MS,
  ROUTE_MANIFEST_RECORD_PATH,
  routeRecordReadCommand,
} from "../theme-framework/route-manifest-container";
import { routeManifestInputDigest } from "../theme-framework/route-manifest";
import {
  PLATFORM_PRERENDER_CONTENT_UNAVAILABLE,
  PLATFORM_PRERENDER_PATH_NOT_SEALED,
} from "./theme-prerender-content";

describe("CloudflareSandboxViteThemeBuildRunner (Phase 4B-5)", () => {
  it("rejects CMS-selected packages that are not in the pinned sandbox toolchain", () => {
    expect(
      () =>
        new CloudflareSandboxViteThemeBuildRunner({
          approvedDependencies: ["date-fns"],
        }),
    ).toThrow("THEME_DEPENDENCY_VERSION_MISSING: date-fns");
  });

  /** What the mock container holds at a dist path, by the file's kind. */
  const mockDistContent = (filePath: string): string | Uint8Array => {
    if (filePath.endsWith(".html")) {
      return "<!DOCTYPE html><html><body><div id='root'></div></body></html>";
    }
    if (filePath.endsWith(".js")) return 'console.log("compiled bundle");';
    if (filePath.endsWith(".css")) {
      return "/* compiled tailwind v4 */\n.grid { display: grid; }";
    }
    if (filePath.endsWith(".png")) {
      return new Uint8Array([0x89, 0x50, 0x4e, 0x47]);
    }
    return "file content";
  };
  /** The container's listing of those files: sizes and hashes of the same bytes. */
  const distListing = (...paths: string[]) =>
    `${sandboxListingAnswerForTest(
      paths.map((path) => [path, mockDistContent(path)] as const),
    )}\n`;
  /** A listing line for a file that is never read. */
  const unreadListing = (size: number, path: string) =>
    `${size} ${"a".repeat(64)} ${path}\n`;

  const createMockSandbox = (
    overrides?: Partial<CloudflareSandboxSession>,
    container: { manifestHash?: string } = {},
  ): {
    session: CloudflareSandboxSession;
    writtenFiles: Map<string, string | Uint8Array>;
    destroyed: boolean;
    processKilled: boolean;
  } => {
    const writtenFiles = new Map<string, string | Uint8Array>();
    let destroyed = false;
    let processKilled = false;

    const session: CloudflareSandboxSession = {
      writeFile: vi.fn(
        async (filePath: string, content: string | Uint8Array) => {
          writtenFiles.set(filePath, content);
        },
      ),
      mkdir: vi.fn(async () => {}),
      readFile: vi.fn(
        async (
          filePath: string,
          options?: CloudflareSandboxReadFileOptions | "utf8" | "binary",
        ) => {
          const encoding =
            typeof options === "object" ? options.encoding : options;
          const content = mockDistContent(filePath);
          if (content instanceof Uint8Array) {
            // Verify binary mode uses { encoding: "none" } and test stream return value
            expect(encoding).toBe("none");
            const stream = new ReadableStream<Uint8Array>({
              start(controller) {
                controller.enqueue(content);
                controller.close();
              },
            });
            return { content: stream };
          }
          return { content };
        },
      ) as any,
      exec: vi.fn(async (command: string) => {
        if (command.includes("find /workspace/dist")) {
          return {
            exitCode: 0,
            success: true,
            stdout: distListing(
              "/workspace/dist/index.html",
              "/workspace/dist/assets/index-A1b2.js",
              "/workspace/dist/assets/index-C3d4.css",
              "/workspace/dist/assets/logo.png",
            ),
            stderr: "",
          };
        }
        return {
          exitCode: 0,
          success: true,
          stdout: "vite build complete in 1.2s",
          stderr: "",
        };
      }),

      killProcess: vi.fn(async () => {
        processKilled = true;
      }),
      destroy: vi.fn(async () => {
        destroyed = true;
      }),
      ...overrides,
    };
    // The container answers the toolchain check (theme-toolchains.ts) as the
    // image would; every other command is the test's own.
    const ownExec = session.exec;
    session.exec = vi.fn(
      async (command: string, options?: any) =>
        answerToolchainCommand(command, container.manifestHash) ??
        ownExec(command, options),
    ) as any;

    return {
      session,
      writtenFiles,
      get destroyed() {
        return destroyed;
      },
      get processKilled() {
        return processKilled;
      },
    };
  };

  const createInput = (
    files: Array<{
      path: string;
      content: string | Uint8Array;
      isEntry?: boolean;
    }>,
    overrides?: Partial<ThemeBuildRunnerInput>,
  ): ThemeBuildRunnerInput => ({
    buildId: "sandbox-build-123",
    storefrontId: "storefront-1",
    themeId: "theme-1",
    sourceRevisionId: "rev-1",
    revisionNumber: 1,
    entry: "src/pages/index.tsx",
    inputHash: "a".repeat(64),
    compilerId: "tailwind-v4-build",
    compilerVersion: withThemeManagedStartBuildIdentity(TAILWIND_VERSION),
    toolchainId: START_TOOLCHAIN.id,
    files: files as any,
    ...overrides,
  });

  it("lays out the files still being planned, and compiles nothing where they cannot be had", async () => {
    const entry = (content: string) => [
      { path: "src/pages/index.tsx", content, isEntry: true },
    ];
    const run = async (guardedFiles: ThemeBuildRunnerInput["guardedFiles"]) => {
      const mock = createMockSandbox();
      const result = await heldThemeBuildResult(
        new CloudflareSandboxViteThemeBuildRunner({
          sandboxProvider: {
            getSandbox: async () => sandboxPackAware(mock.session, { text: true }),
          },
          sandboxBinding: { name: "SANDBOX_DO" },
        }).run(
          createInput(entry("export default () => <h1>Plain</h1>;"), {
            guardedFiles,
          }),
        ),
      );
      const commands = (
        mock.session.exec as unknown as { mock: { calls: [string][] } }
      ).mock.calls.map(([command]) => command);
      return { result, commands, written: JSON.stringify([...mock.writtenFiles]) };
    };

    const guarded = await run(
      Promise.resolve({
        ok: true,
        files: entry("export default () => <h1>Guarded</h1>;") as any,
      }),
    );
    expect(guarded.result.success).toBe(true);
    expect(guarded.written).toContain("Guarded");
    expect(guarded.written).not.toContain("Plain");

    const refused = await run(
      Promise.resolve({ ok: false, message: "ASTRO_HIDE_PLAN_UNAVAILABLE: busy" }),
    );
    expect(refused.result).toMatchObject({
      success: false,
      errorMessage: "ASTRO_HIDE_PLAN_UNAVAILABLE: busy",
      diagnosticsJson: { stage: "astro-hide-plan" },
    });
    expect(refused.written).not.toContain("Plain");
    expect(refused.commands.some((command) => /vite(\.js)? build/.test(command))).toBe(false);
  });

  it("loads a bounded window of workspace binaries before running the compiler", async () => {
    const mock = createMockSandbox();
    const runner = new CloudflareSandboxViteThemeBuildRunner({
      sandboxProvider: { getSandbox: async () => sandboxPackAware(mock.session, { text: true }) },
      sandboxBinding: { name: "SANDBOX_DO" },
    });
    const blobs = new Map<string, Uint8Array>();
    const binaryFiles = Array.from({ length: 9 }, (_, i) => {
      const bytes = Uint8Array.of(i);
      const digest = createHash("sha256").update(bytes).digest("hex");
      blobs.set(digest, bytes);
      return { path: "public/img-" + i + ".png", sizeBytes: 1, digest, mimeType: "image/png" };
    });
    let peak = 0;
    let active = 0;
    const result = await heldThemeBuildResult(runner.run(createInput([
      { path: "src/pages/index.tsx", content: "export default () => <h1>Home</h1>;", isEntry: true },
    ], {
      binaryFiles,
      readBinaryFile: async (digest) => {
        peak = Math.max(peak, ++active);
        await new Promise(resolve => setTimeout(resolve, 5));
        active--;
        return blobs.get(digest)!;
      },
    })));
    expect(result.success).toBe(true);
    expect(peak).toBe(4);
    expect(active).toBe(0);
  });

  describe("a container that reads its own binaries", () => {
    const bytes = Uint8Array.of(1, 2, 3);
    const digest = createHash("sha256").update(bytes).digest("hex");
    const start = (options: { pull?: boolean; place?: boolean; seal?: () => Promise<void> } = {}) => {
      const events: string[] = [];
      const plans: Record<string, any>[] = [];
      const mock = createMockSandbox();
      const own = mock.session.exec;
      const session = sandboxPackAware(
        Object.assign(mock.session, {
          exec: async (command: string, execOptions?: any) => {
            if (command.startsWith("node /tmp/morph-pull-")) {
              const plan = JSON.parse(
                String(mock.writtenFiles.get(command.split(" ")[2]!)),
              );
              plans.push(plan);
              events.push(plan.from ? "place" : "pull");
              const ok = (plan.from ? options.place : options.pull) ?? true;
              return { success: ok, exitCode: ok ? 0 : 1, stdout: "", stderr: "" };
            }
            if (command.includes("vite build")) events.push("build");
            return own(command, execOptions);
          },
          openFileTransfer: async () => (events.push("open"), "a".repeat(64)),
          sealFileTransfers: async () => {
            events.push("seal");
            await options.seal?.();
          },
        }),
        { text: true },
      );
      const runner = new CloudflareSandboxViteThemeBuildRunner({
        sandboxProvider: { getSandbox: async () => session },
        sandboxBinding: { name: "SANDBOX_DO" },
        sourceBlobKey: (sha256) => `theme-source/${sha256}`,
      });
      const readBinaryFile = vi.fn(async () => bytes);
      const result = heldThemeBuildResult(runner.run(createInput([
        { path: "src/pages/index.tsx", content: "export default () => <h1>Home</h1>;", isEntry: true },
      ], {
        binaryFiles: ["a", "b"].map((name) => (
          { path: `public/${name}.png`, sizeBytes: 3, digest, mimeType: "image/png" }
        )),
        readBinaryFile,
      })));
      return { events, plans, readBinaryFile, result };
    };

    it("reads each stored file once, and none after the seal", async () => {
      const run = start();
      expect((await run.result).success).toBe(true);
      expect(run.events).toEqual(["open", "pull", "seal", "place", "build"]);
      expect(run.readBinaryFile).not.toHaveBeenCalled();
      expect(run.plans[0]!.files).toHaveLength(1);
      expect(run.plans[1]!.files.map((file: any) => file.path)).toEqual([
        "/workspace/public/a.png",
        "/workspace/public/b.png",
      ]);
    });

    it.each([{ pull: false }, { place: false }])(
      "is written to where it could not (%o)",
      async (options) => {
        const run = start(options);
        expect((await run.result).success).toBe(true);
        expect(run.readBinaryFile).toHaveBeenCalled();
        expect(run.events).toContain("seal");
      },
    );

    it("does not build where transfers could not be sealed", async () => {
      const run = start({ seal: async () => { throw new Error("gone"); } });
      expect((await run.result).success).toBe(false);
      expect(run.events).not.toContain("build");
    });
  });

  it("orchestrates build inside isolated Cloudflare Sandbox container with pinned toolchain, official readFile contract, and /workspace containment", async () => {
    const mock = createMockSandbox();
    const provider: CloudflareSandboxProvider = {
      getSandbox: vi.fn(async () => sandboxPackAware(mock.session, { text: true })),
    };

    const runner = new CloudflareSandboxViteThemeBuildRunner({
      sandboxProvider: provider,
      sandboxBinding: { name: "SANDBOX_DO" },
    });

    const input = createInput([
      {
        path: "tsconfig.json",
        content: JSON.stringify({
          compilerOptions: { paths: { "@/*": ["src/*"] } },
        }),
      },
      {
        path: "src/styles/global.css",
        content: '@import "tailwindcss";',
      },
      {
        path: "src/pages/index.tsx",
        content: "export default () => <h1>Home</h1>;",
        isEntry: true,
      },
    ]);

    const result = await heldThemeBuildResult(runner.run(input));

    expect(result.success).toBe(true);
    expect(provider.getSandbox).toHaveBeenCalledWith(
      { name: "SANDBOX_DO" },
      "sandbox-build-123",
    );

    // Verify container package.json has pinned exact toolchain dependencies
    const writtenPkg = JSON.parse(
      String(mock.writtenFiles.get("/workspace/package.json")),
    );
    expect(writtenPkg.dependencies["react"]).toBe("19.2.1");
    expect(writtenPkg.dependencies["tailwindcss"]).toBe("4.3.5");
    expect(writtenPkg.dependencies["@tailwindcss/vite"]).toBe("4.3.5");
    expect(writtenPkg.dependencies["@vitejs/plugin-react"]).toBe("5.2.0");
    expect(writtenPkg.dependencies["@tanstack/react-start"]).toBe("1.170.0");
    expect(writtenPkg.dependencies["@tanstack/react-router"]).toBe("1.170.46");

    // Verify container vite.config.ts has injected dependency enforcer AND path containment
    const writtenViteConfig = String(
      mock.writtenFiles.get("/workspace/vite.config.ts"),
    );
    expect(writtenViteConfig).toContain("morph-dependency-enforcer");
    expect(writtenViteConfig).toContain("UNAPPROVED_DEPENDENCY");
    expect(writtenViteConfig).toContain("UNAPPROVED_DEPENDENCY_PATH");
    expect(writtenViteConfig).toContain("WORKSPACE_PATH_ESCAPE");
    expect(writtenViteConfig).toContain(
      '!normalizedResolved.startsWith("/workspace")',
    );
    expect(writtenViteConfig).toContain('"key":"@"');
    expect(writtenViteConfig).toContain("themeAliases");

    // Verify exact pinned vite binary execution.
    //
    // The timeout is pinned deliberately: it is the container build's kill
    // threshold, so changing the default has to be an edit someone makes here on
    // purpose rather than a number that drifts. `600_000` is a hang detector, not
    // a performance bound — see the default in the runner for the measurement
    // behind it.
    expect(mock.session.exec).toHaveBeenCalledWith(
      `${START_TOOLCHAIN.root}/node_modules/.bin/vite build --config /workspace/vite.config.ts`,
      expect.objectContaining({
        timeout: 600_000,
        env: {
          NODE_ENV: "production",
          MORPH_THEME_BUILD_TARGET: "preview",
        },
      }),
    );
    expect(mock.session.destroy).toHaveBeenCalled();

    if (result.success) {
      expect(result.artifacts).toHaveLength(4);

      const html = result.artifacts.find((a) => a.path === "index.html");
      expect(html?.mimeType).toBe("text/html");
      expect(typeof html?.content).toBe("string");

      const png = result.artifacts.find((a) => a.path === "assets/logo.png");
      expect(png?.mimeType).toBe("image/png");
      expect(png?.content instanceof Uint8Array).toBe(true);
      expect(png?.sizeBytes).toBe(4);
    }
  });

  it("builds a TanStack Start Worker and the isolated preview adapter in the same immutable artifact set", async () => {
    const mock = createMockSandbox({
      exec: vi.fn(async (command: string) => {
        if (command.includes("find /workspace/dist")) {
          return {
            exitCode: 0,
            success: true,
            stdout: distListing(
              "/workspace/dist/runtime/server/index.js",
              "/workspace/dist/runtime/client/assets/app.js",
              "/workspace/dist/preview/index.html",
              "/workspace/dist/preview/assets/preview.js",
            ),
            stderr: "",
          };
        }
        return {
          exitCode: 0,
          success: true,
          stdout: "vite build complete",
          stderr: "",
        };
      }),
    });
    const provider: CloudflareSandboxProvider = {
      getSandbox: vi.fn(async () => sandboxPackAware(mock.session, { text: true })),
    };
    const runner = new CloudflareSandboxViteThemeBuildRunner({
      sandboxProvider: provider,
    });

    const result = await runner.run(
      createInput(
        [
          {
            path: "morph.theme.json",
            content: JSON.stringify({
              entry: "src/routes/index.tsx",
              router: { framework: "tanstack-start" },
            }),
          },
          {
            path: "src/router.tsx",
            content:
              "export function getRouter() { return createRouter({ routeTree }); }",
          },
          {
            path: "src/routes/__root.tsx",
            content: "export const Route = createRootRoute({});",
          },
          {
            path: "src/routes/index.tsx",
            content: 'export const Route = createFileRoute("/")({});',
          },
        ],
        { entry: "src/routes/index.tsx" },
      ),
    );

    expect(result.success).toBe(true);
    expect(mock.writtenFiles.has("/workspace/wrangler.json")).toBe(true);
    const generatedConfig = String(
      mock.writtenFiles.get("/workspace/vite.config.ts"),
    );
    expect(generatedConfig).not.toContain("@morph/storefront-runtime");
    // The container builds against this generated config and cannot import
    // Morph's source, so the in-process stub plugin does not apply there.
    // Without it the preview pass fails on `#tanstack-router-entry` and on
    // `node:async_hooks` — a failure the in-process runner never reproduces,
    // which is why it stayed hidden until a real Build Preview ran.
    expect(generatedConfig).toContain("morph-theme-preview-server-stub");
    expect(generatedConfig).toContain("@tanstack/react-start/server");
    expect(generatedConfig).toContain("node:async_hooks");
    expect(mock.session.exec).toHaveBeenCalledWith(
      `${START_TOOLCHAIN.root}/node_modules/.bin/vite build --config /workspace/vite.config.ts`,
      expect.objectContaining({
        env: {
          NODE_ENV: "production",
          MORPH_THEME_BUILD_TARGET: "runtime",
          // With the route manifest's capture hook (design-route-manifest.md C1).
          NODE_OPTIONS: `--unhandled-rejections=strict --import=/workspace/${ROUTE_MANIFEST_HOOKS_PATH}`,
        },
      }),
    );
    if (result.success) {
      expect(result.manifestJson.artifactEntry).toBe("preview/index.html");
      expect(result.manifestJson.metadata).toEqual(
        expect.objectContaining({
          runtime: "cloudflare-worker",
          workerEntry: "runtime/server/index.js",
        }),
      );
      expect(
        result.artifacts.some(
          (artifact) => artifact.path === "runtime/server/index.js",
        ),
      ).toBe(true);
    }
  });

  describe("the route manifest of a Start build (design-route-manifest.md C1)", () => {
    const START_FILES = [
      {
        path: "morph.theme.json",
        content: JSON.stringify({
          entry: "src/routes/index.tsx",
          router: { framework: "tanstack-start" },
        }),
      },
      {
        path: "src/router.tsx",
        content:
          "export function getRouter() { return createRouter({ routeTree }); }",
      },
      {
        path: "src/routes/__root.tsx",
        content: "export const Route = createRootRoute({});",
      },
      {
        path: "src/routes/index.tsx",
        content: 'export const Route = createFileRoute("/")({});',
      },
    ];
    const RECORD = `/workspace/${ROUTE_MANIFEST_RECORD_PATH}`;
    const ok = { exitCode: 0, success: true, stdout: "", stderr: "" };
    type Written = Map<string, string | Uint8Array>;

    /** A manifest for the route files as the build laid them out. */
    const manifestOf = (
      written: Written,
      overrides: Record<string, unknown> = {},
    ) =>
      JSON.stringify({
        schema: "morph.route-manifest/1",
        framework: "tanstack-start",
        generator: {
          name: "@tanstack/router-generator",
          version: MANAGED_START_ROUTE_GENERATOR_VERSION,
        },
        config: MANAGED_START_ROUTE_CONFIG,
        inputDigest: routeManifestInputDigest({
          framework: "tanstack-start",
          generatorVersion: MANAGED_START_ROUTE_GENERATOR_VERSION,
          config: MANAGED_START_ROUTE_CONFIG,
          files: [...written]
            .filter(([file]) => file.startsWith("/workspace/src/routes/"))
            .map(([file, content]) => ({
              path: file.slice("/workspace/".length),
              content: String(content),
            })),
        }),
        status: "ok",
        nodes: [
          {
            id: "__root__",
            fullPath: "/",
            filePath: "src/routes/__root.tsx",
            parentId: null,
            kind: "root",
            virtual: false,
          },
          {
            id: "/",
            fullPath: "/",
            filePath: "src/routes/index.tsx",
            parentId: "__root__",
            kind: "index",
            virtual: false,
          },
        ],
        pages: [{ path: "/", routeId: "/", dynamic: false }],
        ...overrides,
      });

    /**
     * What the bounded read answers for a record: something that is no
     * regular file, a read that never answers, or an answer made from the
     * record's text (a broken or cut-off one).
     */
    type RecordAs =
      | "symlink"
      | "not-regular"
      | "stalled"
      | ((text: string) => { stdout: string; exitCode: number });

    const startBuild = async (answers: {
      /** What the pre-pass wrote; null when it refused the source. */
      prepass: ((written: Written) => string) | null;
      /** What the Vite build's wrapped generator recorded; null for nothing. */
      recorded: ((written: Written) => string) | null;
      /** What is at the record's path instead of a regular file, or a read that never answers. */
      recordedAs?: RecordAs;
      prepassAs?: RecordAs;
      /** A sandbox call that fails: thrown by the transport, not answered. */
      broken?: (call: { command?: string; read?: string }) => boolean;
      /** Extra Theme files. */
      files?: Array<{ path: string; content: string }>;
    }) => {
      const calls: Array<{ command: string; options: any }> = [];
      let prepassOut = "";
      const textAt = (file: string, written: Written) =>
        file === RECORD
          ? (answers.recorded?.(written) ?? null)
          : file === prepassOut
            ? (answers.prepass?.(written) ?? null)
            : undefined;
      const mock = createMockSandbox({
        exec: vi.fn(async (command: string, options?: any) => {
          calls.push({ command, options });
          if (answers.broken?.({ command })) {
            throw new Error("sandbox transport failed");
          }
          for (const file of [RECORD, prepassOut]) {
            if (file && command === routeRecordReadCommand(file)) {
              const answer =
                file === RECORD
                  ? answers.recordedAs
                  : answers.prepassAs;
              if (answer === "stalled") return new Promise<never>(() => {});
              const answered =
                typeof answer === "function"
                  ? answer(textAt(file, mock.writtenFiles) ?? "")
                  : answer
                    ? routeRecordKindAnswer(answer)
                    : routeRecordAnswerFor(textAt(file, mock.writtenFiles));
              return {
                exitCode: answered.exitCode,
                success: answered.exitCode === 0,
                stdout: answered.stdout,
                stderr: "",
              };
            }
          }
          if (command.includes("find /workspace/dist")) {
            return {
              ...ok,
              stdout: distListing(
                "/workspace/dist/runtime/server/index.js",
                "/workspace/dist/runtime/client/assets/app.js",
                "/workspace/dist/preview/index.html",
                "/workspace/dist/preview/assets/preview.js",
              ),
            };
          }
          const prepass = /route-manifest\.mjs --out (\S+)$/.exec(command);
          if (prepass) {
            prepassOut = prepass[1]!;
            return answers.prepass
              ? ok
              : {
                  exitCode: 3,
                  success: false,
                  stdout: "",
                  stderr: "ROUTE_MANIFEST_VIRTUAL_ROUTES",
                };
          }
          return { ...ok, stdout: "vite build complete" };
        }),
        readFile: vi.fn(async (file: string) => {
          if (answers.broken?.({ read: file })) {
            throw new Error("sandbox transport failed");
          }
          return {
            content:
              textAt(file, mock.writtenFiles) ??
              (file.endsWith(".html") ? "<html></html>" : "compiled"),
          };
        }) as any,
      });
      const runner = new CloudflareSandboxViteThemeBuildRunner({
        sandboxProvider: { getSandbox: vi.fn(async () => sandboxPackAware(mock.session, { text: true })) },
      });
      const result = await runner.run(
        createInput([...START_FILES, ...(answers.files ?? [])], {
          entry: "src/routes/index.tsx",
        }),
      );
      return { result, calls, mock };
    };
    const builds = (calls: Array<{ command: string; options: any }>) =>
      calls.filter((call) => call.command.includes("/vite build "));

    it("runs the pre-pass in the workspace, then the runtime build with the capture hook, and returns the manifest both gave", async () => {
      const { result, calls, mock } = await startBuild({
        prepass: manifestOf,
        recorded: manifestOf,
      });
      expect(result.success, !result.success ? result.errorMessage : "").toBe(
        true,
      );
      const prepassAt = calls.findIndex((call) =>
        call.command.startsWith(
          `node /workspace/${ROUTE_MANIFEST_PREPASS_PATH} --out /tmp/`,
        ),
      );
      const runtimeAt = calls.findIndex((call) =>
        call.command.includes("/vite build "),
      );
      expect(prepassAt).toBeGreaterThan(-1);
      expect(runtimeAt).toBeGreaterThan(prepassAt);
      expect(calls[prepassAt]!.options).toMatchObject({ cwd: "/workspace" });
      // The pre-pass is given no path in the workspace to write to.
      expect(calls[prepassAt]!.command).not.toContain(".morph/records");

      const [runtime, preview] = builds(calls);
      expect(runtime!.options).toMatchObject({
        cwd: "/workspace",
        env: {
          NODE_ENV: "production",
          MORPH_THEME_BUILD_TARGET: "runtime",
          NODE_OPTIONS: `--unhandled-rejections=strict --import=/workspace/${ROUTE_MANIFEST_HOOKS_PATH}`,
        },
      });
      // Only the runtime build runs the wrapped generator.
      expect(preview!.options.env).toEqual({
        NODE_ENV: "production",
        MORPH_THEME_BUILD_TARGET: "preview",
      });
      // No record of an earlier run can be read as this build's.
      const cleared = calls.findIndex(
        (call) =>
          call.command.startsWith("rm -f ") && call.command.includes(RECORD),
      );
      expect(cleared).toBeGreaterThan(-1);
      expect(cleared).toBeLessThan(runtimeAt);

      if (!result.success) return;
      const text = manifestOf(mock.writtenFiles);
      expect(result.routeManifest).toEqual({
        json: text,
        digest: JSON.parse(text).inputDigest,
      });
    });

    it("fails the build with ROUTE_MANIFEST_UNSTABLE when the Vite build recorded other bytes than the pre-pass", async () => {
      const { result } = await startBuild({
        prepass: manifestOf,
        recorded: (written) => manifestOf(written, { pages: [] }),
      });
      expect(result.success).toBe(false);
      if (result.success) return;
      expect(result.errorMessage).toMatch(/^ROUTE_MANIFEST_UNSTABLE: /);
      expect(result.diagnosticsJson).toMatchObject({
        stage: "sandbox-route-manifest",
        errors: [{ code: "ROUTE_MANIFEST_UNSTABLE" }],
      });
    });

    /** The build succeeded with no manifest, and its log names why by code. */
    const expectBuiltWithout = (
      result: Awaited<ReturnType<typeof startBuild>>["result"],
      code: string,
    ) => {
      expect(result.success, !result.success ? result.errorMessage : "").toBe(
        true,
      );
      if (!result.success) return;
      expect(result.routeManifest).toBeNull();
      const lines = (result.logs ?? []).map((line) => line.message);
      expect(
        lines.filter((line) => line.includes("Route manifest not stored")),
      ).toEqual([expect.stringContaining(code)]);
      expect(lines.join("\n")).not.toContain("ROUTE_MANIFEST_UNSTABLE");
    };

    it("only a confirmed disagreement is unstable: one side absent builds without a manifest", async () => {
      expectBuiltWithout(
        (await startBuild({ prepass: manifestOf, recorded: null })).result,
        "ROUTE_MANIFEST_RECORD_ABSENT",
      );
      expectBuiltWithout(
        (await startBuild({ prepass: null, recorded: manifestOf })).result,
        "ROUTE_MANIFEST_PREPASS_REFUSED",
      );
    });

    it("a record the sandbox could not read is not a disagreement: the build succeeds, and the log says unreadable, not absent", async () => {
      expectBuiltWithout(
        (
          await startBuild({
            prepass: manifestOf,
            recorded: manifestOf,
            broken: ({ command }) =>
              command === routeRecordReadCommand(RECORD),
          })
        ).result,
        "ROUTE_MANIFEST_RECORD_UNREADABLE",
      );
      expectBuiltWithout(
        (
          await startBuild({
            prepass: manifestOf,
            recorded: manifestOf,
            broken: ({ command }) =>
              Boolean(
                command?.startsWith("node -e ") &&
                  command.endsWith(".json'") &&
                  command.includes(" '/tmp/morph-route-manifest-"),
              ),
          })
        ).result,
        "ROUTE_MANIFEST_PREPASS_UNREADABLE",
      );
    });

    it("a symlink or a special file where the record should be is named as that, never read as a manifest and never as absent", async () => {
      expectBuiltWithout(
        (
          await startBuild({
            prepass: manifestOf,
            recorded: manifestOf,
            recordedAs: "symlink",
          })
        ).result,
        "ROUTE_MANIFEST_RECORD_SYMLINK",
      );
      expectBuiltWithout(
        (
          await startBuild({
            prepass: manifestOf,
            recorded: manifestOf,
            recordedAs: "not-regular",
          })
        ).result,
        "ROUTE_MANIFEST_RECORD_NOT_REGULAR",
      );
    });

    it("a record read that never answers is given up on: the build succeeds, by code", async () => {
      vi.useFakeTimers();
      try {
        const pending = startBuild({
          prepass: manifestOf,
          recorded: manifestOf,
          recordedAs: "stalled",
        });
        await vi.advanceTimersByTimeAsync(ROUTE_MANIFEST_BUILD_READ_TIMEOUT_MS + 1);
        expectBuiltWithout((await pending).result, "ROUTE_MANIFEST_RECORD_TIMEOUT");
      } finally {
        vi.useRealTimers();
      }
    });

    it("an answer that is cut off, unmarked or from a failed read is never a record: no false disagreement, nothing stored", async () => {
      const whole = (text: string) => routeRecordTextAnswer(text);
      const broken: Array<[string, (text: string) => { stdout: string; exitCode: number }]> = [
        // The read failed after the label: EACCES, or the file gone mid-read.
        [
          "a non-zero exit with a partial answer",
          (text) => ({ stdout: whole(text).stdout.slice(0, 120), exitCode: 4 }),
        ],
        [
          "a non-zero exit with a complete answer",
          (text) => ({ stdout: whole(text).stdout, exitCode: 4 }),
        ],
        [
          "output cut off before the end marker",
          (text) => ({ stdout: whole(text).stdout.slice(0, -30), exitCode: 0 }),
        ],
        [
          "no end marker",
          (text) => ({
            stdout: whole(text).stdout.replace("\nmorph-route-record-end", ""),
            exitCode: 0,
          }),
        ],
        [
          "fewer bytes than it says",
          (text) => ({
            stdout: whole(text).stdout.replace(
              /^(morph-route-record text )\d+/,
              "$11",
            ),
            exitCode: 0,
          }),
        ],
        ["nothing at all, with exit 0", () => ({ stdout: "", exitCode: 0 })],
        // What the old pipeline printed for a failed read: an empty body.
        ["an empty body", () => ({ stdout: "file\n\n", exitCode: 0 })],
      ];
      for (const [name, recordedAs] of broken) {
        const { result } = await startBuild({
          prepass: manifestOf,
          recorded: manifestOf,
          recordedAs,
        });
        expect(result.success, name).toBe(true);
        expectBuiltWithout(result, "ROUTE_MANIFEST_RECORD_UNREADABLE");
      }
      // The same on the pre-pass side.
      expectBuiltWithout(
        (
          await startBuild({
            prepass: manifestOf,
            recorded: manifestOf,
            prepassAs: () => ({ stdout: "", exitCode: 0 }),
          })
        ).result,
        "ROUTE_MANIFEST_PREPASS_UNREADABLE",
      );
    });

    it("reads each record in one bounded command, never through readFile", async () => {
      const { result, calls, mock } = await startBuild({
        prepass: manifestOf,
        recorded: manifestOf,
      });
      expect(result.success).toBe(true);
      expect(calls.map((call) => call.command)).toContain(
        routeRecordReadCommand(RECORD),
      );
      expect(calls.some((call) => call.command.startsWith("stat -c %s /workspace/.morph"))).toBe(false);
      expect(mock.session.readFile).not.toHaveBeenCalledWith(
        RECORD,
        expect.anything(),
      );
    });

    it("a pre-pass the sandbox could not run, or a record it could not clear, does not fail the build", async () => {
      expectBuiltWithout(
        (
          await startBuild({
            prepass: manifestOf,
            recorded: manifestOf,
            broken: ({ command }) =>
              Boolean(command?.includes("route-manifest.mjs --out")),
          })
        ).result,
        "ROUTE_MANIFEST_PREPASS_FAILED",
      );
      expectBuiltWithout(
        (
          await startBuild({
            prepass: manifestOf,
            recorded: manifestOf,
            broken: ({ command }) => Boolean(command?.startsWith("rm -f ")),
          })
        ).result,
        "ROUTE_MANIFEST_CLEAR_FAILED",
      );
    });

    it("a record larger than a manifest may be is never read, and the build succeeds", async () => {
      const huge = () => "x".repeat(256 * 1024 + 1);
      const { result, mock } = await startBuild({
        prepass: manifestOf,
        recorded: huge,
      });
      expectBuiltWithout(result, "ROUTE_MANIFEST_RECORD_TOO_LARGE");
      expect(mock.session.readFile).not.toHaveBeenCalledWith(
        RECORD,
        expect.anything(),
      );
    });

    it("a Theme's own files under .morph/records or .morph/vite-cache are never laid out, so the build records as any other", async () => {
      for (const file of [
        ".morph/records",
        ".morph/records/route-manifest.json",
        ".morph/vite-cache/notes.md",
      ]) {
        const { result, mock } = await startBuild({
          prepass: manifestOf,
          recorded: manifestOf,
          files: [{ path: file, content: "the author's own file" }],
        });
        expect(mock.writtenFiles.has(`/workspace/${file}`)).toBe(false);
        expect(result.success, !result.success ? result.errorMessage : "").toBe(
          true,
        );
        if (result.success) expect(result.routeManifest).not.toBeNull();
      }
    });
  });

  it("a build that lays out no route capture runs no pre-pass, loads no hook and reads no record", async () => {
    const calls: Array<{ command: string; options: any }> = [];
    const mock = createMockSandbox();
    const answer = mock.session.exec;
    mock.session.exec = vi.fn(async (command: string, options?: any) => {
      calls.push({ command, options });
      return answer(command, options);
    }) as any;
    const runner = new CloudflareSandboxViteThemeBuildRunner({
      sandboxProvider: {
        getSandbox: vi.fn(async () =>
          sandboxPackAware(mock.session, { text: true }),
        ),
      },
    });
    const result = await runner.run(
      createInput([
        {
          path: "src/pages/index.tsx",
          content: "export default () => <h1>Home</h1>;",
          isEntry: true,
        },
      ]),
    );
    expect(result.success, !result.success ? result.errorMessage : "").toBe(
      true,
    );
    if (result.success) expect(result.routeManifest ?? null).toBeNull();
    expect(
      calls.filter(
        (call) =>
          call.command.includes("route-manifest") ||
          String(call.options?.env?.NODE_OPTIONS ?? "").includes("--import"),
      ),
    ).toEqual([]);
    expect(
      (result.logs ?? []).filter((line) =>
        line.message.includes("Route manifest"),
      ),
    ).toEqual([]);
  });

  it("blocks path traversal escape before files are sent to sandbox", async () => {
    const mock = createMockSandbox();
    const provider: CloudflareSandboxProvider = {
      getSandbox: vi.fn(async () => sandboxPackAware(mock.session, { text: true })),
    };

    const runner = new CloudflareSandboxViteThemeBuildRunner({
      sandboxProvider: provider,
    });

    const input = createInput([
      {
        path: "../../../../etc/shadow",
        content: "malicious file",
      },
    ]);

    const result = await runner.run(input);

    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.errorMessage).toContain("WORKSPACE_PATH_ESCAPE");
    }
    // Sandbox container was never even spun up
    expect(provider.getSandbox).not.toHaveBeenCalled();
  });

  it("refuses an ignored-name file whose path escapes the workspace, before the sandbox", async () => {
    const mock = createMockSandbox();
    const provider: CloudflareSandboxProvider = {
      getSandbox: vi.fn(async () => sandboxPackAware(mock.session, { text: true })),
    };
    const runner = new CloudflareSandboxViteThemeBuildRunner({
      sandboxProvider: provider,
    });

    const result = await runner.run(
      createInput([
        { path: "../outside/.npmrc", content: "//registry/:_authToken=x" },
      ]),
    );

    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.errorMessage).toContain("WORKSPACE_PATH_ESCAPE");
    }
    expect(provider.getSandbox).not.toHaveBeenCalled();
  });

  it("blocks theme virtual files located inside node_modules before sandbox is acquired", async () => {
    const mock = createMockSandbox();
    const provider: CloudflareSandboxProvider = {
      getSandbox: vi.fn(async () => sandboxPackAware(mock.session, { text: true })),
    };

    const runner = new CloudflareSandboxViteThemeBuildRunner({
      sandboxProvider: provider,
    });

    const attackPaths = [
      "node_modules/vite/x.js",
      "src/node_modules/evil.ts",
      "node_modules/.bin/vite",
    ];

    for (const attackPath of attackPaths) {
      const input = createInput([
        {
          path: attackPath,
          content: "malicious code",
        },
      ]);

      const result = await runner.run(input);

      expect(result.success).toBe(false);
      if (!result.success) {
        expect(result.errorMessage).toContain("RESERVED_THEME_PATH");
      }
      expect(provider.getSandbox).not.toHaveBeenCalled();
      expect(mock.session.writeFile).not.toHaveBeenCalled();
    }
  });

  it("rejects compiler identity mismatch", async () => {
    const mock = createMockSandbox();
    const provider: CloudflareSandboxProvider = {
      getSandbox: vi.fn(async () => sandboxPackAware(mock.session, { text: true })),
    };

    const runner = new CloudflareSandboxViteThemeBuildRunner({
      sandboxProvider: provider,
    });

    const input = createInput(
      [
        {
          path: "src/pages/index.tsx",
          content: "export default () => <div>Hello</div>;",
          isEntry: true,
        },
      ],
      {
        compilerVersion: "5.0.0-unsupported",
      },
    );

    const result = await runner.run(input);

    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.errorMessage).toContain("COMPILER_IDENTITY_MISMATCH");
    }
  });

  it("handles Vite compilation error inside container and destroys sandbox", async () => {
    const mock = createMockSandbox({
      exec: vi.fn(async () => ({
        exitCode: 1,
        success: false,
        stdout: "",
        stderr:
          "SyntaxError: Unexpected token in /workspace/src/pages/index.tsx (10:4)",
      })),
    });

    const provider: CloudflareSandboxProvider = {
      getSandbox: vi.fn(async () => sandboxPackAware(mock.session, { text: true })),
    };

    const runner = new CloudflareSandboxViteThemeBuildRunner({
      sandboxProvider: provider,
    });

    const input = createInput([
      {
        path: "src/pages/index.tsx",
        content: "export default () => <broken jsx",
        isEntry: true,
      },
    ]);

    const result = await runner.run(input);

    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.errorMessage).toContain("SyntaxError");
      expect(result.diagnosticsJson?.errors).toBeDefined();
    }
    expect(mock.session.destroy).toHaveBeenCalled();
  });

  describe("a platform Start build whose prerender read unsealed content", () => {
    const refusedRecordPath =
      "/workspace/.morph/prerender-refused-reads.ndjson";
    const startOutput =
      "Error: Failed to fetch /landing: Internal Server Error";
    const ssgInput = () =>
      createInput(
        [
          {
            path: "morph.theme.json",
            content: JSON.stringify({
              entry: "src/routes/index.tsx",
              router: { framework: "tanstack-start" },
            }),
          },
          {
            path: "src/router.tsx",
            content:
              "export function getRouter() { return createRouter({ routeTree }); }",
          },
          {
            path: "src/routes/__root.tsx",
            content: "export const Route = createRootRoute({});",
          },
          {
            path: "src/routes/index.tsx",
            content: 'export const Route = createFileRoute("/")({});',
          },
          {
            path: "src/routes/landing.tsx",
            content: 'export const Route = createFileRoute("/landing")({});',
          },
        ],
        {
          entry: "src/routes/index.tsx",
          contentSnapshot: {
            publicationId: "pub",
            storefrontId: "storefront-1",
            themeId: "theme-1",
            documents: [
              {
                item: {
                  id: "item",
                  publicationId: "pub",
                  itemType: "template",
                  contentId: "page",
                  revisionId: "revision",
                  metadata: { routePath: "/landing" },
                },
                document: {
                  version: 1,
                  sections: [],
                  renderPolicy: { mode: "ssg" },
                },
              },
            ],
          },
        },
      );
    const failingStartSandbox = (
      record: string | undefined,
      buildExit: 0 | 1 = 1,
      statSize?: number,
    ) =>
      createMockSandbox({
        exec: vi.fn(async (command: string) => {
          if (command.includes("find /workspace/dist")) {
            return {
              exitCode: 0,
              success: true,
              stdout: distListing(
                "/workspace/dist/runtime/server/index.js",
                "/workspace/dist/runtime/client/landing/index.html",
                "/workspace/dist/preview/index.html",
              ),
              stderr: "",
            };
          }
          if (command.startsWith("stat -c %s ")) {
            return command.endsWith(refusedRecordPath) && record !== undefined
              ? {
                  exitCode: 0,
                  success: true,
                  stdout: `${statSize ?? new TextEncoder().encode(record).byteLength}\n`,
                  stderr: "",
                }
              : {
                  exitCode: 1,
                  success: false,
                  stdout: "",
                  stderr: "stat: cannot statx: No such file or directory",
                };
          }
          if (command.includes("vite build")) {
            return buildExit === 0
              ? {
                  exitCode: 0,
                  success: true,
                  stdout: "vite build complete",
                  stderr: "",
                }
              : {
                  exitCode: 1,
                  success: false,
                  stdout: "",
                  stderr: startOutput,
                };
          }
          return { exitCode: 0, success: true, stdout: "", stderr: "" };
        }),
        readFile: vi.fn(async (filePath: string) => {
          if (filePath === refusedRecordPath && record !== undefined) {
            return { content: record };
          }
          if (filePath.startsWith("/workspace/dist/")) {
            return { content: "<html></html>" };
          }
          throw new Error(`unexpected read of ${filePath}`);
        }) as any,
      });
    const viteBuilds = (exec: unknown) =>
      (exec as { mock: { calls: [string][] } }).mock.calls.filter(([command]) =>
        command.includes("vite build"),
      ).length;

    it("fails a Start build that exited 0 when its prerender recorded a refused read, before any artifact is read", async () => {
      // The Theme caught the refused read and rendered its defaults: the
      // build succeeded, and its HTML holds defaults, not the author's content.
      const record =
        JSON.stringify({
          path: "/elsewhere",
          reason: PLATFORM_PRERENDER_PATH_NOT_SEALED,
        }) + "\n";
      const mock = failingStartSandbox(record, 0);
      const runner = new CloudflareSandboxViteThemeBuildRunner({
        sandboxProvider: { getSandbox: vi.fn(async () => sandboxPackAware(mock.session, { text: true })) },
      });

      const result = await runner.run(ssgInput());

      expect(result.success).toBe(false);
      if (result.success) return;
      expect("artifacts" in result).toBe(false);
      expect(result.errorMessage).toMatch(
        /^PLATFORM_PRERENDER_CONTENT_UNAVAILABLE: prerendering read Morph content this build has not sealed: \/elsewhere \(PLATFORM_PRERENDER_PATH_NOT_SEALED: /,
      );
      expect(result.diagnosticsJson).toEqual({
        stage: "sandbox-start-compiler",
        errors: [
          {
            severity: "error",
            message: result.errorMessage,
            code: PLATFORM_PRERENDER_CONTENT_UNAVAILABLE,
          },
        ],
        refusedReads: [
          { path: "/elsewhere", reason: PLATFORM_PRERENDER_PATH_NOT_SEALED },
        ],
      });
      // Stopped at the Start build: no preview build, no dist scan, no reads
      // of build output.
      expect(viteBuilds(mock.session.exec)).toBe(1);
      expect(mock.session.exec).not.toHaveBeenCalledWith(
        expect.stringContaining("find /workspace/dist"),
        expect.anything(),
      );
      expect(mock.session.readFile).toHaveBeenCalledTimes(1);
      expect(mock.session.readFile).toHaveBeenCalledWith(
        refusedRecordPath,
        expect.anything(),
      );
      expect(mock.session.destroy).toHaveBeenCalled();
    });

    it("fails a Start build that exited 0 when its record is too large to read, without reading it", async () => {
      const mock = failingStartSandbox("x", 0, 2 * 1024 * 1024);
      const runner = new CloudflareSandboxViteThemeBuildRunner({
        sandboxProvider: { getSandbox: vi.fn(async () => sandboxPackAware(mock.session, { text: true })) },
      });

      const result = await runner.run(ssgInput());

      expect(result.success).toBe(false);
      if (result.success) return;
      expect(result.errorMessage).toMatch(
        /^PLATFORM_PRERENDER_CONTENT_UNAVAILABLE: prerendering read Morph content this build has not sealed: paths unknown/,
      );
      expect(result.diagnosticsJson?.stage).toBe("sandbox-start-compiler");
      expect(result.diagnosticsJson?.refusedReads).toEqual([]);
      expect(mock.session.readFile).not.toHaveBeenCalled();
      expect(viteBuilds(mock.session.exec)).toBe(1);
    });

    it.each([
      ["no record", undefined],
      ["an empty record", ""],
    ])(
      "succeeds as before when a prerendering build left %s",
      async (_label, record) => {
        const mock = failingStartSandbox(record, 0);
        const runner = new CloudflareSandboxViteThemeBuildRunner({
          sandboxProvider: { getSandbox: vi.fn(async () => sandboxPackAware(mock.session, { text: true })) },
        });

        const result = await runner.run(ssgInput());

        if (!result.success) throw new Error(result.errorMessage);
        expect(viteBuilds(mock.session.exec)).toBe(2);
        expect(result.contentDependency).toBe("dependent");
      },
    );

    it("names the refused path in the build's error and diagnostics, keeping the build's output and stage", async () => {
      const record =
        JSON.stringify({
          path: "/elsewhere",
          reason: PLATFORM_PRERENDER_PATH_NOT_SEALED,
        }) + "\n";
      const mock = failingStartSandbox(record);
      const runner = new CloudflareSandboxViteThemeBuildRunner({
        sandboxProvider: { getSandbox: vi.fn(async () => sandboxPackAware(mock.session, { text: true })) },
      });

      const result = await runner.run(ssgInput());

      // The generated config's content endpoint is the one that records.
      expect(
        String(mock.writtenFiles.get("/workspace/vite.config.ts")),
      ).toContain(PLATFORM_PRERENDER_PATH_NOT_SEALED);
      // A record the Theme's files carried is gone before the build runs.
      expect(mock.session.exec).toHaveBeenCalledWith(
        `rm -f ${refusedRecordPath}`,
        expect.anything(),
      );
      expect(result.success).toBe(false);
      if (result.success) return;
      expect(result.errorMessage).toMatch(
        /^PLATFORM_PRERENDER_CONTENT_UNAVAILABLE: prerendering read Morph content this build has not sealed: \/elsewhere \(PLATFORM_PRERENDER_PATH_NOT_SEALED: /,
      );
      expect(result.errorMessage).toContain(startOutput);
      expect(result.diagnosticsJson).toEqual({
        stage: "sandbox-start-compiler",
        errors: [
          {
            severity: "error",
            message: result.errorMessage,
            code: PLATFORM_PRERENDER_CONTENT_UNAVAILABLE,
          },
        ],
        refusedReads: [
          { path: "/elsewhere", reason: PLATFORM_PRERENDER_PATH_NOT_SEALED },
        ],
      });
      expect(
        result.logs?.some(
          (log) => log.level === "error" && log.message.includes("/elsewhere"),
        ),
      ).toBe(true);
      expect(mock.session.destroy).toHaveBeenCalled();
    });

    it("keeps the build's own error when no content read was refused", async () => {
      const mock = failingStartSandbox(undefined);
      const runner = new CloudflareSandboxViteThemeBuildRunner({
        sandboxProvider: { getSandbox: vi.fn(async () => sandboxPackAware(mock.session, { text: true })) },
      });

      const result = await runner.run(ssgInput());

      expect(result.success).toBe(false);
      if (result.success) return;
      expect(result.errorMessage).toBe(startOutput);
      expect(result.diagnosticsJson).toEqual({
        stage: "sandbox-start-compiler",
        errors: [{ severity: "error", message: startOutput }],
      });
      expect(mock.session.readFile).not.toHaveBeenCalled();
    });
  });

  const startupFailure = () =>
    Object.assign(new Error("Container failed to start"), {
      code: "INTERNAL_ERROR",
      context: { phase: "startup", error: "Container failed to start" },
    });

  it("starts the container again when it failed to start, and builds once in the one that did", async () => {
    const failed = createMockSandbox({
      exec: vi.fn(async () => {
        throw startupFailure();
      }),
    });
    const started = createMockSandbox();
    const order: string[] = [];
    vi.mocked(failed.session.destroy).mockImplementation(async () => {
      order.push("destroy failed");
    });
    const provider: CloudflareSandboxProvider = {
      getSandbox: vi
        .fn()
        .mockImplementationOnce(async () => {
          order.push("acquire 1");
          return sandboxPackAware(failed.session, { text: true });
        })
        .mockImplementationOnce(async () => {
          order.push("acquire 2");
          return sandboxPackAware(started.session, { text: true });
        }),
    };
    const stillRunning = vi.fn(async () => true);
    const runner = new CloudflareSandboxViteThemeBuildRunner({
      sandboxProvider: provider,
    });

    const result = await runner.run(
      createInput(
        [
          {
            path: "src/pages/index.tsx",
            content: "export default () => <h1>Home</h1>;",
            isEntry: true,
          },
        ],
        { stillRunning },
      ),
    );

    expect(result.success).toBe(true);
    // The same build and Sandbox id, the failed attempt destroyed first.
    expect(provider.getSandbox).toHaveBeenNthCalledWith(
      2,
      undefined,
      "sandbox-build-123",
    );
    expect(order).toEqual(["acquire 1", "destroy failed", "acquire 2"]);
    // The retried start came out of the start phase's own budget; the build
    // after it still has its full bound.
    const buildTimeout = vi
      .mocked(started.session.exec)
      .mock.calls.find(([command]) => command.includes("vite build"))![1]!
      .timeout!;
    expect(buildTimeout).toBe(600_000);
    // After the wait, and again once the container answered.
    expect(stillRunning).toHaveBeenCalledTimes(2);
    // Nothing of the Theme reached the container that did not start; the one
    // that did was built in once, and this run reports one result.
    expect(failed.session.exec).toHaveBeenCalledTimes(1);
    expect(failed.writtenFiles.size).toBe(0);
    expect(started.writtenFiles.size).toBeGreaterThan(0);
    if (result.success) {
      expect(new Set(result.artifacts.map((file) => file.path)).size).toBe(
        result.artifacts.length,
      );
    }
    expect(
      result.logs?.some((log) =>
        log.message.includes("attempt 2 of at most 3"),
      ),
    ).toBe(true);
  });

  it("starts the container again when the Durable Object's probe reports a failed start", async () => {
    // What a real session does: the probe runs inside the Durable Object and
    // answers with a value, because a thrown SDK error reaches the caller
    // with its message only. The answer is cloned as RPC would.
    const failed = createMockSandbox({
      probeStart: vi.fn(async () =>
        structuredClone({
          ok: false as const,
          name: "SandboxError",
          message: "Container failed to start: Container failed to start",
          code: "INTERNAL_ERROR",
          context: { phase: "startup" },
        }),
      ),
    });
    const started = createMockSandbox({
      probeStart: vi.fn(async () => ({ ok: true as const })),
    });
    const provider: CloudflareSandboxProvider = {
      getSandbox: vi
        .fn()
        .mockResolvedValueOnce(sandboxPackAware(failed.session, { text: true }))
        .mockResolvedValueOnce(sandboxPackAware(started.session, { text: true })),
    };
    const runner = new CloudflareSandboxViteThemeBuildRunner({
      sandboxProvider: provider,
    });

    const result = await runner.run(
      createInput([
        {
          path: "src/pages/index.tsx",
          content: "export default () => <h1>Home</h1>;",
          isEntry: true,
        },
      ]),
    );

    expect(result.success).toBe(true);
    expect(provider.getSandbox).toHaveBeenCalledTimes(2);
    expect(failed.session.destroy).toHaveBeenCalledTimes(1);
    // The probe is the Durable Object's, not an `exec` from here.
    expect(failed.session.exec).not.toHaveBeenCalled();
    expect(failed.writtenFiles.size).toBe(0);
    expect(vi.mocked(started.session.probeStart!).mock.calls[0]![0]).toBe(
      60_000,
    );
    expect(
      vi
        .mocked(started.session.exec)
        .mock.calls.some(([command]) => command === "true"),
    ).toBe(false);
    expect(
      result.logs?.some((log) =>
        log.message.includes(
          "Attempt 1 failed to start the container (startup)",
        ),
      ),
    ).toBe(true);
  });

  it("does not start again when the Durable Object's probe reports some other failure", async () => {
    const mock = createMockSandbox({
      probeStart: vi.fn(async () => ({
        ok: false as const,
        name: "Error",
        message: "Command failed",
        code: null,
        context: {},
      })),
    });
    const provider: CloudflareSandboxProvider = {
      getSandbox: vi.fn(async () => sandboxPackAware(mock.session, { text: true })),
    };
    const runner = new CloudflareSandboxViteThemeBuildRunner({
      sandboxProvider: provider,
    });

    const result = await runner.run(
      createInput([
        {
          path: "src/pages/index.tsx",
          content: "export default () => <h1>Home</h1>;",
          isEntry: true,
        },
      ]),
    );

    expect(result.success).toBe(false);
    expect(provider.getSandbox).toHaveBeenCalledTimes(1);
    expect(mock.session.destroy).toHaveBeenCalledTimes(1);
    expect(mock.writtenFiles.size).toBe(0);
  });

  it("does not start again once the container answered, even for a start-coded error", async () => {
    // The probe answered, so the workspace write that fails may have taken
    // effect: this is no longer the start phase, and nothing is retried.
    const mock = createMockSandbox({
      writeFile: vi.fn(async () => {
        throw startupFailure();
      }),
    });
    const provider: CloudflareSandboxProvider = {
      getSandbox: vi.fn(async () => sandboxPackAware(mock.session, { text: true })),
    };
    const runner = new CloudflareSandboxViteThemeBuildRunner({
      sandboxProvider: provider,
    });

    const result = await runner.run(
      createInput([
        {
          path: "src/pages/index.tsx",
          content: "export default () => <h1>Home</h1>;",
          isEntry: true,
        },
      ]),
    );

    expect(result.success).toBe(false);
    expect(provider.getSandbox).toHaveBeenCalledTimes(1);
    expect(mock.session.destroy).toHaveBeenCalledTimes(1);
  });

  describe("a start that never answers", () => {
    const entry = [
      {
        path: "src/pages/index.tsx",
        content: "export default () => <h1>Home</h1>;",
        isEntry: true,
      },
    ];
    beforeEach(() => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date("2026-11-23T00:00:00Z"));
    });
    afterEach(() => {
      vi.useRealTimers();
    });

    /** The run's result once the start budget has elapsed, or "pending". */
    async function afterBudget(work: Promise<unknown>) {
      const outcome = work.then((value) => ({ value }));
      await vi.advanceTimersByTimeAsync(90_000);
      // The destroy after a timeout has its own 30 s bound.
      await vi.advanceTimersByTimeAsync(30_000);
      return Promise.race([outcome, Promise.resolve("pending" as const)]);
    }

    it("fails the build with the start's diagnostics when the probe never answers", async () => {
      let lateProbe!: (value: { ok: true }) => void;
      const mock = createMockSandbox({
        probeStart: vi.fn(
          () =>
            new Promise<{ ok: true }>((done) => {
              lateProbe = done;
            }),
        ),
      });
      const provider: CloudflareSandboxProvider = {
        getSandbox: vi.fn(async () => mock.session),
      };
      const runner = new CloudflareSandboxViteThemeBuildRunner({
        sandboxProvider: provider,
      });

      const outcome = await afterBudget(runner.run(createInput(entry)));
      expect(outcome).not.toBe("pending");
      const result = (outcome as { value: any }).value;
      expect(result.success).toBe(false);
      expect(result.errorMessage).toMatch(/^SANDBOX_START_TIMEOUT: /);
      expect(result.diagnosticsJson).toMatchObject({
        stage: "sandbox-start",
        startStage: "probe",
        attempt: 1,
        elapsedMs: 90_000,
        boundMs: 90_000,
        destroyConfirmed: true,
        reason: expect.stringContaining("SANDBOX_START_TIMEOUT"),
      });
      expect(provider.getSandbox).toHaveBeenCalledTimes(1);
      expect(mock.session.destroy).toHaveBeenCalledTimes(1);

      // The container answering afterwards changes nothing: no workspace is
      // written and no build command runs in it.
      lateProbe({ ok: true });
      await vi.advanceTimersByTimeAsync(60_000);
      expect(mock.writtenFiles.size).toBe(0);
      expect(
        vi
          .mocked(mock.session.exec)
          .mock.calls.some(([command]) => String(command).includes("vite")),
      ).toBe(false);
    });

    it("fails the build with the start's diagnostics when the Sandbox is never handed over", async () => {
      const provider: CloudflareSandboxProvider = {
        getSandbox: vi.fn(() => new Promise<CloudflareSandboxSession>(() => {})),
      };
      const runner = new CloudflareSandboxViteThemeBuildRunner({
        sandboxProvider: provider,
      });

      const outcome = await afterBudget(runner.run(createInput(entry)));
      expect(outcome).not.toBe("pending");
      const result = (outcome as { value: any }).value;
      expect(result.success).toBe(false);
      expect(result.diagnosticsJson).toMatchObject({
        stage: "sandbox-start",
        startStage: "acquire",
        attempt: 1,
        elapsedMs: 90_000,
        reason: expect.stringContaining("SANDBOX_START_TIMEOUT"),
      });
      expect(provider.getSandbox).toHaveBeenCalledTimes(1);
    });
  });

  describe("the toolchain the build records", () => {
    const source = [
      {
        path: "src/pages/index.tsx",
        content: "export default () => <h1>Home</h1>;",
        isEntry: true,
      },
    ];

    it.each([
      ["THEME_TOOLCHAIN_MISSING", undefined],
      ["THEME_TOOLCHAIN_UNKNOWN", "0".repeat(64)],
      [
        "THEME_TOOLCHAIN_FRAMEWORK_MISMATCH",
        themeToolchainForFramework("astro").id,
      ],
    ])(
      "is refused with %s before any container is started",
      async (code, toolchainId) => {
        const provider: CloudflareSandboxProvider = { getSandbox: vi.fn() };
        const runner = new CloudflareSandboxViteThemeBuildRunner({
          sandboxProvider: provider,
        });

        const result = await runner.run(createInput(source, { toolchainId }));

        expect(result.success).toBe(false);
        if (!result.success) {
          expect(result.errorMessage).toContain(code);
          expect(result.diagnosticsJson?.stage).toBe("toolchain");
        }
        expect(provider.getSandbox).not.toHaveBeenCalled();
      },
    );

    it("is not built with a container whose manifest is another toolchain's, and nothing of the Theme is written", async () => {
      const mock = createMockSandbox(undefined, {
        manifestHash: "e".repeat(64),
      });
      const runner = new CloudflareSandboxViteThemeBuildRunner({
        sandboxProvider: { getSandbox: vi.fn(async () => sandboxPackAware(mock.session, { text: true })) },
      });

      const result = await runner.run(createInput(source));

      expect(result.success).toBe(false);
      if (!result.success) {
        expect(result.errorMessage).toContain("THEME_TOOLCHAIN_MISMATCH");
      }
      expect(mock.writtenFiles.size).toBe(0);
      const commands = vi
        .mocked(mock.session.exec)
        .mock.calls.map(([command]) => command);
      expect(commands.some((command) => command.includes("vite build"))).toBe(
        false,
      );
      expect(commands.some((command) => command.includes("ln -s"))).toBe(false);
      expect(mock.session.destroy).toHaveBeenCalled();
    });

    it("links this build's workspace to the recorded toolchain and builds with its Vite", async () => {
      const mock = createMockSandbox();
      const runner = new CloudflareSandboxViteThemeBuildRunner({
        sandboxProvider: { getSandbox: vi.fn(async () => sandboxPackAware(mock.session, { text: true })) },
      });

      const result = await runner.run(createInput(source));

      expect(result.success).toBe(true);
      const commands = vi
        .mocked(mock.session.exec)
        .mock.calls.map(([command]) => command);
      const checked = commands.indexOf(
        `sha256sum ${START_TOOLCHAIN.manifestPath}`,
      );
      const linked = commands.findIndex((command) =>
        command.includes(
          `ln -s ${START_TOOLCHAIN.root}/node_modules /workspace/node_modules`,
        ),
      );
      const built = commands.findIndex((command) =>
        command.startsWith(
          `${START_TOOLCHAIN.root}/node_modules/.bin/vite build`,
        ),
      );
      expect(checked).toBeGreaterThanOrEqual(0);
      expect(linked).toBeGreaterThan(checked);
      expect(built).toBeGreaterThan(linked);
    });
  });

  it("kills process and destroys container when sandbox execution times out", async () => {
    const mock = createMockSandbox({
      exec: vi.fn(async (command: string) => {
        // The container starts; the build in it is what runs out of time.
        if (command === "true") {
          return { exitCode: 0, success: true, stdout: "", stderr: "" };
        }
        // Says 600000 because that is the threshold now. The string is
        // fabricated and asserts nothing, which is exactly why it was still
        // claiming 30000 after the default moved — a number nothing checks is a
        // number that drifts, and a reader has no reason to disbelieve it.
        throw new Error("TIMEOUT: Container execution exceeded 600000ms limit");
      }),
    });

    const provider: CloudflareSandboxProvider = {
      getSandbox: vi.fn(async () => sandboxPackAware(mock.session, { text: true })),
    };

    const runner = new CloudflareSandboxViteThemeBuildRunner({
      sandboxProvider: provider,
    });

    const input = createInput([
      {
        path: "src/pages/index.tsx",
        content: "export default () => <div>Infinite</div>",
        isEntry: true,
      },
    ]);

    const result = await runner.run(input);

    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.errorMessage).toContain("TIMEOUT");
    }
    expect(mock.session.killProcess).toHaveBeenCalled();
    expect(mock.session.destroy).toHaveBeenCalled();
    // Timed out is not finished: nothing of the build was collected.
    expect(mock.session.readFile).not.toHaveBeenCalled();
  });

  it("records a teardown it could not confirm, rather than reporting it done", async () => {
    const mock = createMockSandbox({
      destroy: vi.fn(async () => {
        throw new Error("destroy refused");
      }),
    });
    const provider: CloudflareSandboxProvider = {
      getSandbox: vi.fn(async () => sandboxPackAware(mock.session, { text: true })),
    };
    const runner = new CloudflareSandboxViteThemeBuildRunner({
      sandboxProvider: provider,
    });

    const result = await runner.run(
      createInput([
        {
          path: "src/pages/index.tsx",
          content: "export default () => <h1>Home</h1>;",
          isEntry: true,
        },
      ]),
    );

    // A build that succeeded keeps its container until it is released; the
    // teardown, and what it could not confirm, happen then.
    if (result.success) await result.release?.();
    expect(mock.session.destroy).toHaveBeenCalledTimes(1);
    expect(
      result.logs?.some(
        (log) =>
          log.level === "warn" &&
          log.message.includes("teardown could not be confirmed"),
      ),
    ).toBe(true);
  });

  it("fails cleanly when Cloudflare Sandbox provider is not available", async () => {
    const runner = new CloudflareSandboxViteThemeBuildRunner();

    const input = createInput([
      {
        path: "src/pages/index.tsx",
        content: "export default () => <div>Hello</div>;",
        isEntry: true,
      },
    ]);

    const result = await runner.run(input);

    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.errorMessage).toContain("SANDBOX_UNAVAILABLE");
    }
  });

  it("enforces maxOutputFiles preflight limit before reading file bodies", async () => {
    const mock = createMockSandbox({
      exec: vi.fn(async (command: string) => {
        if (command.includes("find /workspace/dist")) {
          return {
            exitCode: 0,
            success: true,
            stdout:
              unreadListing(100, "/workspace/dist/1.js") +
              unreadListing(100, "/workspace/dist/2.js") +
              unreadListing(100, "/workspace/dist/3.js"),
            stderr: "",
          };
        }
        return { exitCode: 0, success: true, stdout: "", stderr: "" };
      }),
    });

    const provider: CloudflareSandboxProvider = {
      getSandbox: vi.fn(async () => sandboxPackAware(mock.session, { text: true })),
    };

    const runner = new CloudflareSandboxViteThemeBuildRunner({
      sandboxProvider: provider,
      maxOutputFiles: 2,
    });

    const input = createInput([
      {
        path: "src/pages/index.tsx",
        content: "export default () => 1;",
        isEntry: true,
      },
    ]);

    const result = await runner.run(input);

    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.errorMessage).toContain("LIMIT_EXCEEDED");
      expect(result.errorMessage).toContain("file count");
    }
    // Preflight prevented reading file bodies
    expect(mock.session.readFile).not.toHaveBeenCalled();
  });

  it("enforces maxOutputSizeBytes preflight limit before reading file bodies", async () => {
    const mock = createMockSandbox({
      exec: vi.fn(async (command: string) => {
        if (command.includes("find /workspace/dist")) {
          return {
            exitCode: 0,
            success: true,
            stdout: unreadListing(5000000, "/workspace/dist/huge-bundle.js"),
            stderr: "",
          };
        }
        return { exitCode: 0, success: true, stdout: "", stderr: "" };
      }),
    });

    const provider: CloudflareSandboxProvider = {
      getSandbox: vi.fn(async () => sandboxPackAware(mock.session, { text: true })),
    };

    const runner = new CloudflareSandboxViteThemeBuildRunner({
      sandboxProvider: provider,
      maxOutputSizeBytes: 1024 * 1024, // 1 MB limit
    });

    const input = createInput([
      {
        path: "src/pages/index.tsx",
        content: "export default () => 1;",
        isEntry: true,
      },
    ]);

    const result = await runner.run(input);

    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.errorMessage).toContain("LIMIT_EXCEEDED");
      expect(result.errorMessage).toContain(
        "dist output (5000000 bytes) exceeds limit",
      );
    }
    // Preflight prevented reading file bodies
    expect(mock.session.readFile).not.toHaveBeenCalled();
  });

  /**
   * Runs the enforcer the runner actually writes into the container, rather
   * than matching its text. A string assertion would still pass if the gate
   * were inverted, and this plugin is the containment boundary.
   */
  const loadGeneratedEnforcer = async (command: "build" | "serve") => {
    const mock = createMockSandbox();
    const runner = new CloudflareSandboxViteThemeBuildRunner({
      sandboxProvider: {
        getSandbox: async () => sandboxPackAware(mock.session, { text: true }),
      },
      sandboxBinding: {},
    });
    await runner.run(
      createInput([
        {
          path: "src/pages/index.tsx",
          content: "export default () => null;",
          isEntry: true,
        },
      ]),
    );
    const config = String(mock.writtenFiles.get("/workspace/vite.config.ts"));
    const start = config.indexOf("const approvedSet");
    const end = config.indexOf("export default defineConfig(");
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    const factory = new Function(
      "path",
      "fs",
      `${config.slice(start, end)}
       dependencyEnforcerPlugin.configResolved({ command: ${JSON.stringify(command)} });
       return dependencyEnforcerPlugin;`,
    );
    // The generated config runs in the Linux sandbox. Use POSIX path
    // semantics here even when the test suite itself runs on Windows.
    return factory(posixPath, await import("node:fs"));
  };

  const VITE_DEV_CLIENT = `/@fs${START_TOOLCHAIN.root}/node_modules/vite/dist/client/client.mjs`;

  it("serves Vite's own dev client so the Live Preview can run at all", async () => {
    const enforcer = await loadGeneratedEnforcer("serve");
    expect(enforcer.resolveId(VITE_DEV_CLIENT, "/workspace/index.html")).toBe(
      null,
    );
  });

  it("keeps refusing that same path during a build", async () => {
    const enforcer = await loadGeneratedEnforcer("build");
    expect(() =>
      enforcer.resolveId(VITE_DEV_CLIENT, "/workspace/index.html"),
    ).toThrow("UNAPPROVED_DEPENDENCY_PATH");
  });

  it("bounds what a dev server may read off disk to the workspace and the toolchain", async () => {
    // `/@fs/` is a dev-server URL, so the enforcer is the wrong layer to judge
    // it: the real question is which files Vite will read. Vite answers that
    // with server.fs, and left unset it guesses a root. The config states it.
    const mock = createMockSandbox();
    const runner = new CloudflareSandboxViteThemeBuildRunner({
      sandboxProvider: {
        getSandbox: async () => sandboxPackAware(mock.session, { text: true }),
      },
      sandboxBinding: {},
    });
    await runner.run(
      createInput([
        {
          path: "src/pages/index.tsx",
          content: "export default () => null;",
          isEntry: true,
        },
      ]),
    );
    const config = String(mock.writtenFiles.get("/workspace/vite.config.ts"));
    expect(config).toContain("strict: true");
    expect(config).toContain(
      `allow: ${JSON.stringify(THEME_PREVIEW_FS_ALLOW_ROOTS)}`,
    );
    expect(THEME_PREVIEW_FS_ALLOW_ROOTS).toEqual([
      "/workspace",
      `${START_TOOLCHAIN.root}/node_modules`,
    ]);
  });
});
