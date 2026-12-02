// @vitest-environment node
/**
 * The Host side of a preview's route manifest (design-route-manifest.md
 * sections 1 and 5, shadow mode): an accepted capture is stored under its
 * Theme and input digest, a refused one is not, and either way the preview
 * logs how the manifest's pages compare with the route registry's. Nothing
 * here is read back by any consumer.
 */
import { describe, expect, it, vi } from "vitest";
import {
  judgeAstroRouteManifest,
  judgeStartRouteManifest,
  managedAstroRouteGeneratorVersion,
  MANAGED_START_ROUTE_CONFIG,
  ROUTE_MANIFEST_HOOKS_PATH,
  routeManifestWorkspaceFiles,
  MANAGED_START_ROUTE_GENERATOR_VERSION,
  type RouteManifestCapture,
} from "../theme-framework/route-manifest-container";
import { ROUTE_MANIFEST_ASTRO_RUNTIME_SOURCE } from "../theme-framework/route-manifest-runtime.generated";
import { astroRouteManifest } from "../theme-framework/route-manifest-astro-capture";
import { routeManifestInputDigest } from "../theme-framework/route-manifest";
import {
  launchedWithRouteManifestCapture,
  PREVIEW_ROUTE_MANIFEST_LOG_PREFIX,
  syncRouteManifestFramework,
  previewRouteManifestFramework,
  recordPreviewRouteManifest,
  recordPreviewRouteManifestAfterSync,
  registryStaticPagePaths,
  routeManifestShadowDiff,
  routeSourceAfterSync,
} from "./preview-route-manifest";

const route = (id: string) =>
  `import { createFileRoute } from "@tanstack/react-router";\nexport const Route = createFileRoute("${id}")({ component: () => null });\n`;
const FILES = [
  {
    path: "src/routes/__root.tsx",
    content: `import { createRootRoute } from "@tanstack/react-router";\nexport const Route = createRootRoute({});\n`,
  },
  { path: "src/routes/index.tsx", content: route("/") },
  { path: "src/routes/shop.tsx", content: route("/shop") },
];

function manifestFor(
  files: typeof FILES,
  pages: string[] = ["/", "/shop"],
): string {
  return JSON.stringify({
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
      files,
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
      ...pages.map((page) => ({
        id: page,
        fullPath: page,
        filePath:
          page === "/" ? "src/routes/index.tsx" : `src/routes${page}.tsx`,
        parentId: "__root__",
        kind: "route",
        virtual: false,
      })),
    ],
    pages: pages.map((page) => ({ path: page, routeId: page, dynamic: false })),
  });
}

const scope = { storefrontId: "store", themeId: "theme", previewId: "preview" };

function harness() {
  const upsert = vi.fn(async () => {});
  const lines: Array<Record<string, unknown>> = [];
  const log = (line: string) => {
    expect(line.startsWith(`${PREVIEW_ROUTE_MANIFEST_LOG_PREFIX} `)).toBe(true);
    lines.push(
      JSON.parse(line.slice(PREVIEW_ROUTE_MANIFEST_LOG_PREFIX.length + 1)),
    );
  };
  return { upsert, lines, log, dal: { upsert } };
}

