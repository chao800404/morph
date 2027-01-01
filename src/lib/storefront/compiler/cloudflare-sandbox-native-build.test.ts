// @vitest-environment node
// Node, not jsdom: jsdom's TextEncoder makes a Uint8Array of another realm,
// which the runner's byte reader (`instanceof Uint8Array`) does not take.
import { sandboxPackAware } from "./sandbox-file-sink.test-support";
import { sandboxListingAnswerForTest } from "./theme-build-outputs.test-support";
import { NATIVE_PROOF_VERSION } from "../theme-framework/native-start-proof";
import { describe, expect, it, vi } from "vitest";
import { TAILWIND_VERSION } from "./tailwind-builtin-stylesheets";
import { withThemeStartBuildIdentity,
  withThemeManagedStartBuildIdentity } from "./theme-morph-sdk";
import { START_TOOLCHAIN, answerToolchainCommand } from "./sandbox-toolchain.test-support";

vi.mock("cloudflare:workers", () => ({ env: {} }));

import {
  CloudflareSandboxViteThemeBuildRunner,
  type CloudflareSandboxSession,
} from "./cloudflare-sandbox-vite-theme-build-runner";
import { NATIVE_START_COMPILER_ID } from "./theme-build-materializer";
import type { ThemeBuildRunnerInput } from "./theme-build-runner.types";
import { THEME_START_TOOLCHAIN } from "./theme-start-toolchain";
import { nativeStartProofRecordsForTest } from "../theme-framework/native-start-proof.test-support";
import {
  MANAGED_START_ROUTE_CONFIG,
  MANAGED_START_ROUTE_GENERATOR_VERSION,
  ROUTE_MANIFEST_HOOKS_PATH,
  ROUTE_MANIFEST_PREPASS_PATH,
  ROUTE_MANIFEST_RECORD_PATH,
  routeRecordReadCommand,
} from "../theme-framework/route-manifest-container";
import {
  routeManifestInputDigest,
  type StartRouteManifestConfig,
} from "../theme-framework/route-manifest";
import { routeRecordAnswerFor } from "../theme-framework/route-manifest-record.test-support";

/**
 * The Sandbox runner's native build against a stand-in container: what it
 * writes, the command and environment it runs, and how it turns what the
 * build left into the native artifact. The real build of the same plan is
 * native-start-runner.test.ts (local runner); the real container run is the
 * publish acceptance.
 */
const OWN_VITE = `import { defineConfig } from "vite";
import { cloudflare } from "@cloudflare/vite-plugin";
export default defineConfig({ plugins: [cloudflare({ viteEnvironment: { name: "ssr" } })] });
`;
const OWN_WRANGLER = `{ "name": "native", "compatibility_date": "2025-09-02", "main": "@tanstack/react-start/server-entry" }`;

const input = (): ThemeBuildRunnerInput =>
  ({
    buildId: "native-sandbox",
    storefrontId: "store",
    themeId: "theme",
    sourceRevisionId: "source",
    revisionNumber: 1,
    entry: "src/index.tsx",
    inputHash: "c".repeat(64),
    compilerId: NATIVE_START_COMPILER_ID,
    compilerVersion: `${withThemeStartBuildIdentity(
      THEME_START_TOOLCHAIN.reactStart,
    )}.${NATIVE_PROOF_VERSION}`,
    toolchainId: START_TOOLCHAIN.id,
    buildMode: "native",
    files: [
      { path: "src/index.tsx", content: "export default () => null;\n" },
      { path: "vite.config.ts", content: OWN_VITE },
      { path: "wrangler.jsonc", content: OWN_WRANGLER },
    ],
  }) as ThemeBuildRunnerInput;

/** A root and a home route, enough for the route registry. */
const ROUTES = [
  {
    path: "src/routes/__root.tsx",
    content: `import { Outlet, createRootRoute } from "@tanstack/react-router";
export const Route = createRootRoute({ component: () => <Outlet /> });
`,
  },
  {
    path: "src/routes/index.tsx",
    content: `import { createFileRoute } from "@tanstack/react-router";
export const Route = createFileRoute("/")({ component: () => <h1>Home</h1> });
`,
  },
];

