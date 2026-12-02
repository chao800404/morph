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
  judgeStartRouteManifest,
  MANAGED_START_ROUTE_CONFIG,
  ROUTE_MANIFEST_HOOKS_PATH,
  routeManifestWorkspaceFiles,
  MANAGED_START_ROUTE_GENERATOR_VERSION,
  type RouteManifestCapture,
} from "../theme-framework/route-manifest-container";
import { routeManifestInputDigest } from "../theme-framework/route-manifest";
import {
  launchedWithRouteManifestCapture,
  PREVIEW_ROUTE_MANIFEST_LOG_PREFIX,
  syncRecordsRouteManifest,
  previewRecordsRouteManifest,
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
      captures: async () => true,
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
      captures: async () => true,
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
        captures: async () => true,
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
      captures: async () => true,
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

describe("a sync records only where a start would: a Start Theme in the Start preview", () => {
  it("is the start's own condition", () => {
    const captures = (
      framework: string | null,
      recorded: string | null,
      deployment?: string,
    ) =>
      previewRecordsRouteManifest({
        framework,
        recordedPreviewRuntime: recorded,
        deploymentPreviewRuntime: deployment,
      });
    expect(captures("tanstack-start", "start")).toBe(true);
    expect(captures(null, "start")).toBe(true);
    expect(captures("tanstack-start", null, "start")).toBe(true);
    // Client-only Start previews run no generator.
    expect(captures("tanstack-start", "client")).toBe(false);
    expect(captures("tanstack-start", null)).toBe(false);
    expect(captures("tanstack-start", "client", "start")).toBe(false);
    // Another framework's Theme is never recorded as Start's.
    expect(captures("astro", "start")).toBe(false);
    expect(captures("astro", null, "start")).toBe(false);
    expect(captures("unknown-framework", "start")).toBe(false);
  });

  it("an Astro Theme syncing src/routes/x stores nothing, and its record is not even read", async () => {
    for (const [framework, runtime] of [
      ["astro", "start"],
      ["tanstack-start", "client"],
    ] as const) {
      const h = harness();
      // A record the Theme put there itself, valid for these files.
      const read = vi.fn(async () => manifestFor(FILES));
      await recordPreviewRouteManifestAfterSync({
        ...scope,
        captures: async () =>
          previewRecordsRouteManifest({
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

  const saved =
    (runtime: string | null, framework: string | null = null) =>
    async () => ({ framework, recordedPreviewRuntime: runtime });

  it("needs both: the Theme's record says Start, and the serving instance was launched with the capture", async () => {
    const decide = (
      theme: () => Promise<{
        framework: string | null;
        recordedPreviewRuntime: string | null;
      } | null>,
      serving: () => Promise<boolean>,
    ) => syncRecordsRouteManifest({ theme, serving });
    expect(await decide(saved("start"), async () => true)).toBe(true);
    // Saved as start a moment ago; the client-only preview is still serving.
    expect(await decide(saved("start"), async () => false)).toBe(false);
    // Saved back to client; the Start preview is still serving.
    expect(await decide(saved("client"), async () => true)).toBe(false);
    expect(await decide(saved("start", "astro"), async () => true)).toBe(false);
    expect(
      await decide(
        async () => null,
        async () => true,
      ),
    ).toBe(false);
    // Unknown is no.
    expect(
      await decide(saved("start"), async () => {
        throw new Error("container gone");
      }),
    ).toBe(false);
    expect(
      await decide(
        async () => {
          throw new Error("D1 unavailable");
        },
        async () => true,
      ),
    ).toBe(false);
  });

  it("does not ask the instance when the Theme's record already says no", async () => {
    const serving = vi.fn(async () => true);
    await syncRecordsRouteManifest({ theme: saved("client"), serving });
    expect(serving).not.toHaveBeenCalled();
  });

  it("saved as start while a client-only instance serves: its record is not read and nothing is stored", async () => {
    const h = harness();
    const read = vi.fn(async () => manifestFor(FILES));
    await recordPreviewRouteManifestAfterSync({
      ...scope,
      captures: () =>
        syncRecordsRouteManifest({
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
      captures: async () => true,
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
      captures: async () => true,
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