describe("recordPreviewRouteManifest", () => {
  it("stores an accepted capture under the Theme and the digest Core computed", async () => {
    const h = harness();
    const capture = judgeStartRouteManifest({
      text: manifestFor(FILES),
      files: FILES,
    });
    await recordPreviewRouteManifest({
      ...scope,
      when: "start",
      capture,
      registryPages: ["/", "/shop"],
      dal: h.dal,
      log: h.log,
    });
    expect(capture.status).toBe("ok");
    expect(h.upsert).toHaveBeenCalledExactlyOnceWith({
      themeId: "theme",
      framework: "tanstack-start",
      inputDigest: (capture as Extract<RouteManifestCapture, { status: "ok" }>)
        .inputDigest,
      generatorVersion: MANAGED_START_ROUTE_GENERATOR_VERSION,
      manifestJson: manifestFor(FILES),
    });
    expect(h.lines).toEqual([
      {
        when: "start",
        themeId: "theme",
        previewId: "preview",
        status: "ok",
        stored: true,
        manifestPages: 2,
        registryPages: 2,
        onlyInManifest: [],
        onlyInRegistry: [],
      },
    ]);
  });

  it("stores nothing for a refused capture, and logs its code and no reason text", async () => {
    const h = harness();
    await recordPreviewRouteManifest({
      ...scope,
      when: "sync",
      capture: {
        status: "refused",
        code: "ROUTE_MANIFEST_INVALID",
        reason:
          'route "/x": "src/secret/path.tsx" is outside the routes directory',
      },
      registryPages: ["/"],
      dal: h.dal,
      log: h.log,
    });
    expect(h.upsert).not.toHaveBeenCalled();
    expect(h.lines).toEqual([
      {
        when: "sync",
        themeId: "theme",
        previewId: "preview",
        status: "refused",
        code: "ROUTE_MANIFEST_INVALID",
        stored: false,
      },
    ]);
  });

  it("logs the pages only one side has, capped, when the two disagree", async () => {
    const h = harness();
    const files = [
      ...FILES,
      ...Array.from({ length: 30 }, (_, index) => ({
        path: `src/routes/p${String(index).padStart(2, "0")}.tsx`,
        content: route(`/p${String(index).padStart(2, "0")}`),
      })),
    ];
    const pages = files
      .filter((file) => !file.path.endsWith("__root.tsx"))
      .map((file) =>
        file.path === "src/routes/index.tsx"
          ? "/"
          : file.path.slice("src/routes".length, -".tsx".length),
      )
      .sort();
    await recordPreviewRouteManifest({
      ...scope,
      when: "start",
      capture: judgeStartRouteManifest({
        text: manifestFor(files, pages),
        files,
      }),
      registryPages: ["/", "/legacy"],
      dal: h.dal,
      log: h.log,
    });
    expect(h.lines[0]).toMatchObject({
      status: "ok",
      stored: true,
      manifestPages: 32,
      registryPages: 2,
      onlyInRegistry: ["/legacy"],
    });
    const only = h.lines[0]!.onlyInManifest as string[];
    expect(only).toHaveLength(20);
    expect(only[0]).toBe("/p00");
    expect(h.lines[0]!.onlyInManifestMore).toBe(11);
  });

  it("never fails its caller: a storage error is logged by label only", async () => {
    const h = harness();
    h.upsert.mockRejectedValueOnce(new Error("D1_ERROR: secret detail"));
    await expect(
      recordPreviewRouteManifest({
        ...scope,
        when: "start",
        capture: judgeStartRouteManifest({
          text: manifestFor(FILES),
          files: FILES,
        }),
        registryPages: null,
        dal: h.dal,
        log: h.log,
      }),
    ).resolves.toBeUndefined();
    expect(h.lines).toEqual([
      expect.objectContaining({ status: "ok", stored: false }),
    ]);
    expect(JSON.stringify(h.lines)).not.toContain("secret detail");
  });

  it("stores and logs the capture without the comparison when the registry cannot be read", async () => {
    const h = harness();
    await recordPreviewRouteManifest({
      ...scope,
      when: "start",
      capture: judgeStartRouteManifest({
        text: manifestFor(FILES),
        files: FILES,
      }),
      registryPages: () => {
        throw new Error("registry failed");
      },
      dal: h.dal,
      log: h.log,
    });
    expect(h.upsert).toHaveBeenCalledTimes(1);
    expect(h.lines).toEqual([
      {
        when: "start",
        themeId: "theme",
        previewId: "preview",
        status: "ok",
        stored: true,
        manifestPages: 2,
      },
    ]);
  });

  it("an unavailable capture (not a Start preview) is logged and nothing more", async () => {
    const h = harness();
    await recordPreviewRouteManifest({
      ...scope,
      when: "start",
      capture: { status: "unavailable", reason: "client-preview" },
      registryPages: null,
      dal: h.dal,
      log: h.log,
    });
    expect(h.upsert).not.toHaveBeenCalled();
    expect(h.lines).toEqual([
      {
        when: "start",
        themeId: "theme",
        previewId: "preview",
        status: "unavailable",
        code: "client-preview",
        stored: false,
      },
    ]);
  });
});

