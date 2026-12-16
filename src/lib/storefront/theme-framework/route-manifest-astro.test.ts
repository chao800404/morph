// @vitest-environment node
/**
 * The Astro producer and its Host side (design-route-manifest.md sections
 * 1, 2 and 5, corrections C2 and C4), without a toolchain: how the routes
 * Astro resolved become a manifest, what a capture that fails leaves, and
 * how Core judges an Astro workspace's record with its own version and
 * files. The real `astro:routes:resolved` hook on the pinned toolchain is
 * route-manifest-astro.build.test.ts.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { atomicWriteTempPath } from "../compiler/local-theme-workspace-writer";
import { unplannedWorkspaceFiles } from "../compiler/theme-sandbox-workspace";
import {
  ASTRO_PREVIEW_INTEGRATION_PATH,
  planAstroPreviewWorkspace,
} from "./astro-preview-workspace";
import { planNativeAstroBuild } from "./astro-native-build";
import {
  ASTRO_BUILD_INTEGRATION_PATH,
  astroPrerenderWorkspaceFiles,
} from "./astro-native-prerender";
import { astroThemeFiles } from "./astro-native-prerender.fixtures";
import {
  astroRouteManifest,
  recordAstroRouteManifest,
  type AstroResolvedRoute,
} from "./route-manifest-astro-capture";
import {
  astroRouteManifestWorkspaceFiles,
  judgeAstroRouteManifest,
  judgeRouteRecordRead,
  managedAstroRouteGeneratorVersion,
  plannedRouteManifestCapture,
  ROUTE_MANIFEST_ASTRO_RUNTIME_PATH,
  ROUTE_MANIFEST_HOOKS_PATH,
  ROUTE_MANIFEST_RECORD_PATH,
  routeManifestCaptureMarker,
  routeManifestSourceDirectory,
  routeManifestWorkspaceFiles,
} from "./route-manifest-container";
import { ROUTE_MANIFEST_ASTRO_RUNTIME_SOURCE } from "./route-manifest-runtime.generated";
import {
  pageAt,
  readRouteManifest,
  routeManifestInputDigest,
} from "./route-manifest";
import { planNativeStartBuild } from "./tanstack-start-native-build";

const PAGES = [
  { path: "src/pages/index.astro", content: "<h1>home</h1>" },
  { path: "src/pages/about.astro", content: "<h1>about</h1>" },
  { path: "src/pages/[slug].astro", content: "<h1>slug</h1>" },
  { path: "src/pages/feed.xml.ts", content: "export const GET = () => new Response('');" },
];
const FILES = [
  { path: "astro.config.mjs", content: "export default {};" },
  { path: "src/components/Hero.astro", content: "<h1/>" },
  ...PAGES,
];

const resolved = (
  pattern: string,
  entrypoint: string,
  overrides: Partial<AstroResolvedRoute> = {},
): AstroResolvedRoute => ({
  pattern,
  entrypoint,
  type: "page",
  origin: "project",
  isPrerendered: true,
  pathname: /\[/.test(pattern) ? undefined : pattern,
  ...overrides,
});

/** Astro's routes for FILES, in Astro's priority order. */
const ROUTES: AstroResolvedRoute[] = [
  resolved("/_image", "astro/assets/endpoint/generic", {
    type: "endpoint",
    origin: "internal",
    isPrerendered: false,
  }),
  resolved("/about", "src/pages/about.astro"),
  resolved("/feed.xml", "src/pages/feed.xml.ts", { type: "endpoint" }),
  resolved("/injected", "integration/injected.astro", { origin: "external" }),
  resolved("/", "src/pages/index.astro"),
  resolved("/old", "src/pages/index.astro", { type: "redirect" }),
  resolved("/[slug]", "src/pages/[slug].astro", { isPrerendered: false }),
];

const version = () => managedAstroRouteGeneratorVersion();
const digest = (files: readonly { path: string; content: string }[]) =>
  routeManifestInputDigest({
    framework: "astro",
    generatorVersion: version(),
    config: null,
    files,
  });
