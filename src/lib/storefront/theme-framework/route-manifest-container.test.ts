// @vitest-environment node
/**
 * The route manifest through the real launch paths (design-route-manifest.md
 * correction C1): the workspace Morph plans, the module hook its Node process
 * is started with, the real Start plugin resolving its own config, and the
 * real generator the router plugin constructs.
 *
 * Each case starts a Node process the way its entry point does (`--import`
 * of the planned hook file, the workspace as the working directory) and has
 * Vite resolve the planned config, which is where the router plugin runs the
 * generator. What is asserted is that the record that process wrote is the
 * one Core accepts against its own config: the effective config Vite used is
 * the one Core judges with.
 */
import { localThemeToolchainModules, localThemeToolchainRoot } from "../compiler/local-theme-toolchain";
import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterAll, describe, expect, it, vi } from "vitest";
import {
  planThemeSandboxWorkspace,
  unplannedWorkspaceFiles,
} from "../compiler/theme-sandbox-workspace";
import { isRouteManifestRecordsPath } from "../compiler/theme-workspace-path";
import {
  isPreviewSyncSkippedPath,
  syncPreviewFiles,
} from "../service/preview-file-sync";
import { DEFAULT_APPROVED_DEPENDENCIES } from "../compiler/sandbox-vite-theme-build-runner.types";
import {
  judgeRouteRecordRead,
  parseRouteRecordRead,
  routeRecordReadCommand,
  startRouteRecordDifference,
  judgeStartRouteManifest,
  MANAGED_START_ROUTE_CONFIG,
  MANAGED_START_ROUTE_GENERATOR_VERSION,
  ROUTE_MANIFEST_HOOKS_PATH,
  ROUTE_MANIFEST_LOADER_PATH,
  ROUTE_MANIFEST_PREPASS_PATH,
  ROUTE_MANIFEST_RECORD_PATH,
  ROUTE_MANIFEST_RUNTIME_PATH,
  routeManifestNodeOption,
  routeManifestPrepassCommand,
  workspaceRouteSource,
} from "./route-manifest-container";
import { routeManifestInputDigest } from "./route-manifest";
import {
  asSandboxExecReturns,
  routeRecordFramePrinted,
  routeRecordKindAnswer,
  routeRecordTextAnswer,
} from "./route-manifest-record.test-support";

const run = promisify(execFile);

const route = (id: string, body = "null") =>
  `import { createFileRoute } from "@tanstack/react-router";\nexport const Route = createFileRoute("${id}")({ component: () => ${body} });\n`;
const THEME = [
  {
    path: "morph.theme.json",
    content: JSON.stringify({
      entry: "src/routes/index.tsx",
      router: { framework: "tanstack-start" },
    }),
  },
  {
    path: "src/router.tsx",
    content: `import { createRouter } from "@tanstack/react-router";\nimport { routeTree } from "./routeTree.gen";\nexport function getRouter() { return createRouter({ routeTree }); }\n`,
  },
  {
    path: "src/routes/__root.tsx",
    content: `import { createRootRoute, Outlet } from "@tanstack/react-router";\nexport const Route = createRootRoute({ component: () => <Outlet /> });\n`,
  },
  { path: "src/routes/index.tsx", content: route("/", "<h1>Home</h1>") },
  { path: "src/routes/shop.tsx", content: route("/shop", "<h1>Shop</h1>") },
  {
    path: "src/routes/products/$handle.tsx",
    content: route("/products/$handle"),
  },
];

const roots: string[] = [];
afterAll(() => {
  for (const root of roots) fs.rmSync(root, { recursive: true, force: true });
});

type Planned = Extract<
  ReturnType<typeof planThemeSandboxWorkspace>,
  { ok: true }
>;