/** A sealed snapshot whose home page carries `sealed-sentinel`. */
const SNAPSHOT = {
  publicationId: "pub",
  storefrontId: "store",
  themeId: "theme",
  documents: [
    {
      item: {
        id: "item",
        publicationId: "pub",
        itemType: "template",
        contentId: "home",
        revisionId: "revision",
        metadata: { templateType: "index" },
      },
      document: {
        version: 1,
        sections: [
          {
            id: "hero",
            type: "hero",
            enabled: true,
            props: { title: "sealed-sentinel" },
          },
        ],
      },
    },
  ],
} as unknown as ThemeBuildRunnerInput["contentSnapshot"];

/** What the Cloudflare plugin leaves after a build, by workspace path. */
const BUILT: Record<string, string> = {
  ".wrangler/deploy/config.json": JSON.stringify({
    configPath: "../../dist/server/wrangler.json",
  }),
  // The pinned plugin always writes the author's compatibility date, which
  // the Wrangler key contract requires.
  "dist/server/wrangler.json": JSON.stringify({
    name: "native",
    main: "index.js",
    compatibility_date: "2025-09-02",
    assets: { directory: "../client" },
  }),
  "dist/server/index.js":
    "export default { fetch() { return new Response('ok'); } };",
  "dist/client/assets/app.css": "body{}",
};

const ROUTE_RECORD = `/workspace/${ROUTE_MANIFEST_RECORD_PATH}`;

/**
 * A Start manifest for route files, as the capture runtime writes one: under
 * the generator config it ran with, with the digest of those files under it.
 */