describe("recordPreviewRouteManifestAfterSync", () => {
  it("reads again while the record is still the one before the sync, then stores the current one", async () => {
    const h = harness();
    const next = [
      ...FILES,
      { path: "src/routes/about.tsx", content: route("/about") },
    ];
    const reads = [
      manifestFor(FILES),
      manifestFor(FILES),
      manifestFor(next, ["/", "/about", "/shop"]),
    ];
    const read = vi.fn(async () => reads.shift() ?? null);
    const waits: number[] = [];
    await recordPreviewRouteManifestAfterSync({
      ...scope,
      captures: async () => "tanstack-start" as const,
      read,
      files: next,
      registryPages: ["/", "/about", "/shop"],
      dal: h.dal,
      log: h.log,
      wait: async (ms) => {
        waits.push(ms);
      },
    });
    expect(read).toHaveBeenCalledTimes(3);
    expect(waits).toHaveLength(2);
    expect(h.upsert).toHaveBeenCalledTimes(1);
    expect(h.lines).toEqual([
      expect.objectContaining({ when: "sync", status: "ok", stored: true }),
    ]);
  });

  it("gives up after a bounded number of reads and logs the record as stale", async () => {
    const h = harness();
    const read = vi.fn(async () => manifestFor(FILES));
    await recordPreviewRouteManifestAfterSync({
      ...scope,
      captures: async () => "tanstack-start" as const,
      read,
      files: [
        ...FILES,
        { path: "src/routes/about.tsx", content: route("/about") },
      ],
      registryPages: null,
      dal: h.dal,
      log: h.log,
      wait: async () => {},
    });
    expect(read).toHaveBeenCalledTimes(4);
    expect(h.upsert).not.toHaveBeenCalled();
    expect(h.lines).toEqual([
      expect.objectContaining({
        when: "sync",
        status: "refused",
        code: "ROUTE_MANIFEST_STALE",
        stored: false,
      }),
    ]);
  });

  it("says nothing for a preview that has no record: its Vite runs no generator", async () => {
    for (const read of [
      async () => null,
      async () => {
        throw new Error("container gone");
      },
    ]) {
      const h = harness();
      const reader = vi.fn(read);
      await recordPreviewRouteManifestAfterSync({
        ...scope,
        captures: async () => "tanstack-start" as const,
        read: reader,
        files: FILES,
        registryPages: null,
        dal: h.dal,
        log: h.log,
        wait: async () => {},
      });
      expect(reader).toHaveBeenCalledTimes(1);
      expect(h.lines).toEqual([]);
      expect(h.upsert).not.toHaveBeenCalled();
    }
  });

  it("computes the registry's pages only for a capture it accepted", async () => {
    const h = harness();
    const registryPages = vi.fn(() => ["/"]);
    await recordPreviewRouteManifestAfterSync({
      ...scope,
      captures: async () => "tanstack-start" as const,
      read: async () => "not a manifest",
      files: FILES,
      registryPages,
      dal: h.dal,
      log: h.log,
      wait: async () => {},
    });
    expect(registryPages).not.toHaveBeenCalled();
    expect(h.lines).toEqual([
      expect.objectContaining({ code: "ROUTE_MANIFEST_INVALID" }),
    ]);
  });
});

describe("a sync records only where a start would: a Start Theme in the Start preview, an Astro Theme in its Astro preview", () => {
  it("is the start's own condition, by framework", () => {
    const captures = (
      framework: string | null,
      recorded: string | null,
      deployment?: string,
    ) =>
      previewRouteManifestFramework({
        framework,
        recordedPreviewRuntime: recorded,
        deploymentPreviewRuntime: deployment,
      });
    expect(captures("tanstack-start", "start")).toBe("tanstack-start");
    expect(captures(null, "start")).toBe("tanstack-start");
    expect(captures("tanstack-start", null, "start")).toBe("tanstack-start");
    // Client-only Start previews run no generator.
    expect(captures("tanstack-start", "client")).toBeNull();
    expect(captures("tanstack-start", null)).toBeNull();
    expect(captures("tanstack-start", "client", "start")).toBeNull();
    // An Astro Theme is previewed by its own dev server, whatever runtime a
    // Start preview would have used, and is recorded as Astro's.
    expect(captures("astro", "start")).toBe("astro");
    expect(captures("astro", null)).toBe("astro");
    expect(captures("astro", "client", "start")).toBe("astro");
    // A framework Morph does not know is never recorded.
    expect(captures("unknown-framework", "start")).toBeNull();
  });

  it("a client-only Start preview syncing src/routes/x stores nothing, and its record is not even read", async () => {
    for (const [framework, runtime] of [
      ["tanstack-start", "client"],
      ["unknown-framework", "start"],
    ] as const) {
      const h = harness();
      // A record the Theme put there itself, valid for these files.
      const read = vi.fn(async () => manifestFor(FILES));
      await recordPreviewRouteManifestAfterSync({
        ...scope,
        captures: async () =>
          previewRouteManifestFramework({
            framework,
            recordedPreviewRuntime: runtime,
          }),
        read,
        files: FILES,
        registryPages: null,
        dal: h.dal,
        log: h.log,
        wait: async () => {},
      });
      expect(read).not.toHaveBeenCalled();
      expect(h.upsert).not.toHaveBeenCalled();
      expect(h.lines).toEqual([]);
    }
  });

  it("stores nothing when the condition cannot be read", async () => {
    const h = harness();
    const read = vi.fn(async () => manifestFor(FILES));
    await recordPreviewRouteManifestAfterSync({
      ...scope,
      captures: async () => {
        throw new Error("D1 unavailable");
      },
      read,
      files: FILES,
      registryPages: null,
      dal: h.dal,
      log: h.log,
      wait: async () => {},
    });
    expect(read).not.toHaveBeenCalled();
    expect(h.upsert).not.toHaveBeenCalled();
  });
});