/** The plan laid out on disk, with the toolchain linked as a transport links it. */
function layOut(
  mode: "build" | "preview-server",
  options: { previewRuntime?: "start" } = {},
): { root: string; plan: Planned } {
  const root = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), "morph-route-launch-")),
  );
  roots.push(root);
  const plan = planThemeSandboxWorkspace({
    files: THEME,
    entry: "src/routes/index.tsx",
    buildId: "route-manifest-launch",
    dependencies: {},
    approvedDependencies: new Set(DEFAULT_APPROVED_DEPENDENCIES),
    mode,
    hostWorkspaceRoot: root,
    toolchainRoot: localThemeToolchainRoot("tanstack-start"),
    ...(mode === "preview-server"
      ? { previewContent: { templates: {}, pages: {} } as never }
      : {}),
    ...options,
  });
  if (!plan.ok) throw new Error(plan.errorMessage);
  for (const file of plan.workspaceFiles) {
    if (!("content" in file)) continue;
    const target = path.join(root, file.path.slice("/workspace/".length));
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, file.content);
  }
  fs.symlinkSync(
    localThemeToolchainModules("tanstack-start"),
    path.join(root, "node_modules"),
    "dir",
  );
  return { root, plan };
}

/**
 * Vite resolving the planned config in a process started as the entry point
 * starts it. The router plugin runs the generator in `configResolved`, so
 * this is the generator run of a `vite build` or a `vite` dev server without
 * the bundling or the listening after it.
 */
async function resolveConfigAsLaunched(
  root: string,
  command: "build" | "serve",
  env: Record<string, string>,
  withHook = true,
): Promise<void> {
  const driver = path.join(root, ".route-manifest-launch.mjs");
  fs.writeFileSync(
    driver,
    `import { resolveConfig } from "vite";\nawait resolveConfig({ configFile: ${JSON.stringify(path.join(root, "vite.config.ts"))}, root: ${JSON.stringify(root)}, logLevel: "silent" }, ${JSON.stringify(command)});\nprocess.exit(0);\n`,
  );
  try {
    await run(process.execPath, [driver], {
      cwd: root,
      env: {
        PATH: process.env.PATH ?? "",
        HOME: process.env.HOME ?? "",
        ...env,
        NODE_OPTIONS: [
          "--unhandled-rejections=strict",
          ...(withHook ? [routeManifestNodeOption(root)] : []),
        ].join(" "),
      },
      timeout: 120_000,
    });
  } finally {
    fs.rmSync(driver);
  }
}

/** Every file of the workspace with its bytes; the linked toolchain is not its. */
function workspaceListing(root: string): Record<string, string> {
  const files: Record<string, string> = {};
  const walk = (directory: string) => {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const absolute = path.join(directory, entry.name);
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) walk(absolute);
      else
        files[path.relative(root, absolute)] = fs.readFileSync(
          absolute,
          "base64",
        );
    }
  };
  walk(root);
  return files;
}

const readRecord = (root: string) => {
  const file = path.join(root, ROUTE_MANIFEST_RECORD_PATH);
  return fs.existsSync(file) ? fs.readFileSync(file, "utf8") : null;
};

