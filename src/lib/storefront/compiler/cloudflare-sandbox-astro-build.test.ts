// @vitest-environment node
// Node, not jsdom: the runner's byte reader takes this realm's Uint8Array.
import { sandboxPackAware } from "./sandbox-file-sink.test-support";
import { heldThemeBuildArtifacts } from "./theme-build-artifact-file.test-support";
import { sandboxListingAnswerForTest } from "./theme-build-outputs.test-support";
import { describe, expect, it, vi } from "vitest";
import { answerToolchainCommand } from "./sandbox-toolchain.test-support";

vi.mock("cloudflare:workers", () => ({ env: {} }));

import type { StorefrontThemeBuildDTO } from "../dto/storefront-theme-build.dto";
import type { StorefrontThemeRevisionDTO } from "../dto/storefront-theme-file.dto";
import {
  astroThemeFiles,
  sealedSnapshot,
} from "../theme-framework/astro-native-prerender.fixtures";
import { themeToolchainForFramework } from "../theme-framework/theme-toolchains";
import { astroRouteManifest } from "../theme-framework/route-manifest-astro-capture";
import {
  managedAstroRouteGeneratorVersion,
  ROUTE_MANIFEST_RECORD_PATH,
  routeRecordReadCommand,
} from "../theme-framework/route-manifest-container";
import { routeManifestInputDigest } from "../theme-framework/route-manifest";
import {
  routeRecordAnswerFor,
  routeRecordKindAnswer,
} from "../theme-framework/route-manifest-record.test-support";
import {
  CloudflareSandboxViteThemeBuildRunner,
  type CloudflareSandboxSession,
} from "./cloudflare-sandbox-vite-theme-build-runner";
import { materializeThemeBuildInput } from "./theme-build-materializer";

/**
 * The Sandbox runner's native Astro build against a stand-in container
 * (docs/astro-theme-plan.md A4b): the command and environment it runs with
 * the recorded Astro toolchain, and how it reads what the build left —
 * records bound to the pass's nonce, and a failed build's refused read. The
 * real build of the same plan is native-astro-runner.build.test.ts (local
 * runner); a real container run is not part of this test.
 */
const ASTRO = themeToolchainForFramework("astro");

function astroInput(sealed: boolean) {
  const snapshot = sealed ? sealedSnapshot(["/about"]) : undefined;
  return materializeThemeBuildInput({
    build: {
      id: "astro-sandbox",
      storefrontId: "store",
      themeId: "theme",
      sourceRevisionId: "rev",
      status: "queued",
      inputHash: null,
      compilerId: null,
      compilerVersion: null,
      contentPublicationId: snapshot?.publicationId ?? null,
      framework: "astro",
      inputHashFormat: 2,
      toolchainId: ASTRO.id,
    } as StorefrontThemeBuildDTO,
    revision: {
      id: "rev",
      storefrontId: "store",
      themeId: "theme",
      revisionNumber: 1,
      snapshot: astroThemeFiles().map((file) => ({
        path: file.path,
        content: file.content,
      })),
    } as unknown as StorefrontThemeRevisionDTO,
    ...(snapshot ? { contentSnapshot: snapshot } : {}),
    astroThemes: true,
  });
}

/** What @astrojs/cloudflare leaves after a build, by workspace path. */
const BUILT: Record<string, string> = {
  ".wrangler/deploy/config.json": JSON.stringify({
    configPath: "../../dist/server/wrangler.json",
  }),
  "dist/server/wrangler.json": JSON.stringify({
    name: "astro",
    main: "entry.mjs",
    assets: { directory: "../client" },
    kv_namespaces: [],
  }),
  "dist/server/entry.mjs": "export default { fetch() { return new Response('ok'); } };",
  "dist/client/index.html": "<h1>A3-SEALED-A</h1>",
  "dist/client/about/index.html": "<h1>A3-SEALED-A</h1>",
};

type Pass =
  /** The build succeeds and its records are complete. */
  | "built"
  /** The build succeeds but leaves no stamps (the origin never reached a page). */
  | "unstamped"
  /** Fail-fast: the build stops on a refused read, recorded with this nonce. */
  | "refused"
  /** The build fails; the refused read on record is another build's. */
  | "refused-foreign";

/**
 * What the build's own `astro:routes:resolved` hook leaves at the route
 * manifest's record path: a manifest of the pages the build was given, one
 * recorded for other page contents, nothing, or a read the container cannot
 * answer.
 */
type RouteRecord =
  | "valid"
  | "stale"
  | "absent"
  | "read-throws"
  /** Listed as larger than any output budget; the bounded read says too-large. */
  | "huge"
  /** Its body cannot be read, by readFile or by the bounded read. */
  | "unreadable";

const ROUTE_RECORD = `/workspace/${ROUTE_MANIFEST_RECORD_PATH}`;