const manifestOf = (
  overrides: {
    config?: Partial<StartRouteManifestConfig>;
    routes?: ReadonlyArray<{ path: string; content: string }>;
    pages?: unknown[];
  } = {},
) => {
  const config = { ...MANAGED_START_ROUTE_CONFIG, ...overrides.config };
  return JSON.stringify({
    schema: "morph.route-manifest/1",
    framework: "tanstack-start",
    generator: {
      name: "@tanstack/router-generator",
      version: MANAGED_START_ROUTE_GENERATOR_VERSION,
    },
    config,
    inputDigest: routeManifestInputDigest({
      framework: "tanstack-start",
      generatorVersion: MANAGED_START_ROUTE_GENERATOR_VERSION,
      config,
      files: [...(overrides.routes ?? ROUTES)],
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
    pages: overrides.pages ?? [{ path: "/", routeId: "/", dynamic: false }],
  });
};

function fakeSandbox(
  options: {
    buildFails?: boolean;
    extraBytes?: number;
    refusedReads?: string;
    /** Only the first build leaves `refusedReads`, as one given content would not. */
    refusedOnFirstBuildOnly?: boolean;
    /** The build leaves no SDK resolution record (a plugin stopped Morph's). */
    noRecords?: boolean;
    /**
     * The two route manifest records: what the pre-pass wrote (null when it
     * refused the source) and what the build's wrapped generator recorded
     * (null for nothing). Without it the container answers neither read.
     */
    routes?: { prepass: string | null; recorded: string | null };
  } = {},
) {
  let builds = 0;
  let prepassOut = "";
  const files = new Map<string, string>();
  const commands: Array<{
    command: string;
    cwd?: string;
    env?: Record<string, string>;
  }> = [];
  const session: CloudflareSandboxSession = {
    writeFile: vi.fn(async (path: string, content: string) => {
      files.set(path, content);
    }),
    mkdir: vi.fn(async () => {}),
    readFile: vi.fn(async (path: string) => ({
      content: new TextEncoder().encode(files.get(path) ?? ""),
    })) as never,
    exec: vi.fn(
      async (
        command: string,
        opts?: { cwd?: string; env?: Record<string, string> },
      ) => {
        // The image's answer to the toolchain check, before the build's own.
        const toolchainAnswer = answerToolchainCommand(command);
        if (toolchainAnswer) return toolchainAnswer;
        commands.push({ command, cwd: opts?.cwd, env: opts?.env });
        if (options.routes) {
          const prepass = /route-manifest\.mjs --out (\S+)$/.exec(command);
          if (prepass) {
            prepassOut = prepass[1]!;
            return options.routes.prepass === null
              ? {
                  exitCode: 3,
                  success: false,
                  stdout: "",
                  stderr: "ROUTE_MANIFEST_VIRTUAL_ROUTES",
                }
              : { exitCode: 0, success: true, stdout: "", stderr: "" };
          }
          for (const [file, text] of [
            [ROUTE_RECORD, options.routes.recorded],
            [prepassOut, options.routes.prepass],
          ] as const) {
            if (file && command === routeRecordReadCommand(file)) {
              const answered = routeRecordAnswerFor(text);
              return {
                exitCode: answered.exitCode,
                success: answered.exitCode === 0,
                stdout: answered.stdout,
                stderr: "",
              };
            }
          }
        }
        if (command.includes("vite") && command.includes(" build")) {
          if (options.buildFails) {
            return {
              exitCode: 1,
              stdout: "",
              stderr: '✘ [ERROR] Could not resolve "./missing"',
            };
          }
          for (const [path, content] of Object.entries(BUILT)) {
            files.set(`/workspace/${path}`, content);
          }
          // What Morph's resolution plugin writes for a build importing no
          // SDK, under the nonce the plan gave the wrapper.
          if (!options.noRecords) {
            for (const [path, content] of Object.entries(
              nativeStartProofRecordsForTest(
                files.get("/workspace/.morph/vite.config.ts") ?? "",
                BUILT,
              ),
            )) {
              files.set(`/workspace/${path}`, content);
            }
          }
          builds += 1;
          if (
            options.refusedReads !== undefined &&
            (!options.refusedOnFirstBuildOnly || builds === 1)
          ) {
            files.set(
              "/workspace/.morph/prerender-refused-reads.ndjson",
              options.refusedReads,
            );
          }
          return { exitCode: 0, stdout: "", stderr: "" };
        }
        if (command.startsWith("find /workspace -mindepth 1 -maxdepth 1")) {
          // Clearing the workspace between passes: all but the toolchain link.
          for (const path of [...files.keys()]) {
            if (!path.startsWith("/workspace/node_modules/")) files.delete(path);
          }
          return { exitCode: 0, stdout: "", stderr: "" };
        }
        if (command.startsWith("find /workspace")) {
          const stdout = sandboxListingAnswerForTest(
            [...files].filter(
              ([path]) => !path.startsWith("/workspace/node_modules/"),
            ),
            {
              size: (path, size) =>
                size +
                (path.endsWith("index.js") ? (options.extraBytes ?? 0) : 0),
            },
          );
          return { exitCode: 0, stdout, stderr: "" };
        }
        return { exitCode: 0, stdout: "", stderr: "" };
      },
    ) as never,
    destroy: vi.fn(async () => {}),
  };
  const runner = new CloudflareSandboxViteThemeBuildRunner({
    sandboxProvider: { getSandbox: async () => sandboxPackAware(session, { text: true }) },
  });
  return { runner, files, commands };
}

describe("the Sandbox runner's native build", () => {
  it("lays out the project's own config with Morph's wrapper and copy, and nothing else of Morph's", async () => {
    const { runner, files } = fakeSandbox();
    await runner.run(input());
    expect(files.get("/workspace/vite.config.ts")).toBe(OWN_VITE);
    expect(files.get("/workspace/wrangler.jsonc")).toBe(OWN_WRANGLER);
    expect(files.get("/workspace/.morph/vite.config.ts")).toContain(
      'import themeConfig from "../vite.config.ts";',
    );
    expect(files.has("/workspace/.morph/wrangler.json")).toBe(true);
    // No platform-generated entry or config of the platform build.
    expect(files.has("/workspace/__entry.tsx")).toBe(false);
  });

  it("builds with the image's pinned Vite through the wrapper, in the workspace, with no Morph secret", async () => {
    const { runner, commands } = fakeSandbox();
    await runner.run(input());
    const build = commands.find((entry) => entry.command.includes(" build"));
    expect(build?.command).toBe(
      `${START_TOOLCHAIN.root}/node_modules/.bin/vite build --config .morph/vite.config.ts --logLevel error`,
    );
    expect(build?.cwd).toBe("/workspace");
    expect(Object.keys(build?.env ?? {}).sort()).toEqual([
      "CLOUDFLARE_CF_FETCH_ENABLED",
      "CLOUDFLARE_VITE_WRANGLER_CONFIG_PATH",
      "NODE_ENV",
      "NODE_OPTIONS",
      "WRANGLER_HIDE_BANNER",
      "WRANGLER_SEND_METRICS",
    ]);
    // The runner's own option and the plan's module hook, neither replacing
    // the other; then the route manifest's capture hook, by absolute path.
    expect(build?.env?.NODE_OPTIONS).toBe(
      `--unhandled-rejections=strict --import=./.morph/native-build-hooks.mjs --import=/workspace/${ROUTE_MANIFEST_HOOKS_PATH}`,
    );
  });

  it("returns the native artifact and manifest from what the build left", async () => {
    const { runner } = fakeSandbox();
    const result = await runner.run(input());
    if (!result.success) {
      throw new Error(
        `${result.diagnosticsJson?.stage}: ${result.errorMessage} ${JSON.stringify(result.logs?.slice(-3))}`,
      );
    }
    expect(result.artifacts.map((file) => file.path).sort()).toEqual([
      "runtime/client/assets/app.css",
      "runtime/server/index.js",
      "runtime/server/wrangler.json",
    ]);
    expect(result.manifestJson.artifactEntry).toBe("runtime/server/index.js");
    expect(result.manifestJson.metadata).toMatchObject({ build: "native" });
    // The proof the collector checked against what the build left, under
    // this pass's nonce.
    expect(result.manifestJson.metadata?.nativeProof).toMatchObject({
      version: NATIVE_PROOF_VERSION,
      sdk: {
        environments: [
          { name: "client", output: "client" },
          { name: "ssr", output: "server" },
        ],
      },
      html: [],
    });
  });

  it("refuses an artifact whose build left no SDK resolution record", async () => {
    const { runner } = fakeSandbox({ noRecords: true });
    const result = await runner.run(input());
    expect(result).toMatchObject({
      success: false,
      diagnosticsJson: { stage: "output-collection" },
      errorMessage: expect.stringContaining(
        "NATIVE_PROOF_SDK_RESOLUTION: the build wrote no SDK resolution record",
      ),
    });
  });

  it("reports the build's own error when it fails", async () => {
    const { runner } = fakeSandbox({ buildFails: true });
    const result = await runner.run(input());
    expect(result).toMatchObject({
      success: false,
      errorMessage: expect.stringContaining(
        'NATIVE_BUILD_FAILED: ✘ [ERROR] Could not resolve "./missing"',
      ),
    });
  });

  it("fails a build whose prerender read content it could not answer", async () => {
    // What the wrapper's content plugin leaves when a prerendered page read
    // Morph content the build has not sealed: Start itself reports success.
    const { runner } = fakeSandbox({
      refusedReads: [
        '{"path":"/landing","reason":"NATIVE_PRERENDER_NO_CONTENT_SNAPSHOT: this build has no sealed content"}',
        '{"path":"/landing","reason":"NATIVE_PRERENDER_NO_CONTENT_SNAPSHOT: this build has no sealed content"}',
        "",
      ].join("\n"),
    });
    const result = await runner.run(input());
    expect(result).toMatchObject({
      success: false,
      diagnosticsJson: { stage: "prerender-content" },
      errorMessage: expect.stringContaining(
        "NATIVE_PRERENDER_CONTENT_UNAVAILABLE: prerendering read Morph content this build has not sealed: /landing (NATIVE_PRERENDER_NO_CONTENT_SNAPSHOT",
      ),
    });
  });

  it("records an artifact independent when its build, given no content, succeeds", async () => {
    const { runner, files } = fakeSandbox();
    const result = await runner.run({
      ...input(),
      contentSnapshot: SNAPSHOT,
    });
    expect(result).toMatchObject({
      success: true,
      contentDependency: "independent",
    });
    // The one pass it took held none of the sealed content.
    expect(files.get("/workspace/.morph-prerender-content.json")).not.toContain(
      "sealed-sentinel",
    );
  });

  it("builds again, from a cleared workspace, with the content its prerender read", async () => {
    const { runner, files, commands } = fakeSandbox({
      refusedReads:
        '{"path":"/","reason":"NATIVE_PRERENDER_NO_CONTENT_SNAPSHOT: this build has no sealed content"}\n',
      refusedOnFirstBuildOnly: true,
    });
    const result = await runner.run({
      ...input(),
      // Routes, so the sealed content is resolved per page.
      files: [...input().files, ...ROUTES],
      contentSnapshot: SNAPSHOT,
    });
    expect(result).toMatchObject({
      success: true,
      contentDependency: "dependent",
    });
    const builds = commands.filter((entry) => entry.command.includes(" build"));
    expect(builds).toHaveLength(2);
    // Cleared between the passes, keeping only the toolchain link, and the
    // first pass's record did not survive into the second.
    const clear = commands.findIndex((entry) =>
      entry.command.startsWith("find /workspace -mindepth 1 -maxdepth 1"),
    );
    expect(clear).toBeGreaterThan(
      commands.findIndex((entry) => entry.command.includes(" build")),
    );
    expect(commands[clear]!.command).toContain("! -name node_modules");
    expect(files.has("/workspace/.morph/prerender-refused-reads.ndjson")).toBe(
      false,
    );
    // The second pass was the one given the sealed content.
    expect(files.get("/workspace/.morph-prerender-content.json")).toContain(
      "sealed-sentinel",
    );
  });

  it("refuses a workspace it would have to read past its limits", async () => {
    const { runner } = fakeSandbox({ extraBytes: 100 * 1024 * 1024 });
    const result = await runner.run(input());
    expect(result).toMatchObject({
      success: false,
      diagnosticsJson: { stage: "output-limits" },
    });
  });

  describe("the route manifest of a native Start build (design-route-manifest.md C1)", () => {
    const withRoutes = (): ThemeBuildRunnerInput => ({
      ...input(),
      files: [...input().files, ...ROUTES],
    });
    const nativeBuild = async (routes: {
      prepass: string | null;
      recorded: string | null;
    }) => {
      const sandbox = fakeSandbox({ routes });
      return { ...sandbox, result: await sandbox.runner.run(withRoutes()) };
    };
    type Built = Awaited<ReturnType<typeof nativeBuild>>["result"];
    const failure = (result: Built) =>
      result.success
        ? ""
        : `${result.diagnosticsJson?.stage}: ${result.errorMessage}`;

    /** The build succeeded with no manifest, and its log names why by code. */
    const expectBuiltWithout = (result: Built, code: string) => {
      expect(result.success, failure(result)).toBe(true);
      if (!result.success) return;
      expect(result.routeManifest ?? null).toBeNull();
      const lines = (result.logs ?? []).map((line) => line.message);
      expect(
        lines.filter((line) => line.includes("Route manifest not stored")),
      ).toEqual([`Route manifest not stored for this build: ${code}`]);
      expect(lines.join("\n")).not.toContain("ROUTE_MANIFEST_UNSTABLE");
    };

    it("runs the pre-pass in the workspace before the build, and returns the manifest both gave", async () => {
      const text = manifestOf();
      const { result, commands } = await nativeBuild({
        prepass: text,
        recorded: text,
      });
      expect(result.success, failure(result)).toBe(true);
      const prepassAt = commands.findIndex((entry) =>
        entry.command.startsWith(
          `node /workspace/${ROUTE_MANIFEST_PREPASS_PATH} --out /tmp/`,
        ),
      );
      const buildAt = commands.findIndex((entry) =>
        entry.command.includes("/vite build "),
      );
      expect(prepassAt).toBeGreaterThan(-1);
      expect(buildAt).toBeGreaterThan(prepassAt);
      expect(commands[prepassAt]!.cwd).toBe("/workspace");
      // The pre-pass is given no path in the workspace to write to.
      expect(commands[prepassAt]!.command).not.toContain(".morph/records");
      // No record of an earlier run can be read as this build's.
      const cleared = commands.findIndex(
        (entry) =>
          entry.command.startsWith("rm -f ") &&
          entry.command.includes(ROUTE_RECORD),
      );
      expect(cleared).toBeGreaterThan(-1);
      expect(cleared).toBeLessThan(buildAt);
      // Read by the one bounded command, and never part of the artifact.
      expect(commands.map((entry) => entry.command)).toContain(
        routeRecordReadCommand(ROUTE_RECORD),
      );
      if (!result.success) return;
      expect(result.routeManifest).toEqual({
        json: text,
        digest: JSON.parse(text).inputDigest,
      });
      expect(result.artifacts.map((file) => file.path).join("\n")).not.toContain(
        "route-manifest",
      );
    });

    it("fails with ROUTE_MANIFEST_UNSTABLE when the build's generator read other route files than the pre-pass, under the same config", async () => {
      const { result } = await nativeBuild({
        prepass: manifestOf(),
        // A route file written while the build ran.
        recorded: manifestOf({
          routes: [
            ...ROUTES,
            { path: "src/routes/late.tsx", content: "export {};\n" },
          ],
        }),
      });
      expect(result.success).toBe(false);
      if (result.success) return;
      expect(result.errorMessage).toMatch(/^ROUTE_MANIFEST_UNSTABLE: /);
      expect(result.errorMessage).toContain("route files");
      expect(result.diagnosticsJson).toMatchObject({
        stage: "sandbox-route-manifest",
        errors: [{ code: "ROUTE_MANIFEST_UNSTABLE" }],
      });
    });

    it("a Theme's own generator config is no instability: the build succeeds and stores nothing", async () => {
      // The pre-pass runs with the managed config; the build with the
      // Theme's, as in `tanstackStart({ router: { ... } })`. Each of these
      // is a valid native build.
      const own: Array<Partial<StartRouteManifestConfig>> = [
        { routeFileIgnorePrefix: "_" },
        { routeToken: "layout" },
        { indexToken: "home" },
        { routeFilePrefix: "r-" },
        { routesDirectory: "app/routes" },
      ];
      for (const config of own) {
        const { result } = await nativeBuild({
          prepass: manifestOf(),
          recorded: manifestOf({ config }),
        });
        expect(result.success, `${JSON.stringify(config)} ${failure(result)}`).toBe(
          true,
        );
        expectBuiltWithout(result, "ROUTE_MANIFEST_NATIVE_CONFIG_DIFFERS");
      }
    });

    it("records that differ with nothing to show a route file changed fail no build and store nothing", async () => {
      // The same config and the same files' digest, other routes.
      expectBuiltWithout(
        (
          await nativeBuild({
            prepass: manifestOf(),
            recorded: manifestOf({ pages: [] }),
          })
        ).result,
        "ROUTE_MANIFEST_NATIVE_ROUTES_DIFFER",
      );
      // A record that is no manifest to compare: the Theme's build wrote it.
      expectBuiltWithout(
        (await nativeBuild({ prepass: manifestOf(), recorded: "not json" }))
          .result,
        "ROUTE_MANIFEST_NATIVE_RECORD_UNCOMPARABLE",
      );
    });

    it("a pre-pass that refused the source, or a build that recorded nothing, is evidence only", async () => {
      expectBuiltWithout(
        (await nativeBuild({ prepass: null, recorded: manifestOf() })).result,
        "ROUTE_MANIFEST_PREPASS_REFUSED",
      );
      expectBuiltWithout(
        (await nativeBuild({ prepass: manifestOf(), recorded: null })).result,
        "ROUTE_MANIFEST_RECORD_ABSENT",
      );
    });

    it("a manifest both runs agree on under the Theme's own config is not Core's to store", async () => {
      // Agreement is no acceptance: the judge holds the record to the
      // managed config, and this one declares another.
      const text = manifestOf({ config: { routeFileIgnorePrefix: "_" } });
      const { result } = await nativeBuild({ prepass: text, recorded: text });
      expect(result.success, failure(result)).toBe(true);
      if (!result.success) return;
      expect(result.routeManifest ?? null).toBeNull();
    });
  });

  it("still refuses a platform build's identity for native input", async () => {
    const { runner } = fakeSandbox();
    const result = await runner.run({
      ...input(),
      compilerId: "tailwind-v4-build",
      compilerVersion: withThemeManagedStartBuildIdentity(TAILWIND_VERSION),
    });
    expect(result).toMatchObject({
      success: false,
      errorMessage: expect.stringContaining("COMPILER_IDENTITY_MISMATCH"),
    });
  });
});