describe("the managed build's Vite process (cloudflare-sandbox-vite-theme-build-runner.ts)", () => {
  it("plans the hook, the loader, the runtime and the pre-pass into .morph/", () => {
    const { plan } = layOut("build");
    const paths = plan.workspaceFiles.map((file) => file.path);
    for (const file of [
      ROUTE_MANIFEST_HOOKS_PATH,
      ROUTE_MANIFEST_LOADER_PATH,
      ROUTE_MANIFEST_RUNTIME_PATH,
      ROUTE_MANIFEST_PREPASS_PATH,
    ]) {
      expect(paths, file).toContain(`/workspace/${file}`);
    }
  });

  it("records, through the real Start plugin, the manifest Core accepts with its own config; the pre-pass gives the same bytes and writes nothing", async () => {
    const { root, plan } = layOut("build");

    // The pre-pass first, as the runner runs it.
    const before = workspaceListing(root);
    const out = path.join(os.tmpdir(), `${path.basename(root)}-prepass.json`);
    roots.push(out);
    const [node, ...args] = routeManifestPrepassCommand(root, out).split(" ");
    expect(node).toBe("node");
    await run(process.execPath, args, {
      cwd: root,
      env: { PATH: process.env.PATH ?? "", NODE_ENV: "production" },
      timeout: 120_000,
    });
    expect(workspaceListing(root)).toEqual(before);
    const prepass = fs.readFileSync(out, "utf8");

    await resolveConfigAsLaunched(root, "build", {
      NODE_ENV: "production",
      MORPH_THEME_BUILD_TARGET: "runtime",
    });
    const recorded = readRecord(root);
    expect(recorded).toBe(prepass);

    const judged = judgeStartRouteManifest({
      text: recorded,
      files: workspaceRouteSource(plan.workspaceFiles),
    });
    expect(judged).toMatchObject({
      status: "ok",
      generatorVersion: MANAGED_START_ROUTE_GENERATOR_VERSION,
    });
    if (judged.status !== "ok") return;
    // The effective config the plugin handed its generator is Core's own.
    const manifest = JSON.parse(judged.manifestJson) as {
      config: unknown;
      generator: { version: string };
      pages: Array<{ path: string; routeId: string; dynamic: boolean }>;
    };
    expect(manifest.config).toEqual(MANAGED_START_ROUTE_CONFIG);
    expect(manifest.generator.version).toBe(
      MANAGED_START_ROUTE_GENERATOR_VERSION,
    );
    expect(manifest.pages).toEqual([
      { path: "/", routeId: "/", dynamic: false },
      {
        path: "/products/$handle",
        routeId: "/products/$handle",
        dynamic: true,
      },
      { path: "/shop", routeId: "/shop", dynamic: false },
    ]);
  }, 240_000);

  it("without the hook the same process records nothing", async () => {
    const { root } = layOut("build");
    await resolveConfigAsLaunched(
      root,
      "build",
      { NODE_ENV: "production", MORPH_THEME_BUILD_TARGET: "runtime" },
      false,
    );
    expect(readRecord(root)).toBeNull();
  }, 240_000);
});

describe("the container preview's dev server (cloudflare-sandbox-vite-preview-server.ts)", () => {
  it("records, through the real Start plugin, the manifest Core accepts for the files it laid out", async () => {
    const { root, plan } = layOut("preview-server", {
      previewRuntime: "start",
    });
    await resolveConfigAsLaunched(root, "serve", { NODE_ENV: "development" });
    const judged = judgeStartRouteManifest({
      text: readRecord(root),
      files: workspaceRouteSource(plan.workspaceFiles),
    });
    expect(judged).toMatchObject({ status: "ok" });
    if (judged.status !== "ok") return;
    expect(JSON.parse(judged.manifestJson).config).toEqual(
      MANAGED_START_ROUTE_CONFIG,
    );
    expect(judged.pages).toEqual(["/", "/shop"]);
  }, 240_000);

  it("plans no capture for the client-only preview, whose Vite runs no generator", () => {
    const { plan } = layOut("preview-server");
    expect(
      plan.workspaceFiles.some((file) => file.path.includes("route-manifest")),
    ).toBe(false);
  });
});