describe("a sync records for the preview that is serving, not for the runtime that was saved since", () => {
  const hook = routeManifestWorkspaceFiles("dev").find(
    (file) => file.path === ROUTE_MANIFEST_HOOKS_PATH,
  )!.content;

  it("knows a workspace launched with the capture by the hook Morph laid out in it", () => {
    expect(launchedWithRouteManifestCapture({ kind: "text", text: hook })).toBe(
      true,
    );
    for (const read of [
      { kind: "absent" },
      { kind: "failed" },
      { kind: "timeout" },
      { kind: "symlink" },
      { kind: "not-regular" },
      { kind: "too-large" },
      { kind: "text", text: "" },
      { kind: "text", text: `${hook}// more` },
    ] as const) {
      expect(launchedWithRouteManifestCapture(read), read.kind).toBe(false);
    }
  });

  it("knows an Astro workspace launched with the capture by the Astro runtime Morph laid out, and only that", () => {
    const astro = { kind: "text", text: ROUTE_MANIFEST_ASTRO_RUNTIME_SOURCE } as const;
    expect(launchedWithRouteManifestCapture(astro, "astro")).toBe(true);
    // Each framework's marker is its own.
    expect(launchedWithRouteManifestCapture(astro)).toBe(false);
    expect(
      launchedWithRouteManifestCapture({ kind: "text", text: hook }, "astro"),
    ).toBe(false);
    for (const read of [
      { kind: "absent" },
      { kind: "failed" },
      { kind: "text", text: `${ROUTE_MANIFEST_ASTRO_RUNTIME_SOURCE}// more` },
    ] as const) {
      expect(launchedWithRouteManifestCapture(read, "astro"), read.kind).toBe(
        false,
      );
    }
  });

  const saved =
    (runtime: string | null, framework: string | null = null) =>
    async () => ({ framework, recordedPreviewRuntime: runtime });

  it("needs both: the Theme's record says which framework records, and the serving instance was launched with that capture", async () => {
    const decide = (
      theme: () => Promise<{
        framework: string | null;
        recordedPreviewRuntime: string | null;
      } | null>,
      serving: (framework: string) => Promise<boolean>,
    ) => syncRouteManifestFramework({ theme, serving });
    expect(await decide(saved("start"), async () => true)).toBe(
      "tanstack-start",
    );
    // Saved as start a moment ago; the client-only preview is still serving.
    expect(await decide(saved("start"), async () => false)).toBeNull();
    // Saved back to client; the Start preview is still serving.
    expect(await decide(saved("client"), async () => true)).toBeNull();
    // An Astro Theme, asked about its own capture.
    const asked: string[] = [];
    expect(
      await decide(saved("start", "astro"), async (framework) => {
        asked.push(framework);
        return true;
      }),
    ).toBe("astro");
    expect(asked).toEqual(["astro"]);
    expect(await decide(saved(null, "astro"), async () => false)).toBeNull();
    expect(
      await decide(
        async () => null,
        async () => true,
      ),
    ).toBeNull();
    // Unknown is no.
    expect(
      await decide(saved("start"), async () => {
        throw new Error("container gone");
      }),
    ).toBeNull();
    expect(
      await decide(
        async () => {
          throw new Error("D1 unavailable");
        },
        async () => true,
      ),
    ).toBeNull();
  });

  it("does not ask the instance when the Theme's record already says no, or when no file of its framework's routes changed", async () => {
    const serving = vi.fn(async () => true);
    await syncRouteManifestFramework({ theme: saved("client"), serving });
    expect(serving).not.toHaveBeenCalled();
    // An Astro Theme whose sync changed src/routes/x only: not its routes.
    expect(
      await syncRouteManifestFramework({
        theme: saved(null, "astro"),
        changed: ["src/routes/x.tsx", "src/components/Hero.astro"],
        serving,
      }),
    ).toBeNull();
    // A Start Theme whose sync changed src/pages/x only: not its routes.
    expect(
      await syncRouteManifestFramework({
        theme: saved("start"),
        changed: ["src/pages/x.astro"],
        serving,
      }),
    ).toBeNull();
    expect(serving).not.toHaveBeenCalled();
    expect(
      await syncRouteManifestFramework({
        theme: saved(null, "astro"),
        changed: ["src/pages/about.astro"],
        serving,
      }),
    ).toBe("astro");
  });

  it("saved as start while a client-only instance serves: its record is not read and nothing is stored", async () => {
    const h = harness();
    const read = vi.fn(async () => manifestFor(FILES));
    await recordPreviewRouteManifestAfterSync({
      ...scope,
      captures: () =>
        syncRouteManifestFramework({
          theme: saved("start"),
          // The workspace of a client-only preview holds no capture hook.
          serving: async () =>
            launchedWithRouteManifestCapture({ kind: "absent" }),
        }),
      read,
      files: FILES,
      registryPages: null,
      dal: h.dal,
      log: h.log,
      wait: async () => {},
    });
    expect(read).not.toHaveBeenCalled();
    expect(h.upsert).not.toHaveBeenCalled();
    expect(h.lines).toEqual([]);
  });
});