/** A manifest of the pages under /workspace/src/pages, as the hook writes one. */
function astroRecordFor(files: Map<string, string>, stale = false): string {
  const pages = [...files]
    .filter(([path]) => path.startsWith("/workspace/src/pages/"))
    .map(([path, content]) => ({
      path: path.slice("/workspace/".length),
      content: stale ? `${content}<!-- older -->` : content,
    }));
  const version = managedAstroRouteGeneratorVersion();
  return JSON.stringify(
    astroRouteManifest({
      routes: pages.map((page) => {
        const name = page.path
          .slice("src/pages/".length)
          .replace(/\.astro$/, "");
        const pattern = name === "index" ? "/" : `/${name}`;
        return {
          pattern,
          entrypoint: page.path,
          type: "page",
          origin: "project",
          isPrerendered: true,
          pathname: pattern,
        };
      }),
      generatorVersion: version,
      inputDigest: routeManifestInputDigest({
        framework: "astro",
        generatorVersion: version,
        config: null,
        // Every file of the workspace: the key takes its own inputs.
        files: [...files]
          .filter(([path]) => path.startsWith("/workspace/"))
          .map(([path, content]) => ({
            path: path.slice("/workspace/".length),
            content:
              stale && path.startsWith("/workspace/src/pages/")
                ? `${content}<!-- older -->`
                : content,
          })),
      }),
    }),
  );
}