describe(".morph/records is Morph's: a Theme's file is never placed there", () => {
  const plan = (
    files: Array<{ path: string; content: string }>,
    mode: "build" | "preview-server",
    previewRuntime?: "start",
  ) => {
    const planned = planThemeSandboxWorkspace({
      files: [...THEME, ...files],
      entry: "src/routes/index.tsx",
      buildId: "route-manifest-reserved",
      dependencies: {},
      approvedDependencies: new Set(DEFAULT_APPROVED_DEPENDENCIES),
      mode,
      ...(mode === "preview-server"
        ? { previewContent: { templates: {}, pages: {} } as never }
        : {}),
      ...(previewRuntime ? { previewRuntime } : {}),
    });
    if (!planned.ok) throw new Error(planned.errorMessage);
    return planned;
  };

  it("leaves a Theme's own record, and anything else of its under .morph/records, out of every workspace", () => {
    for (const [mode, runtime] of [
      ["build", undefined],
      ["preview-server", "start"],
      ["preview-server", undefined],
    ] as const) {
      const planned = plan(
        [
          { path: ROUTE_MANIFEST_RECORD_PATH, content: "{}" },
          { path: ".morph/records/other.json", content: "{}" },
        ],
        mode,
        runtime,
      );
      expect(
        planned.workspaceFiles
          .map((file) => file.path)
          .filter((file) => file.startsWith("/workspace/.morph/records")),
      ).toEqual([]);
    }
    expect(
      plan(
        [{ path: ".morph/records", content: "a file" }],
        "build",
      ).workspaceFiles.map((file) => file.path),
    ).not.toContain("/workspace/.morph/records");
  });

  it("never writes the path in a sync: a saved file there is skipped, not written", async () => {
    for (const file of [
      ROUTE_MANIFEST_RECORD_PATH,
      ".morph/records",
      ".morph/records/other.json",
      ".morph\\records\\route-manifest.json",
    ]) {
      expect(isRouteManifestRecordsPath(file), file).toBe(true);
      expect(isPreviewSyncSkippedPath(file), file).toBe(true);
    }
    // Not the records directory. A sibling under `.morph/` is still never
    // synced: the whole `.morph/` area is reserved at both sync write
    // boundaries (Codex A-1 review P1, theme-workspace-path.ts).
    expect(isRouteManifestRecordsPath(".morph/recordsx/a.json")).toBe(false);
    expect(isPreviewSyncSkippedPath(".morph/recordsx/a.json")).toBe(true);
    expect(isRouteManifestRecordsPath("src/.morph/records/a.json")).toBe(false);
    expect(isPreviewSyncSkippedPath("src/.morph/records/a.json")).toBe(false);
    const write = vi.fn(async () => ({ changed: [], unchanged: [] }));
    const result = await syncPreviewFiles({
      files: [
        { path: ROUTE_MANIFEST_RECORD_PATH, content: "{}", baseVersion: 1 },
      ] as never,
      readSaved: async () => ({
        files: new Map([
          [ROUTE_MANIFEST_RECORD_PATH, { content: "{}", version: 1 }],
        ]) as never,
        generation: 1,
        sourceFiles: [{ path: ROUTE_MANIFEST_RECORD_PATH, content: "{}" }],
      }),
      prepare: (files) => files,
      isGenerated: isPreviewSyncSkippedPath,
      write,
    });
    expect(result).toMatchObject({
      ok: true,
      skipped: [ROUTE_MANIFEST_RECORD_PATH],
    });
    expect(write).toHaveBeenCalledWith([], 1);
  });

  it("keeps the record of a workspace that captures, and counts it unplanned (to be removed) in one that does not", () => {
    const listed = [
      {
        absolutePath: `/workspace/${ROUTE_MANIFEST_RECORD_PATH}`,
        type: "file",
      },
    ];
    expect(
      unplannedWorkspaceFiles(
        listed,
        plan([], "preview-server", "start").workspaceFiles,
      ),
    ).toEqual([]);
    // Switched to the client-only preview: no generator runs, and the record
    // an earlier start left is stale.
    expect(
      unplannedWorkspaceFiles(
        listed,
        plan([], "preview-server").workspaceFiles,
      ),
    ).toEqual([`/workspace/${ROUTE_MANIFEST_RECORD_PATH}`]);
  });
});