describe("the files a sync left, as the Host judges them", () => {
  it("carries the binary files of the snapshot, so a binary route file refuses the sync's record as it does a start's", async () => {
    const files = routeSourceAfterSync({
      prepared: FILES,
      binaryPaths: ["src/routes/hero.png", "public/logo.png"],
    });
    expect(files).toEqual([
      ...FILES,
      { path: "src/routes/hero.png", binary: true },
      { path: "public/logo.png", binary: true },
    ]);
    const h = harness();
    await recordPreviewRouteManifestAfterSync({
      ...scope,
      captures: async () => "tanstack-start" as const,
      // A record keyed to the text files alone, which would otherwise pass.
      read: async () => manifestFor(FILES),
      files,
      registryPages: null,
      dal: h.dal,
      log: h.log,
      wait: async () => {},
    });
    expect(h.upsert).not.toHaveBeenCalled();
    expect(h.lines).toEqual([
      expect.objectContaining({
        status: "unavailable",
        code: "binary-route-file",
        stored: false,
      }),
    ]);
  });

  it("a binary file outside the routes directory changes nothing", async () => {
    const h = harness();
    await recordPreviewRouteManifestAfterSync({
      ...scope,
      captures: async () => "tanstack-start" as const,
      read: async () => manifestFor(FILES),
      files: routeSourceAfterSync({
        prepared: FILES,
        binaryPaths: ["public/logo.png"],
      }),
      registryPages: null,
      dal: h.dal,
      log: h.log,
      wait: async () => {},
    });
    expect(h.upsert).toHaveBeenCalledTimes(1);
  });
});

describe("the shadow comparison", () => {
  it("compares static pages only, by exact path", () => {
    expect(
      routeManifestShadowDiff(
        ["/", "/shop", "/Shop"],
        ["/", "/shop", "/about"],
      ),
    ).toEqual({ onlyInManifest: ["/Shop"], onlyInRegistry: ["/about"] });
  });

  it("lists the registry's static pages of a Start source", () => {
    expect(
      registryStaticPagePaths([
        ...FILES,
        {
          path: "src/routes/products/$handle.tsx",
          content: route("/products/$handle"),
        },
        { path: "src/components/card.tsx", content: "export {};\n" },
      ]),
    ).toEqual(["/", "/shop"]);
  });
});