function fakeSandbox(
  passes: readonly Pass[],
  options: { astroThemes?: boolean } = { astroThemes: true },
  routeRecord: RouteRecord = "absent",
) {
  const files = new Map<string, string>();
  const commands: Array<{ command: string; cwd?: string; env?: Record<string, string> }> = [];
  let builds = 0;
  const nonce = () =>
    /const NONCE = "([0-9a-f]+)";/.exec(
      files.get("/workspace/.morph/astro-build-integration.mjs") ?? "",
    )?.[1] ?? "";
  const session: CloudflareSandboxSession = {
    writeFile: vi.fn(async (path: string, content: string) => {
      files.set(path, content);
    }),
    mkdir: vi.fn(async () => {}),
    readFile: vi.fn(async (path: string) => {
      if (path === ROUTE_RECORD && routeRecord === "unreadable") {
        throw new Error("EIO: the record cannot be read");
      }
      return { content: new TextEncoder().encode(files.get(path) ?? "") };
    }) as never,
    exec: vi.fn(
      async (command: string, opts?: { cwd?: string; env?: Record<string, string> }) => {
        const toolchainAnswer = answerToolchainCommand(command, ASTRO.id);
        if (toolchainAnswer) return toolchainAnswer;
        commands.push({ command, cwd: opts?.cwd, env: opts?.env });
        if (command.includes("/.bin/astro build")) {
          const pass = passes[builds++] ?? "built";
          const record = (path: string, entries: object[]) =>
            files.set(
              `/workspace/.morph/${path}`,
              entries.map((entry) => `${JSON.stringify(entry)}\n`).join(""),
            );
          if (pass === "refused" || pass === "refused-foreign") {
            record("prerender-refused-reads.ndjson", [
              {
                nonce: pass === "refused" ? nonce() : "f".repeat(32),
                path: "/about",
                reason: "NATIVE_PRERENDER_NO_CONTENT_SNAPSHOT: this build has no sealed content",
              },
            ]);
            return {
              exitCode: 1,
              stdout: "",
              stderr: "Failed to prerender /about/: MORPH_PRERENDER_CONTENT_FAILED",
            };
          }
          for (const [path, content] of Object.entries(BUILT)) {
            files.set(`/workspace/${path}`, content);
          }
          record("prerender-pages.ndjson", [
            { nonce: nonce(), path: "/" },
            { nonce: nonce(), path: "/about" },
            { nonce: nonce(), done: true },
          ]);
          if (pass === "built") {
            record("prerender-stamped.ndjson", [
              { nonce: nonce(), path: "/", reads: 1, failures: 0, refused: 0 },
              { nonce: nonce(), path: "/about", reads: 1, failures: 0, refused: 0 },
            ]);
          }
          // The build's own astro:routes:resolved hook, through Morph's
          // integration, when the workspace holds its runtime.
          if (
            files.has("/workspace/.morph/route-manifest-astro.mjs") &&
            routeRecord !== "absent"
          ) {
            files.set(ROUTE_RECORD, astroRecordFor(files, routeRecord === "stale"));
          }
          return { exitCode: 0, stdout: "", stderr: "" };
        }
        if (command === routeRecordReadCommand(ROUTE_RECORD)) {
          if (routeRecord === "read-throws") {
            throw new Error("the container went away");
          }
          if (routeRecord === "huge") {
            return { ...routeRecordKindAnswer("too-large"), stderr: "", success: false };
          }
          if (routeRecord === "unreadable") {
            return { stdout: "", exitCode: 4, stderr: "EIO", success: false };
          }
          const answered = routeRecordAnswerFor(files.get(ROUTE_RECORD));
          return { ...answered, stderr: "", success: answered.exitCode === 0 };
        }
        if (command.startsWith("rm -f ")) {
          for (const path of command.slice("rm -f ".length).split(" ")) {
            files.delete(path);
          }
          return { exitCode: 0, stdout: "", stderr: "" };
        }
        if (command.startsWith("stat -c %s ")) {
          const content = files.get(command.slice("stat -c %s ".length));
          return content === undefined
            ? { exitCode: 1, stdout: "", stderr: "No such file" }
            : { exitCode: 0, stdout: `${content.length}\n`, stderr: "" };
        }
        if (command.startsWith("find /workspace -mindepth 1 -maxdepth 1")) {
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
                path === ROUTE_RECORD && routeRecord === "huge"
                  ? 10 ** 12
                  : size,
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
    ...options,
  });
  return { runner, files, commands };
}

const builds = <T extends { command: string }>(commands: T[]) =>
  commands.filter((entry) => entry.command.includes("/.bin/astro build"));

describe("the Sandbox runner's native Astro build", () => {
  it("is refused without the server's Astro switch, before any container command", async () => {
    const { runner, commands } = fakeSandbox(["built"], {});
    const result = await runner.run(astroInput(false));
    expect(result).toMatchObject({
      success: false,
      diagnosticsJson: { stage: "framework" },
      errorMessage: expect.stringMatching(/^THEME_FRAMEWORK_UNAVAILABLE: /),
    });
    expect(commands).toEqual([]);
  });

  it("runs the recorded Astro toolchain's astro through Morph's wrapper, with no Morph secret", async () => {
    const { runner, commands } = fakeSandbox(["built"]);
    await runner.run(astroInput(false));
    const [build] = builds(commands);
    expect(build?.command).toBe(
      `${ASTRO.root}/node_modules/.bin/astro build --config .morph/astro.build.config.mjs`,
    );
    expect(build?.cwd).toBe("/workspace");
    expect(Object.keys(build?.env ?? {}).sort()).toEqual([
      "ASTRO_TELEMETRY_DISABLED",
      "CLOUDFLARE_CF_FETCH_ENABLED",
      "CLOUDFLARE_VITE_WRANGLER_CONFIG_PATH",
      "NODE_ENV",
      "NODE_OPTIONS",
      "WRANGLER_HIDE_BANNER",
      "WRANGLER_SEND_METRICS",
    ]);
    expect(build?.env?.NODE_OPTIONS).toBe(
      "--unhandled-rejections=strict --import=./.morph/native-build-hooks.mjs",
    );
  });

  it("runs no Start route pre-pass and loads no Start capture hook", async () => {
    const { runner, commands } = fakeSandbox(["built"], undefined, "valid");
    const result = await runner.run(astroInput(false));
    expect(result.success).toBe(true);
    expect(
      commands.filter((entry) => entry.command.includes("route-manifest.mjs")),
    ).toEqual([]);
    expect(builds(commands)[0]?.env?.NODE_OPTIONS).not.toContain(
      "route-manifest-hooks",
    );
    // Its own record is cleared alone: there is no pre-pass record to clear.
    expect(
      commands.filter((entry) => entry.command.startsWith("rm -f ")).map(
        (entry) => entry.command,
      ),
    ).toEqual([`rm -f ${ROUTE_RECORD}`]);
  });

  it("returns the Astro artifact when every prerendered page has its stamp", async () => {
    const { runner } = fakeSandbox(["built"]);
    const result = await runner.run(astroInput(false));
    if (!result.success) throw new Error(`${result.diagnosticsJson?.stage}: ${result.errorMessage}`);
    expect(result.contentDependency).toBe("independent");
    expect(result.manifestJson.artifactEntry).toBe("runtime/server/entry.mjs");
    expect(result.manifestJson.metadata).toMatchObject({ framework: "astro", build: "native" });
  });

  it("fails a build whose prerendered pages have no stamps, though astro build succeeded", async () => {
    const { runner } = fakeSandbox(["unstamped"]);
    const result = await runner.run(astroInput(false));
    expect(result).toMatchObject({
      success: false,
      diagnosticsJson: { stage: "prerender-records" },
      errorMessage: expect.stringMatching(/^NATIVE_PRERENDER_CONTENT_ORIGIN_MISSING: /),
    });
  });

  it("builds again with the sealed content when the first pass stopped on a refused read", async () => {
    const { runner, commands, files } = fakeSandbox(["refused", "built"]);
    const result = await runner.run(astroInput(true));
    expect(result).toMatchObject({ success: true, contentDependency: "dependent" });
    expect(builds(commands)).toHaveLength(2);
    expect(files.get("/workspace/.morph-prerender-content.json")).toContain("A3-SEALED-A");
  });

  it("fails with the refused read when nothing is sealed", async () => {
    const { runner } = fakeSandbox(["refused"]);
    const result = await runner.run(astroInput(false));
    expect(result).toMatchObject({
      success: false,
      diagnosticsJson: { stage: "prerender-content" },
      errorMessage: expect.stringMatching(/^NATIVE_PRERENDER_CONTENT_UNAVAILABLE: /),
    });
  });

  it("reports the build's own failure when the refused read on record is another build's", async () => {
    const { runner, commands } = fakeSandbox(["refused-foreign"]);
    const result = await runner.run(astroInput(true));
    expect(result).toMatchObject({
      success: false,
      diagnosticsJson: { stage: "sandbox-native-compiler" },
      errorMessage: expect.stringContaining("NATIVE_BUILD_FAILED"),
    });
    // Not taken for a content read: no second pass.
    expect(builds(commands)).toHaveLength(1);
  });
});

describe("the route manifest of a native Astro build (design-route-manifest.md, Astro)", () => {
  it("stores the record the build's own astro:routes:resolved wrote, judged against the files it laid out", async () => {
    const { runner, commands, files } = fakeSandbox(["built"], undefined, "valid");
    const result = await runner.run(astroInput(false));
    if (!result.success) throw new Error(`${result.diagnosticsJson?.stage}: ${result.errorMessage}`);
    const record = files.get(ROUTE_RECORD)!;
    expect(result.routeManifest).toEqual({
      json: record,
      digest: (JSON.parse(record) as { inputDigest: string }).inputDigest,
    });
    // No record of an earlier run can be read as this build's: cleared
    // before the build, read after it by the bounded read.
    const at = (match: (command: string) => boolean) =>
      commands.findIndex((entry) => match(entry.command));
    const cleared = at((command) => command.startsWith("rm -f ") && command.includes(ROUTE_RECORD));
    const built = at((command) => command.includes("/.bin/astro build"));
    const read = at((command) => command === routeRecordReadCommand(ROUTE_RECORD));
    expect(cleared).toBeGreaterThanOrEqual(0);
    expect(cleared).toBeLessThan(built);
    expect(read).toBeGreaterThan(built);
  });

  it("stores the record of the pass whose artifact it returns", async () => {
    const { runner, files } = fakeSandbox(["refused", "built"], undefined, "valid");
    const result = await runner.run(astroInput(true));
    expect(result).toMatchObject({ success: true, contentDependency: "dependent" });
    if (!result.success) return;
    expect(result.routeManifest?.json).toBe(files.get(ROUTE_RECORD));
  });

  it("builds all the same, and stores nothing, without a record or with one Core refuses", async () => {
    for (const routeRecord of ["absent", "stale"] as const) {
      const { runner } = fakeSandbox(["built"], undefined, routeRecord);
      const result = await runner.run(astroInput(false));
      expect(result.success, routeRecord).toBe(true);
      expect(result.success && (result.routeManifest ?? null), routeRecord).toBeNull();
    }
  });

  it("never counts the record toward the output limits, nor fails on a record it cannot read: the artifact is the one built without a record", async () => {
    const baseline = await fakeSandbox(["built"], undefined, "absent").runner.run(
      astroInput(false),
    );
    if (!baseline.success) throw new Error(baseline.errorMessage);
    // What an artifact is: each file's description, and the bytes it reads
    // as. The `read` functions themselves are each run's own.
    const described = async (artifacts: typeof baseline.artifacts) => ({
      files: artifacts.map(({ path, mimeType, size, sha256 }) => ({
        path,
        mimeType,
        size,
        sha256,
      })),
      contents: await heldThemeBuildArtifacts(artifacts),
    });
    const expected = await described(baseline.artifacts);
    for (const routeRecord of ["huge", "unreadable"] as const) {
      const { runner } = fakeSandbox(["built"], undefined, routeRecord);
      const result = await runner.run(astroInput(false));
      if (!result.success) {
        throw new Error(
          `${routeRecord}: ${result.diagnosticsJson?.stage}: ${result.errorMessage}`,
        );
      }
      expect(result.routeManifest ?? null, routeRecord).toBeNull();
      expect(await described(result.artifacts), routeRecord).toEqual(expected);
      expect(result.manifestJson, routeRecord).toEqual(baseline.manifestJson);
    }
  });

  it("never fails a build on a record read the container cannot answer", async () => {
    const { runner } = fakeSandbox(["built"], undefined, "read-throws");
    const result = await runner.run(astroInput(false));
    expect(result.success).toBe(true);
    expect(result.success && (result.routeManifest ?? null)).toBeNull();
  });
});