describe("the bounded record read, run by a real shell", () => {
  const directory = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), "morph-route-record-")),
  );
  roots.push(directory);
  /** The command as a sandbox runs it: by a shell, with `node` on its PATH. */
  const answerAt = async (file: string) => {
    const started = Date.now();
    const answer = await run("sh", ["-c", routeRecordReadCommand(file)], {
      maxBuffer: 8 * 1024 * 1024,
      timeout: 20_000,
      env: {
        PATH: `${path.dirname(process.execPath)}:${process.env.PATH ?? ""}`,
      },
    }).then(
      ({ stdout }) => ({ stdout, exitCode: 0 }),
      (error: { stdout?: string; code?: number }) => ({
        stdout: error.stdout ?? "",
        exitCode: typeof error.code === "number" ? error.code : -1,
      }),
    );
    return {
      ...answer,
      read: parseRouteRecordRead(answer),
      ms: Date.now() - started,
    };
  };
  const readAt = answerAt;

  it("reads a regular file whole, byte for byte, and exits 0 only then", async () => {
    const file = path.join(directory, "record.json");
    const text = JSON.stringify({ page: "/café", quote: "it's" });
    fs.writeFileSync(file, text);
    const whole = await readAt(file);
    expect(whole.read).toEqual({ kind: "text", text });
    expect(whole.exitCode).toBe(0);
    expect(whole.stdout).toBe(
      routeRecordFramePrinted("text", new TextEncoder().encode(text)),
    );
    // What the Sandbox SDK's exec returns of that same output is the answer
    // the Host actually parses: the final newline is not there.
    expect(asSandboxExecReturns(whole.stdout)).toBe(
      routeRecordTextAnswer(text).stdout,
    );
    expect(routeRecordTextAnswer(text).stdout.endsWith("\n")).toBe(false);
    expect(
      parseRouteRecordRead({
        stdout: asSandboxExecReturns(whole.stdout),
        exitCode: 0,
      }),
    ).toEqual({ kind: "text", text });
    fs.writeFileSync(file, "");
    expect((await readAt(file)).read).toEqual({ kind: "text", text: "" });
  });

  it("names what is not a regular file, and nothing as absent but an absence", async () => {
    const none = await readAt(path.join(directory, "none.json"));
    expect(none.read).toEqual({ kind: "absent" });
    expect(none.exitCode).not.toBe(0);
    fs.writeFileSync(path.join(directory, "plain"), "x");
    expect(
      (await readAt(path.join(directory, "plain", "record.json"))).read,
    ).toEqual({ kind: "absent" });
    expect((await readAt(directory)).read).toEqual({ kind: "not-regular" });

    const huge = path.join(directory, "huge");
    fs.writeFileSync(huge, "x".repeat(2 * 1024 * 1024));
    const link = path.join(directory, "link.json");
    fs.symlinkSync(huge, link);
    const linked = await readAt(link);
    expect(linked.read).toEqual({ kind: "symlink" });
    expect(linked.stdout.length).toBeLessThan(96);
    const dangling = path.join(directory, "dangling.json");
    fs.symlinkSync(path.join(directory, "nowhere"), dangling);
    expect((await readAt(dangling)).read).toEqual({ kind: "symlink" });

    const fifo = path.join(directory, "fifo.json");
    await run("mkfifo", [fifo]);
    const special = await readAt(fifo);
    expect(special.read).toEqual({ kind: "not-regular" });
    // Opened without blocking and judged on the descriptor: a FIFO with no
    // writer blocks an ordinary reader.
    expect(special.ms).toBeLessThan(5_000);
  });

  it("never hands back more than the cap, whatever the file's size", async () => {
    const file = path.join(directory, "large.json");
    fs.writeFileSync(file, "x".repeat(4 * 1024 * 1024));
    const large = await readAt(file);
    expect(large.read).toEqual({ kind: "too-large" });
    expect(large.stdout.length).toBeLessThan(96);
    fs.writeFileSync(file, "x".repeat(256 * 1024));
    expect((await readAt(file)).read).toMatchObject({ kind: "text" });
    fs.writeFileSync(file, "x".repeat(256 * 1024 + 1));
    expect((await readAt(file)).read).toEqual({ kind: "too-large" });
  });

  it("a file it may not read is a failed read with a non-zero exit, never an empty record", async () => {
    const file = path.join(directory, "locked.json");
    fs.writeFileSync(file, "{}");
    fs.chmodSync(file, 0o000);
    const locked = await readAt(file);
    fs.chmodSync(file, 0o600);
    // Root reads through the mode: then it is simply the record.
    if (process.getuid?.() === 0) {
      expect(locked.read).toEqual({ kind: "text", text: "{}" });
    } else {
      expect(locked.read).toEqual({ kind: "failed" });
      expect(locked.exitCode).not.toBe(0);
    }
  });

  it("opens the path once: a record replaced by a symlink or removed after that is still the file that was opened, or a failed read", () => {
    // One descriptor decides and is read, so there is no second lookup of
    // the path for a swap to land in. What remains is the read itself
    // failing, which the script answers as a failure and never as text.
    const command = routeRecordReadCommand("/workspace/record.json");
    expect(command.startsWith("node -e '")).toBe(true);
    expect(command.endsWith(" '/workspace/record.json'")).toBe(true);
    expect(command.match(/openSync/g)).toHaveLength(1);
    expect(command).toContain("O_NOFOLLOW");
    expect(command).toContain("O_NONBLOCK");
    expect(command).toContain("fstatSync");
    expect(command).not.toMatch(/\bhead\b|\bbase64 \||\[ -[Lfe] /);
  });

  it("reads the answer as the sandbox's exec returns it, with or without the last line's newline, for every kind", () => {
    const bytes = new TextEncoder().encode('{"schema":"x"}');
    const printed = routeRecordFramePrinted("text", bytes);
    for (const stdout of [printed, asSandboxExecReturns(printed)]) {
      expect(parseRouteRecordRead({ stdout, exitCode: 0 })).toEqual({
        kind: "text",
        text: '{"schema":"x"}',
      });
    }
    // An empty record: its empty base64 line is a line like any other.
    expect(
      parseRouteRecordRead({
        stdout: asSandboxExecReturns(
          routeRecordFramePrinted("text", new Uint8Array()),
        ),
        exitCode: 0,
      }),
    ).toEqual({ kind: "text", text: "" });
    for (const kind of [
      "absent",
      "symlink",
      "not-regular",
      "too-large",
    ] as const) {
      const printedKind = routeRecordFramePrinted(kind, new Uint8Array());
      for (const stdout of [printedKind, asSandboxExecReturns(printedKind)]) {
        expect(parseRouteRecordRead({ stdout, exitCode: 3 }), kind).toEqual({
          kind,
        });
      }
    }
    // Only that one newline is optional: the marker itself is not.
    expect(
      parseRouteRecordRead({
        stdout: asSandboxExecReturns(printed).slice(0, -1),
        exitCode: 0,
      }),
    ).toEqual({ kind: "failed" });
    expect(
      parseRouteRecordRead({ stdout: `${printed}\n`, exitCode: 0 }),
    ).toEqual({ kind: "failed" });
  });

  it("accepts text only from a complete answer: the marker, the stated length and exit 0", () => {
    const whole = routeRecordTextAnswer('{"schema":"x"}');
    expect(parseRouteRecordRead(whole)).toEqual({
      kind: "text",
      text: '{"schema":"x"}',
    });
    const failed: Array<[string, { stdout: string; exitCode: number }]> = [
      ["a non-zero exit", { ...whole, exitCode: 4 }],
      [
        "a non-zero exit, partial",
        { stdout: whole.stdout.slice(0, 40), exitCode: 4 },
      ],
      ["cut off", { stdout: whole.stdout.slice(0, -10), exitCode: 0 }],
      [
        "no end marker",
        {
          stdout: whole.stdout.replace("\nmorph-route-record-end", ""),
          exitCode: 0,
        },
      ],
      [
        "a shorter body than stated",
        {
          stdout: whole.stdout.replace(/text \d+/, "text 99"),
          exitCode: 0,
        },
      ],
      [
        "a longer body than stated",
        { stdout: whole.stdout.replace(/text \d+/, "text 3"), exitCode: 0 },
      ],
      ["empty", { stdout: "", exitCode: 0 }],
      ["the old pipeline's empty body", { stdout: "file\n\n", exitCode: 0 }],
      ["other output", { stdout: "vite build complete", exitCode: 0 }],
      [
        "an unknown kind",
        {
          stdout: "morph-route-record weird 0\n\nmorph-route-record-end\n",
          exitCode: 3,
        },
      ],
      ["text after the marker", { stdout: `${whole.stdout}more`, exitCode: 0 }],
      // A kind that is no record must come with the script's own exit.
      [
        "absent with exit 0",
        { ...routeRecordKindAnswer("absent"), exitCode: 0 },
      ],
      ["text claimed with the refusal exit", { ...whole, exitCode: 3 }],
    ];
    for (const [name, answer] of failed) {
      expect(parseRouteRecordRead(answer), name).toEqual({ kind: "failed" });
    }
    for (const kind of [
      "absent",
      "symlink",
      "not-regular",
      "too-large",
    ] as const) {
      expect(parseRouteRecordRead(routeRecordKindAnswer(kind))).toEqual({
        kind,
      });
    }
  });

  it("refuses to build a command for a path it would have to quote around", () => {
    expect(() => routeRecordReadCommand("/workspace/it's")).toThrow();
    expect(() => routeRecordReadCommand("relative/path")).toThrow();
  });

  it("judges a symlink or a special file as a refusal with its own code", () => {
    expect(judgeRouteRecordRead({ kind: "symlink" }, [])).toMatchObject({
      status: "refused",
      code: "ROUTE_MANIFEST_RECORD_SYMLINK",
    });
    expect(judgeRouteRecordRead({ kind: "not-regular" }, [])).toMatchObject({
      status: "refused",
      code: "ROUTE_MANIFEST_RECORD_NOT_REGULAR",
    });
  });
});