const manifestText = (
  files: readonly { path: string; content: string }[] = FILES,
  routes: readonly AstroResolvedRoute[] = ROUTES,
) =>
  JSON.stringify(
    astroRouteManifest({
      routes,
      generatorVersion: version(),
      inputDigest: digest(files),
    }),
  );

describe("the manifest of the routes Astro resolved", () => {
  const manifest = () =>
    astroRouteManifest({
      routes: ROUTES,
      generatorVersion: version(),
      inputDigest: digest(FILES),
    });

  it("keeps Astro's priority order, one parentless node per page or endpoint, bound through its entrypoint", () => {
    expect(manifest().nodes).toEqual([
      {
        id: "/_image",
        fullPath: "/_image",
        filePath: "astro/assets/endpoint/generic",
        parentId: null,
        kind: "endpoint",
        editable: false,
        isPrerendered: false,
      },
      {
        id: "/about",
        fullPath: "/about",
        filePath: "src/pages/about.astro",
        parentId: null,
        kind: "page",
        editable: true,
        isPrerendered: true,
      },
      {
        id: "/feed.xml",
        fullPath: "/feed.xml",
        filePath: "src/pages/feed.xml.ts",
        parentId: null,
        kind: "endpoint",
        editable: true,
        isPrerendered: true,
      },
      {
        id: "/injected",
        fullPath: "/injected",
        filePath: "integration/injected.astro",
        parentId: null,
        kind: "page",
        editable: false,
        isPrerendered: true,
      },
      {
        id: "/",
        fullPath: "/",
        filePath: "src/pages/index.astro",
        parentId: null,
        kind: "page",
        editable: true,
        isPrerendered: true,
      },
      {
        id: "/[slug]",
        fullPath: "/[slug]",
        filePath: "src/pages/[slug].astro",
        parentId: null,
        kind: "page",
        editable: true,
        isPrerendered: false,
      },
    ]);
  });

  it("lists static page routes only, in the same order: no endpoint, no dynamic route", () => {
    expect(manifest().pages).toEqual([
      { path: "/about", routeId: "/about", dynamic: false },
      { path: "/injected", routeId: "/injected", dynamic: false },
      { path: "/", routeId: "/", dynamic: false },
    ]);
  });

  it("never makes a route of an integration or of Astro editable, nor a project route outside src/pages/", () => {
    const nodes = astroRouteManifest({
      routes: [
        resolved("/a", "src/pages/a.astro", { origin: "external" }),
        resolved("/b", "src/pages/b.astro", { origin: "internal" }),
        resolved("/c", "src/other/c.astro"),
        resolved("/d", "src/pages/../other/d.astro"),
        resolved("/e", "/workspace/src/pages/e.astro"),
        resolved("/f", "src/pages\\f.astro"),
      ],
      generatorVersion: version(),
      inputDigest: digest(FILES),
    }).nodes;
    expect(nodes.map((node) => node.editable)).toEqual([
      false,
      false,
      false,
      false,
      false,
      false,
    ]);
  });

  it("is a manifest Core accepts with its own version, digest and files", () => {
    const read = readRouteManifest(manifestText(), {
      framework: "astro",
      generatorVersion: version(),
      inputDigest: digest(FILES),
      config: null,
      sourcePaths: new Set(FILES.map((file) => file.path)),
    });
    if (!read.ok) throw new Error(`${read.code}: ${read.reason}`);
    expect(pageAt(read.manifest, "/")).toMatchObject({
      kind: "page",
      node: { filePath: "src/pages/index.astro" },
    });
    expect(pageAt(read.manifest, "/injected")).toMatchObject({
      kind: "not-editable",
    });
    expect(pageAt(read.manifest, "/feed.xml")).toEqual({ kind: "none" });
  });
});