describe("an Astro preview's record", () => {
  const ASTRO_FILES = [
    { path: "src/pages/index.astro", content: "<h1>home</h1>" },
    { path: "src/pages/about.astro", content: "<h1>about</h1>" },
    { path: "src/pages/[slug].astro", content: "<h1>slug</h1>" },
    { path: "src/pages/feed.xml.ts", content: "export const GET = () => new Response('');" },
  ];
  const astroManifestFor = (files: typeof ASTRO_FILES) =>
    JSON.stringify(
      astroRouteManifest({
        routes: [
          { pattern: "/about", entrypoint: "src/pages/about.astro", type: "page", origin: "project", isPrerendered: true, pathname: "/about" },
          { pattern: "/feed.xml", entrypoint: "src/pages/feed.xml.ts", type: "endpoint", origin: "project", isPrerendered: true, pathname: "/feed.xml" },
          { pattern: "/", entrypoint: "src/pages/index.astro", type: "page", origin: "project", isPrerendered: true, pathname: "/" },
          { pattern: "/[slug]", entrypoint: "src/pages/[slug].astro", type: "page", origin: "project", isPrerendered: false },
        ],
        generatorVersion: managedAstroRouteGeneratorVersion(),
        inputDigest: routeManifestInputDigest({
          framework: "astro",
          generatorVersion: managedAstroRouteGeneratorVersion(),
          config: null,
          files,
        }),
      }),
    );

  it("is stored as Astro's, and compared with the Astro route registry", async () => {
    const h = harness();
    const capture = judgeAstroRouteManifest({
      text: astroManifestFor(ASTRO_FILES),
      files: ASTRO_FILES,
    });
    const registryPages = vi.fn((framework: string) =>
      registryStaticPagePaths(ASTRO_FILES, framework as "astro"),
    );
    await recordPreviewRouteManifest({
      ...scope,
      when: "start",
      capture,
      registryPages,
      dal: h.dal,
      log: h.log,
    });
    expect(h.upsert).toHaveBeenCalledExactlyOnceWith({
      themeId: "theme",
      framework: "astro",
      inputDigest: (capture as Extract<RouteManifestCapture, { status: "ok" }>)
        .inputDigest,
      generatorVersion: managedAstroRouteGeneratorVersion(),
      manifestJson: astroManifestFor(ASTRO_FILES),
    });
    expect(registryPages).toHaveBeenCalledWith("astro");
    expect(h.lines).toEqual([
      expect.objectContaining({
        status: "ok",
        stored: true,
        manifestPages: 2,
        registryPages: 2,
        onlyInManifest: [],
        onlyInRegistry: [],
      }),
    ]);
  });

  it("after a sync, is judged as Astro's against the files the sync left", async () => {
    const h = harness();
    const next = [
      ...ASTRO_FILES,
      { path: "src/pages/contact.astro", content: "<h1>contact</h1>" },
    ];
    const reads = [astroManifestFor(ASTRO_FILES), astroManifestFor(next)];
    await recordPreviewRouteManifestAfterSync({
      ...scope,
      captures: async () => "astro" as const,
      read: async () => reads.shift() ?? null,
      files: next,
      registryPages: null,
      dal: h.dal,
      log: h.log,
      wait: async () => {},
    });
    expect(h.upsert).toHaveBeenCalledTimes(1);
    expect(h.upsert).toHaveBeenCalledWith(
      expect.objectContaining({ framework: "astro" }),
    );
    expect(h.lines).toEqual([
      expect.objectContaining({ when: "sync", status: "ok", stored: true }),
    ]);
  });

  it("a Start record in an Astro workspace is refused and never stored", async () => {
    const h = harness();
    await recordPreviewRouteManifestAfterSync({
      ...scope,
      captures: async () => "astro" as const,
      read: async () => manifestFor(FILES),
      files: FILES,
      registryPages: null,
      dal: h.dal,
      log: h.log,
      wait: async () => {},
    });
    expect(h.upsert).not.toHaveBeenCalled();
    expect(h.lines).toEqual([
      expect.objectContaining({ status: "refused", stored: false }),
    ]);
  });

  it("lists the Astro registry's static pages: no endpoint, no dynamic route", () => {
    expect(registryStaticPagePaths(ASTRO_FILES, "astro")).toEqual([
      "/",
      "/about",
    ]);
  });
});