describe("judgeStartRouteManifest: Core's own config, version and files", () => {
  const files = THEME.filter((file) => file.path.startsWith("src/"));
  const digest = routeManifestInputDigest({
    framework: "tanstack-start",
    generatorVersion: MANAGED_START_ROUTE_GENERATOR_VERSION,
    config: MANAGED_START_ROUTE_CONFIG,
    files,
  });
  const manifest = (overrides: Record<string, unknown> = {}) =>
    JSON.stringify({
      schema: "morph.route-manifest/1",
      framework: "tanstack-start",
      generator: {
        name: "@tanstack/router-generator",
        version: MANAGED_START_ROUTE_GENERATOR_VERSION,
      },
      config: MANAGED_START_ROUTE_CONFIG,
      inputDigest: digest,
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

  it("accepts a manifest for exactly these files", () => {
    expect(judgeStartRouteManifest({ text: manifest(), files })).toEqual({
      status: "ok",
      framework: "tanstack-start",
      inputDigest: digest,
      generatorVersion: MANAGED_START_ROUTE_GENERATOR_VERSION,
      manifestJson: manifest(),
      pages: ["/"],
    });
  });

  it("has no record to judge", () => {
    expect(judgeStartRouteManifest({ text: null, files })).toEqual({
      status: "refused",
      code: "ROUTE_MANIFEST_MISSING",
      reason: expect.any(String),
    });
  });

  it("refuses a manifest that carries Core's digest and declares its own routes directory", () => {
    const moved = files.map((file) => ({
      ...file,
      path: file.path.replace("src/routes/", "src/elsewhere/"),
    }));
    expect(
      judgeStartRouteManifest({
        text: manifest({
          config: {
            ...MANAGED_START_ROUTE_CONFIG,
            routesDirectory: "src/elsewhere",
          },
        }),
        files: [...files, ...moved],
      }),
    ).toMatchObject({ status: "refused", code: "ROUTE_MANIFEST_INVALID" });
  });

  it("refuses a manifest recorded for other route file contents", () => {
    expect(
      judgeStartRouteManifest({
        text: manifest(),
        files: files.map((file) =>
          file.path === "src/routes/shop.tsx"
            ? { ...file, content: "export const nothing = 1;\n" }
            : file,
        ),
      }),
    ).toMatchObject({ status: "refused", code: "ROUTE_MANIFEST_STALE" });
  });

  it("refuses a generator version other than the toolchain's own record", () => {
    expect(
      judgeStartRouteManifest({
        text: manifest({
          generator: {
            name: "@tanstack/router-generator",
            version: "1.167.40",
          },
        }),
        files,
      }),
    ).toMatchObject({
      status: "refused",
      code: "ROUTE_MANIFEST_UNSUPPORTED_GENERATOR",
    });
  });

  it("has no key for a source with a `__virtual` route config or a binary route file", () => {
    expect(
      judgeStartRouteManifest({
        text: manifest(),
        files: [...files, { path: "src/routes/__virtual.ts", content: "" }],
      }),
    ).toMatchObject({
      status: "refused",
      code: "ROUTE_MANIFEST_VIRTUAL_ROUTES",
    });
    expect(
      judgeStartRouteManifest({
        text: manifest(),
        files: [...files, { path: "src/routes/hero.png", binary: {} }],
      }),
    ).toMatchObject({ status: "unavailable" });
  });

  it("judges what a bounded read gave: a refusal for an oversized record, a skip for a read that failed or timed out", () => {
    expect(
      judgeRouteRecordRead({ kind: "text", text: manifest() }, files),
    ).toMatchObject({ status: "ok" });
    expect(judgeRouteRecordRead({ kind: "absent" }, files)).toMatchObject({
      status: "refused",
      code: "ROUTE_MANIFEST_MISSING",
    });
    expect(judgeRouteRecordRead({ kind: "too-large" }, files)).toMatchObject({
      status: "refused",
      code: "ROUTE_MANIFEST_INVALID",
    });
    expect(judgeRouteRecordRead({ kind: "timeout" }, files)).toEqual({
      status: "unavailable",
      reason: "record-read-timeout",
    });
    expect(judgeRouteRecordRead({ kind: "failed" }, files)).toEqual({
      status: "unavailable",
      reason: "record-read-failed",
    });
  });

  it("reads the planned workspace's files by their workspace-relative paths", () => {
    expect(
      workspaceRouteSource([
        { path: "/workspace/src/routes/index.tsx", content: "a" },
        {
          path: "/workspace/src/logo.png",
          binary: { digest: "d", sizeBytes: 1 },
        },
      ]),
    ).toEqual([
      { path: "src/routes/index.tsx", content: "a" },
      { path: "src/logo.png", binary: true },
    ]);
  });
});

describe("startRouteRecordDifference: how a pre-pass record and a build's differ", () => {
  const record = (overrides: Record<string, unknown> = {}) =>
    JSON.stringify({
      generator: { name: "@tanstack/router-generator", version: "1.169.0" },
      config: MANAGED_START_ROUTE_CONFIG,
      inputDigest: "a".repeat(64),
      pages: [{ path: "/", routeId: "/", dynamic: false }],
      ...overrides,
    });

  it("names a Theme's own generator config before anything else, whatever order its keys are in", () => {
    const own = { ...MANAGED_START_ROUTE_CONFIG, routeFileIgnorePrefix: "_" };
    expect(
      startRouteRecordDifference(
        record(),
        record({ config: own, inputDigest: "b".repeat(64) }),
      ),
    ).toBe("config");
    // The same config with its keys in another order is the same config.
    const reordered = Object.fromEntries(
      Object.entries(MANAGED_START_ROUTE_CONFIG).reverse(),
    );
    expect(
      startRouteRecordDifference(
        record(),
        record({ config: reordered, inputDigest: "b".repeat(64) }),
      ),
    ).toBe("inputs");
  });

  it("is `inputs` only for the same config and generator with another digest of the route files", () => {
    expect(
      startRouteRecordDifference(record(), record({ inputDigest: "b".repeat(64) })),
    ).toBe("inputs");
    expect(
      startRouteRecordDifference(
        record(),
        record({
          generator: { name: "@tanstack/router-generator", version: "1.170.0" },
          inputDigest: "b".repeat(64),
        }),
      ),
    ).toBe("generator");
    expect(startRouteRecordDifference(record(), record({ pages: [] }))).toBe(
      "routes",
    );
    expect(
      startRouteRecordDifference(record(), record({ inputDigest: 7 })),
    ).toBe("routes");
  });

  it("compares nothing with a record that is no manifest with a config", () => {
    for (const other of ["", "not json", "null", "[]", "7", '{"config":null}', '{"config":[]}']) {
      expect(startRouteRecordDifference(record(), other), other).toBe(
        "uncomparable",
      );
      expect(startRouteRecordDifference(other, record()), other).toBe(
        "uncomparable",
      );
    }
  });
});