describe("recordAstroRouteManifest, where the capture cannot be made", () => {
  it("never throws, and leaves no record for these files, not even an older one", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "morph-astro-capture-"));
    try {
      // No astro installed for this root: its version cannot be read.
      const record = path.join(root, ROUTE_MANIFEST_RECORD_PATH);
      fs.mkdirSync(path.dirname(record), { recursive: true });
      fs.writeFileSync(record, "an older record");
      expect(() =>
        recordAstroRouteManifest(ROUTES, { root }),
      ).not.toThrow();
      expect(fs.existsSync(record)).toBe(false);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("recordAstroRouteManifest beside a save's temporary file", () => {
  it("keys the pages without it, live or left by a crash", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "morph-astro-capture-"));
    try {
      for (const file of FILES) {
        fs.mkdirSync(path.dirname(path.join(root, file.path)), { recursive: true });
        fs.writeFileSync(path.join(root, file.path), file.content);
      }
      // The workspace's astro, as far as its version goes.
      fs.writeFileSync(path.join(root, "package.json"), "{}");
      fs.mkdirSync(path.join(root, "node_modules/astro"), { recursive: true });
      fs.writeFileSync(
        path.join(root, "node_modules/astro/package.json"),
        JSON.stringify({ name: "astro", version: version() }),
      );
      // Saves caught between their write and their rename
      // (atomicWriteTempPath): a page, and the Astro config at the root.
      fs.writeFileSync(
        atomicWriteTempPath(path.join(root, "src/pages/about.astro")),
        "<h1>about, edited</h1>",
      );
      fs.writeFileSync(
        atomicWriteTempPath(path.join(root, "astro.config.mjs")),
        "export default { site: 'x' };",
      );

      recordAstroRouteManifest(ROUTES, { root });

      const record = JSON.parse(
        fs.readFileSync(path.join(root, ROUTE_MANIFEST_RECORD_PATH), "utf8"),
      ) as { inputDigest: string };
      expect(record.inputDigest).toBe(digest(FILES));
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("judgeAstroRouteManifest: Core's own version and files", () => {
  it("accepts a manifest for exactly these files, and says it is Astro's", () => {
    expect(judgeAstroRouteManifest({ text: manifestText(), files: FILES })).toEqual({
      status: "ok",
      framework: "astro",
      inputDigest: digest(FILES),
      generatorVersion: version(),
      manifestJson: manifestText(),
      pages: ["/", "/about", "/injected"],
    });
  });

  it("is the toolchain's own Astro, a version Morph supports", () => {
    expect(version()).toBe("7.4.4");
  });

  it("is the Astro of the toolchain the Theme's own files choose", () => {
    expect(managedAstroRouteGeneratorVersion(FILES)).toBe("7.4.4");
    const on75 = [
      ...FILES,
      { path: "cloudflare.config.ts", content: "export default {};\n" },
    ];
    expect(managedAstroRouteGeneratorVersion(on75)).toBe("7.5.2");
    // A record made by Astro 7.4 is not this Theme's: its toolchain is 7.5.
    expect(
      judgeAstroRouteManifest({ text: manifestText(), files: on75 }),
    ).toMatchObject({ status: "refused" });
    const text75 = JSON.stringify(
      astroRouteManifest({
        routes: ROUTES,
        generatorVersion: "7.5.2",
        inputDigest: routeManifestInputDigest({
          framework: "astro",
          generatorVersion: "7.5.2",
          config: null,
          files: on75,
        }),
      }),
    );
    expect(judgeAstroRouteManifest({ text: text75, files: on75 })).toMatchObject({
      status: "ok",
      generatorVersion: "7.5.2",
    });
  });

  it("refuses a record of other page contents, and has none for a missing record", () => {
    const edited = FILES.map((file) =>
      file.path === "src/pages/about.astro"
        ? { ...file, content: "<h1>about, edited</h1>" }
        : file,
    );
    expect(
      judgeAstroRouteManifest({ text: manifestText(FILES), files: edited }),
    ).toMatchObject({ status: "refused", code: "ROUTE_MANIFEST_STALE" });
    // A file outside the pages directory is no input.
    const component = FILES.map((file) =>
      file.path === "src/components/Hero.astro"
        ? { ...file, content: "<h2/>" }
        : file,
    );
    expect(
      judgeAstroRouteManifest({ text: manifestText(FILES), files: component }),
    ).toMatchObject({ status: "ok" });
    expect(judgeAstroRouteManifest({ text: null, files: FILES })).toMatchObject({
      status: "refused",
      code: "ROUTE_MANIFEST_MISSING",
    });
  });

  it("keys the Theme's Astro config too (C2): the same pages with another astro.config give another key, and the old record is ineligible", () => {
    const reconfigured = FILES.map((file) =>
      file.path === "astro.config.mjs"
        ? {
            ...file,
            content:
              'export default { integrations: [{ name: "x", hooks: { "astro:config:setup": ({ injectRoute }) => injectRoute({ pattern: "/x", entrypoint: "./x.astro" }) } }] };',
          }
        : file,
    );
    expect(digest(reconfigured)).not.toBe(digest(FILES));
    expect(
      judgeAstroRouteManifest({ text: manifestText(FILES), files: reconfigured }),
    ).toMatchObject({ status: "refused", code: "ROUTE_MANIFEST_STALE" });
    // Each config name Astro reads is an input; another file at the root is not.
    for (const name of [
      "astro.config.js",
      "astro.config.ts",
      "astro.config.mts",
      "astro.config.cjs",
      "astro.config.cts",
    ]) {
      expect(digest([...FILES, { path: name, content: "x" }]), name).not.toBe(
        digest(FILES),
      );
    }
    expect(digest([...FILES, { path: "README.md", content: "x" }])).toBe(
      digest(FILES),
    );
  });

  it("refuses a Start record, and an editable route whose file is not one of these", () => {
    const start = JSON.parse(manifestText()) as Record<string, unknown>;
    expect(
      judgeAstroRouteManifest({
        text: JSON.stringify({ ...start, framework: "tanstack-start" }),
        files: FILES,
      }),
    ).toMatchObject({ status: "refused", code: "ROUTE_MANIFEST_INVALID" });
    expect(
      judgeAstroRouteManifest({
        text: manifestText(FILES, [resolved("/gone", "src/pages/gone.astro")]),
        files: FILES,
      }),
    ).toMatchObject({ status: "refused", code: "ROUTE_MANIFEST_INVALID" });
  });

  it("has no key for a binary file under src/pages/", () => {
    expect(
      judgeAstroRouteManifest({
        text: manifestText(),
        files: [...FILES, { path: "src/pages/hero.png", binary: true }],
      }),
    ).toEqual({ status: "unavailable", reason: "binary-route-file" });
  });

  it("is what a bounded read of an Astro workspace is judged with", () => {
    expect(
      judgeRouteRecordRead({ kind: "text", text: manifestText() }, FILES, "astro"),
    ).toMatchObject({ status: "ok", framework: "astro" });
    // The same record judged as Start's is refused, never stored as Start's.
    expect(
      judgeRouteRecordRead({ kind: "text", text: manifestText() }, FILES),
    ).toMatchObject({ status: "refused" });
  });
});

describe("which workspaces capture Astro's routes", () => {
  const preview = () => {
    const plan = planAstroPreviewWorkspace({
      files: astroThemeFiles(),
      entry: "",
      buildId: "astro-preview-capture",
      approvedDependencies: new Set(),
      mode: "preview-server",
    } as never);
    if (!plan.ok) throw new Error(plan.errorMessage);
    return plan;
  };

  it("an Astro Live Preview lays out the Astro runtime, and no Start hook", () => {
    const plan = preview();
    expect(plannedRouteManifestCapture(plan.workspaceFiles)).toBe("astro");
    const runtime = plan.workspaceFiles.find(
      (file) => file.path === `/workspace/${ROUTE_MANIFEST_ASTRO_RUNTIME_PATH}`,
    );
    expect(runtime && "content" in runtime ? runtime.content : null).toBe(
      ROUTE_MANIFEST_ASTRO_RUNTIME_SOURCE,
    );
    expect(
      plan.workspaceFiles.some(
        (file) => file.path === `/workspace/${ROUTE_MANIFEST_HOOKS_PATH}`,
      ),
    ).toBe(false);
    // morphAstroPreview() records from Astro's own hook.
    const integration = plan.workspaceFiles.find(
      (file) => file.path === `/workspace/${ASTRO_PREVIEW_INTEGRATION_PATH}`,
    );
    const source =
      integration && "content" in integration ? integration.content : "";
    expect(source).toContain('"astro:routes:resolved"');
    expect(source).toContain("route-manifest-astro.mjs");
  });

  it("morphAstroBuild() records from the same hook, with the same runtime", () => {
    const files = astroPrerenderWorkspaceFiles({
      themeConfigPath: "astro.config.mjs",
      nonce: "0123456789abcdef0123456789abcdef",
    });
    const integration = files.find(
      (file) => file.path === ASTRO_BUILD_INTEGRATION_PATH,
    )!.content;
    expect(integration).toContain('"astro:routes:resolved"');
    expect(integration).toContain("route-manifest-astro.mjs");
    expect(files).toContainEqual(astroRouteManifestWorkspaceFiles()[0]);
  });

  it("an Astro build lays it out too; a native Start build lays out Start's capture instead", () => {
    const astro = planNativeAstroBuild(astroThemeFiles());
    if (!astro.ok) throw new Error(astro.message);
    expect(astro.workspaceFiles).toContainEqual(
      astroRouteManifestWorkspaceFiles()[0],
    );
    const start = planNativeStartBuild([
      { path: "vite.config.ts", content: "export default {};" },
      {
        path: "wrangler.jsonc",
        content:
          '{ "name": "x", "main": "@tanstack/react-start/server-entry", "compatibility_date": "2025-09-02" }',
      },
    ]);
    if (!start.ok) throw new Error(start.message);
    // Start's own capture (its generator hook and pre-pass), never Astro's.
    expect(
      plannedRouteManifestCapture(
        start.workspaceFiles.map((file) => ({ path: `/workspace/${file.path}` })),
      ),
    ).toBe("tanstack-start");
    expect(start.workspaceFiles.map((file) => file.path)).not.toContain(
      astroRouteManifestWorkspaceFiles()[0]!.path,
    );
  });

  it("tells the two frameworks' captures apart by what each plan lays out", () => {
    const at = (files: readonly { path: string }[]) =>
      files.map((file) => ({ path: `/workspace/${file.path}` }));
    expect(plannedRouteManifestCapture(at(routeManifestWorkspaceFiles("dev")))).toBe(
      "tanstack-start",
    );
    expect(plannedRouteManifestCapture(at(astroRouteManifestWorkspaceFiles()))).toBe(
      "astro",
    );
    expect(plannedRouteManifestCapture([])).toBeNull();
    expect(routeManifestSourceDirectory("astro")).toBe("src/pages");
    expect(routeManifestSourceDirectory("tanstack-start")).toBe("src/routes");
    expect(routeManifestCaptureMarker("astro")).toEqual({
      path: ROUTE_MANIFEST_ASTRO_RUNTIME_PATH,
      content: ROUTE_MANIFEST_ASTRO_RUNTIME_SOURCE,
    });
    expect(routeManifestCaptureMarker("tanstack-start").path).toBe(
      ROUTE_MANIFEST_HOOKS_PATH,
    );
  });

  it("an Astro preview keeps its record across a restart, and a Theme's own file there is left out", () => {
    const record = `/workspace/${ROUTE_MANIFEST_RECORD_PATH}`;
    expect(
      unplannedWorkspaceFiles(
        [{ absolutePath: record, type: "file" }],
        preview().workspaceFiles,
      ),
    ).toEqual([]);
    const plan = planAstroPreviewWorkspace({
      files: [
        ...astroThemeFiles(),
        { path: ROUTE_MANIFEST_RECORD_PATH, content: "{}" },
      ],
      entry: "",
      buildId: "astro-preview-capture",
      approvedDependencies: new Set(),
      mode: "preview-server",
    } as never);
    expect(plan.ok).toBe(true);
    if (!plan.ok) return;
    expect(plan.workspaceFiles.map((file) => file.path)).not.toContain(record);
  });
});
