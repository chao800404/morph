// @vitest-environment node
import { createHash } from "node:crypto";
import {
  heldThemeBuildResult,
  type HeldThemeBuildRunnerResult,
} from "./theme-build-artifact-file.test-support";
import { describe, expect, it } from "vitest";
import { noisyPng } from "../theme-image.test-support";
import type { StorefrontThemeBuildDTO } from "../dto/storefront-theme-build.dto";
import type { StorefrontThemeRevisionDTO } from "../dto/storefront-theme-file.dto";
import {
  DYNAMIC_READING_PAGE,
  SEALED_CASES,
  VALUE_DEFAULT,
  VALUE_SEALED,
  astroConfig,
  astroThemeFiles,
  collectionThemeFiles,
  sealedSnapshot,
} from "../theme-framework/astro-native-prerender.fixtures";
import type { StorefrontCollectionsContent } from "../collections/collection-read";
import {
  CloudflareR2ThemeBuildArtifactStore,
  type R2BucketLike,
} from "./cloudflare-r2-theme-build-artifact-store";
import { themeBuildArtifactFromBytes } from "./theme-build-artifact-file";
import { verifyStaticAstroRelease } from "../service/astro-static-release";
import { serveStaticAstro } from "../service/astro-static-response";
import { planThemeWorkerDeployment } from "../service/theme-worker-deployment-plan";
import {
  astro75ToolchainInstalled,
  astroToolchainInstalled,
} from "../theme-framework/astro-native-prerender.test-support";
import {
  themeToolchainForFramework,
  themeToolchainsForFramework,
} from "../theme-framework/theme-toolchains";
import { selectThemeToolchain } from "../theme-framework/theme-toolchain-selection";
import { LocalViteThemeBuildRunner } from "./local-vite-theme-build-runner";
import { materializeThemeBuildInput } from "./theme-build-materializer";

/**
 * A native Astro build through the build runner, for real (docs/astro-theme-plan.md
 * A4): the input as the materializer makes it, the pinned Astro toolchain,
 * the two passes that prove whether the artifact depends on content, the
 * records decided by `nativeBuildResult`, and the artifact collected by the
 * 5.2 rules. The toolchain check is astro-native-prerender.build.test.ts's.
 */
const BUILD = { timeout: 300_000 };

type Files = ReturnType<typeof astroThemeFiles>;

/** Binary files as a revision holds them: by digest, apart from the source. */
function binarySnapshot(binaries: readonly { path: string; bytes: Uint8Array }[]) {
  const byDigest = new Map<string, Uint8Array>();
  const entries = binaries.map(({ path, bytes }) => {
    const digest = createHash("sha256").update(bytes).digest("hex");
    byDigest.set(digest, bytes);
    return {
      path,
      encoding: "binary",
      blobDigest: digest,
      sizeBytes: bytes.byteLength,
      mimeType: "image/png",
      isEntry: false,
    };
  });
  return {
    entries,
    readBinaryFile: async (digest: string) => byDigest.get(digest)!,
  };
}

function astroInput(
  id: string,
  files: Files,
  sealed: readonly string[] | null,
  binaries: readonly { path: string; bytes: Uint8Array }[] = [],
  toolchainId: string = themeToolchainForFramework("astro").id,
  collections?: StorefrontCollectionsContent,
) {
  const snapshot = sealed
    ? { ...sealedSnapshot(sealed), ...(collections ? { collections } : {}) }
    : undefined;
  const binary = binarySnapshot(binaries);
  const input = materializeThemeBuildInput({
    build: {
      id,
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
      toolchainId,
    } as StorefrontThemeBuildDTO,
    revision: {
      id: "rev",
      storefrontId: "store",
      themeId: "theme",
      revisionNumber: 1,
      snapshot: [
        ...files.map((file) => ({ path: file.path, content: file.content })),
        ...binary.entries,
      ],
    } as unknown as StorefrontThemeRevisionDTO,
    ...(snapshot
      ? {
          contentSnapshot: {
            ...snapshot,
            storefrontId: "store",
            themeId: "theme",
          },
        }
      : {}),
    astroThemes: true,
  });
  return { ...input, readBinaryFile: binary.readBinaryFile };
}

const run = (
  input: ReturnType<typeof astroInput>,
  options: { astroThemes?: boolean } = { astroThemes: true },
) =>
  heldThemeBuildResult(new LocalViteThemeBuildRunner({
    maxDurationMs: 240_000,
    ...options,
  }).run(input));

const text = (content: string | Uint8Array | undefined) =>
  content === undefined
    ? undefined
    : typeof content === "string"
      ? content
      : new TextDecoder().decode(content);

const file = (result: HeldThemeBuildRunnerResult, path: string) => {
  if (!result.success) throw new Error(result.errorMessage);
  return text(result.artifacts.find((artifact) => artifact.path === path)?.content);
};

describe.skipIf(!astroToolchainInstalled)("a native Astro build in the build runner", () => {
  it("emits a sealed static site without a Worker or deployment files", BUILD, async () => {
    const config = astroConfig().replace('output: "server"', 'output: "static"');
    const result = await run(astroInput(
      "astro-static", astroThemeFiles({ config, plain: true }).filter(({ path }) => path !== "src/pages/ssr.astro"), ["/about"],
    ));
    if (!result.success) throw new Error(result.errorMessage);
    expect(result.contentDependency).toBe("dependent");
    expect(result.manifestJson.artifactEntry).toBe("runtime/client/index.html");
    expect(result.manifestJson.metadata).toMatchObject({
      framework: "astro", runtime: "static", clientAssetsDirectory: "runtime/client",
    });
    expect(result.manifestJson.metadata).not.toHaveProperty("workerEntry");
    for (const page of ["runtime/client/index.html", "runtime/client/about/index.html"]) {
      expect(file(result, page)).toContain(VALUE_SEALED);
      expect(file(result, page)).not.toContain(VALUE_DEFAULT);
    }
    for (const artifact of result.artifacts) {
      expect(artifact.path).toMatch(/^runtime\/client\//);
      expect(artifact.path).not.toMatch(/wrangler|_headers|\.prerender/);
    }
  });

  it(
    "emits a sealed static site with collection dynamic pages, serves published and Chinese slugs in Build Preview and public, and 404s drafts",
    BUILD,
    async () => {
      const staticFiles = collectionThemeFiles()
        .filter(({ path }) => path !== "src/pages/ssr.astro")
        .map((entry) =>
          entry.path === "astro.config.mjs"
            ? {
                ...entry,
                content: entry.content.replace(
                  'output: "server"',
                  'output: "static"',
                ),
              }
            : entry,
        );
      const input = astroInput(
        "astro-static-collections",
        staticFiles,
        [],
        [],
        themeToolchainForFramework("astro").id,
        { cases: [...SEALED_CASES] },
      );
      const result = await run(input);
      if (!result.success) throw new Error(result.errorMessage);
      expect(result.contentDependency).toBe("dependent");
      expect(result.manifestJson.metadata).toMatchObject({
        framework: "astro",
        runtime: "static",
        clientAssetsDirectory: "runtime/client",
      });
      expect(result.manifestJson.metadata).not.toHaveProperty("workerEntry");
      expect(file(result, "runtime/client/works/index.html")).toContain("CASE-TITLE-A");
      expect(file(result, "runtime/client/works/index.html")).toContain("CASE-TITLE-二");
      expect(file(result, "runtime/client/works/a/index.html")).toContain("CASE-TITLE-A");
      expect(file(result, "runtime/client/works/案例二/index.html")).toContain("CASE-TITLE-二");

      // Persist through R2 store, verify static release integrity, and serve
      // through serveStaticAstro for both Build Preview and public production.
      const objects = new Map<string, Uint8Array>();
      const r2Bucket: R2BucketLike = {
        get: async (key) => {
          const bytes = objects.get(key);
          if (!bytes) return null;
          return {
            body: null,
            size: bytes.byteLength,
            httpEtag: `etag-${bytes.byteLength}`,
            arrayBuffer: async () =>
              bytes.buffer.slice(
                bytes.byteOffset,
                bytes.byteOffset + bytes.byteLength,
              ) as ArrayBuffer,
            text: async () => new TextDecoder().decode(bytes),
          };
        },
        head: async (key) => {
          const bytes = objects.get(key);
          if (!bytes) return null;
          return { size: bytes.byteLength, httpEtag: `etag-${bytes.byteLength}` };
        },
        put: async (key, value, options) => {
          if (options?.onlyIf?.etagDoesNotMatch === "*" && objects.has(key)) {
            return null;
          }
          const bytes =
            typeof value === "string"
              ? new TextEncoder().encode(value)
              : ArrayBuffer.isView(value)
                ? new Uint8Array(value.buffer, value.byteOffset, value.byteLength)
                : new Uint8Array(value as ArrayBuffer);
          objects.set(key, new Uint8Array(bytes));
          return { key, size: bytes.byteLength, httpEtag: `etag-${bytes.byteLength}` };
        },
        delete: async (keys) => {
          for (const key of Array.isArray(keys) ? keys : [keys]) {
            objects.delete(key);
          }
        },
      };
      const store = new CloudflareR2ThemeBuildArtifactStore({ r2Bucket });
      const persisted = await store.persistBuildArtifacts({
        build: {
          id: input.buildId,
          storefrontId: input.storefrontId,
          themeId: input.themeId,
          sourceRevisionId: input.sourceRevisionId,
          status: "building",
          inputHash: input.inputHash,
          compilerId: input.compilerId,
          compilerVersion: input.compilerVersion,
          framework: "astro",
          contentPublicationId: input.contentSnapshot!.publicationId,
          artifactPrefix: null,
          startedAt: "2026-12-17T00:00:00.000Z",
          createdAt: "2026-12-17T00:00:00.000Z",
        } as StorefrontThemeBuildDTO,
        buildInput: input,
        artifacts: result.artifacts.map((artifact) =>
          themeBuildArtifactFromBytes({
            path: artifact.path,
            content: artifact.content,
            mimeType: artifact.mimeType,
          }),
        ),
        runnerManifest: result.manifestJson,
      });

      await verifyStaticAstroRelease({
        enabled: true,
        bucket: r2Bucket,
        build: {
          id: input.buildId,
          storefrontId: input.storefrontId,
          themeId: input.themeId,
          sourceRevisionId: input.sourceRevisionId,
          compilerId: input.compilerId,
          status: "succeeded",
          contentDependency: result.contentDependency,
          contentPublicationId: input.contentSnapshot!.publicationId,
          artifactPrefix: persisted.artifactPrefix,
          manifestJson: persisted.manifest,
        },
        release: {
          storefrontId: input.storefrontId,
          themeId: input.themeId,
          sourceRevisionId: input.sourceRevisionId,
          themeBuildId: input.buildId,
          contentPublicationId: input.contentSnapshot!.publicationId,
        },
      });

      const resolved = {
        manifest: persisted.manifest,
        artifactPrefix: persisted.artifactPrefix,
        releaseId: "rel-1",
        bucket: r2Bucket,
        enabled: true,
      };
      const previewA = await serveStaticAstro(
        new Request("https://preview.example/works/a/"),
        { ...resolved, preview: true },
      );
      const publicA = await serveStaticAstro(
        new Request("https://shop.example/works/a/"),
        resolved,
      );
      expect(previewA.status).toBe(200);
      expect(publicA.status).toBe(200);
      const previewAHtml = await previewA.text();
      const publicAHtml = await publicA.text();
      expect(previewAHtml).toBe(publicAHtml);
      expect(publicAHtml).toContain("CASE-TITLE-A");

      const chineseUrl = `https://shop.example/works/${encodeURIComponent("案例二")}/`;
      const publicChinese = await serveStaticAstro(new Request(chineseUrl), resolved);
      expect(publicChinese.status).toBe(200);
      expect(await publicChinese.text()).toContain("CASE-TITLE-二");

      const draftResp = await serveStaticAstro(
        new Request("https://shop.example/works/draft-c/"),
        resolved,
      );
      expect(draftResp.status).toBe(404);
    },
  );

  it(
    "seals shared layout content for expanded collection paths so [slug].astro can call morph.layouts.get with Astro.url.pathname",
    BUILD,
    async () => {
      const baseSnapshot = sealedSnapshot([]);
      const layoutFiles = collectionThemeFiles({
        extra: [
          {
            path: "src/layouts/SiteLayout.astro",
            content: `---
import { morph } from "@morph/sdk/astro";
const layout = await morph.layouts.get("default", { path: Astro.url.pathname });
const brand = (layout.header as { brand?: string } | undefined)?.brand ?? "LAYOUT-DEFAULT";
---
<html><body><header>{brand}</header><slot /></body></html>
`,
          },
        ],
      })
        .filter(({ path }) => path !== "src/pages/ssr.astro")
        .map((entry) => {
          if (entry.path === "astro.config.mjs") {
            return {
              ...entry,
              content: entry.content.replace(
                'output: "server"',
                'output: "static"',
              ),
            };
          }
          if (entry.path === "src/pages/works/[slug].astro") {
            return {
              ...entry,
              content: `---
import { getCollection } from "astro:content";
import SiteLayout from "../../layouts/SiteLayout.astro";
export async function getStaticPaths() {
  const items = await getCollection("cases");
  return items.map((entry) => ({ params: { slug: entry.id }, props: { entry } }));
}
const { entry } = Astro.props;
---
<SiteLayout><h1>{entry.data.title}</h1></SiteLayout>
`,
            };
          }
          return entry;
        });

      const input = materializeThemeBuildInput({
        build: {
          id: "astro-static-collections-layout",
          storefrontId: "store",
          themeId: "theme",
          sourceRevisionId: "rev",
          status: "queued",
          inputHash: null,
          compilerId: null,
          compilerVersion: null,
          contentPublicationId: baseSnapshot.publicationId,
          framework: "astro",
          inputHashFormat: 2,
          toolchainId: themeToolchainForFramework("astro").id,
        } as StorefrontThemeBuildDTO,
        revision: {
          id: "rev",
          storefrontId: "store",
          themeId: "theme",
          revisionNumber: 1,
          snapshot: layoutFiles.map((f) => ({ path: f.path, content: f.content })),
        } as unknown as StorefrontThemeRevisionDTO,
        contentSnapshot: {
          ...baseSnapshot,
          storefrontId: "store",
          themeId: "theme",
          documents: [
            ...baseSnapshot.documents,
            {
              item: {
                id: "item-layout-static",
                publicationId: baseSnapshot.publicationId,
                itemType: "template",
                contentId: "layout-default",
                revisionId: "rev-layout-default",
                metadata: { templateType: "layout" },
              },
              document: {
                version: 1,
                sections: [
                  {
                    id: "header",
                    type: "Header",
                    enabled: true,
                    props: { brand: "LAYOUT-SEALED-BANNER" },
                  },
                ],
              },
            },
          ],
          collections: { cases: [...SEALED_CASES] },
        },
        astroThemes: true,
      });

      const result = await run({
        ...input,
        readBinaryFile: async () => new Uint8Array(),
      });
      if (!result.success) throw new Error(result.errorMessage);
      expect(file(result, "runtime/client/works/a/index.html")).toContain(
        "LAYOUT-SEALED-BANNER",
      );
      expect(file(result, "runtime/client/works/a/index.html")).toContain(
        "CASE-TITLE-A",
      );
      expect(file(result, "runtime/client/works/案例二/index.html")).toContain(
        "LAYOUT-SEALED-BANNER",
      );
      expect(file(result, "runtime/client/works/案例二/index.html")).toContain(
        "CASE-TITLE-二",
      );
      expect(
        result.artifacts.some(
          (artifact) => artifact.path === "runtime/client/works/draft-c/index.html",
        ),
      ).toBe(false);
    },
  );

  it(
    "still refuses an output: static Theme with a rest route",
    BUILD,
    async () => {
      const config = astroConfig().replace('output: "server"', 'output: "static"');
      const result = await run(
        astroInput(
          "astro-static-unproven-dynamic",
          astroThemeFiles({
            config,
            plain: true,
            extra: [
              {
                path: "src/pages/blog/[...slug].astro",
                content:
                  "---\nexport function getStaticPaths() { return [{ params: { slug: 'x' } }]; }\n---\n<html><body>X</body></html>\n",
              },
            ],
          }).filter(({ path }) => path !== "src/pages/ssr.astro"),
          ["/about"],
        ),
      );
      expect(result.success).toBe(false);
      if (result.success) return;
      expect(result.errorMessage).toContain("ASTRO_STATIC_ROUTE_UNSUPPORTED");
    },
  );

  it(
    "prerenders the sealed content and proves the artifact depends on it",
    BUILD,
    async () => {
      const result = await run(
        astroInput("astro-runner", astroThemeFiles({ plain: true }), ["/about"]),
      );
      if (!result.success) throw new Error(result.errorMessage);
      // The first pass, with no content, stopped on a read; the second sealed it.
      expect(result.contentDependency).toBe("dependent");
      for (const page of ["runtime/client/index.html", "runtime/client/about/index.html"]) {
        expect(file(result, page)).toContain(VALUE_SEALED);
        expect(file(result, page)).not.toContain(VALUE_DEFAULT);
      }
      expect(result.manifestJson.artifactEntry).toBe("runtime/server/entry.mjs");
      expect(result.manifestJson.metadata).toMatchObject({
        framework: "astro",
        build: "native",
        runtime: "cloudflare-worker",
        workerEntry: "runtime/server/entry.mjs",
      });
      const paths = result.artifacts.map((artifact) => artifact.path);
      expect(paths).toContain("runtime/server/entry.mjs");
      expect(paths.some((path) => path.includes(".morph"))).toBe(false);
      expect(paths.some((path) => path.includes(".prerender"))).toBe(false);
      const server = result.artifacts
        .filter((artifact) => artifact.path.startsWith("runtime/server/"))
        .map((artifact) => text(artifact.content))
        .join("\n");
      expect(server).not.toContain(VALUE_SEALED);
      expect(server).not.toContain("__MORPH_ASTRO_PRERENDER_WRAPPER__");
    },
  );

  it(
    "proves an artifact independent when nothing prerendered reads content",
    BUILD,
    async () => {
      const files = astroThemeFiles({ pages: [], plain: true });
      const result = await run(astroInput("astro-runner-plain", files, ["/plain"]));
      if (!result.success) throw new Error(result.errorMessage);
      expect(result.contentDependency).toBe("independent");
      expect(file(result, "runtime/client/plain/index.html")).toContain(
        "A3-PLAIN-PAGE",
      );
    },
  );

  it(
    "fails when a prerendered page reads content and nothing is sealed",
    BUILD,
    async () => {
      const result = await run(
        astroInput("astro-runner-unsealed", astroThemeFiles(), null),
      );
      expect(result).toMatchObject({
        success: false,
        diagnosticsJson: { stage: "prerender-content" },
      });
      if (!result.success) {
        expect(result.errorMessage).toMatch(
          /^NATIVE_PRERENDER_CONTENT_UNAVAILABLE: .*NATIVE_PRERENDER_NO_CONTENT_SNAPSHOT/,
        );
      }
    },
  );

  it(
    "declares the adapter's default SESSION store as the site's own KV",
    BUILD,
    async () => {
      // The adapter's defaults, as an official example ships them: no
      // `session: false`, so the build adds a SESSION KV binding.
      const config = `import { defineConfig } from "astro/config";
import cloudflare from "@astrojs/cloudflare";
export default defineConfig({
  output: "server",
  adapter: cloudflare({ imageService: "passthrough" }),
  devToolbar: { enabled: false },
  telemetry: false,
});
`;
      const result = await run(
        astroInput("astro-runner-session", astroThemeFiles({ config, pages: [], plain: true }), null),
      );
      if (!result.success) throw new Error(result.errorMessage);
        expect(result.manifestJson).toMatchObject({
          metadata: { siteBindings: { bindings: [{ name: "SESSION", type: "kv" }] } },
        });
    },
  );

  it(
    "is refused for a package the toolchain does not approve",
    BUILD,
    async () => {
      // Installed in the toolchain (Astro depends on it), not approved.
      const page = `---
import { z } from "zod";
export const prerender = true;
const ok = z.string().parse("x");
---
<p>{ok}</p>
`;
      const result = await run(
        astroInput(
          "astro-runner-guard",
          astroThemeFiles({
            pages: [],
            extra: [{ path: "src/pages/zod.astro", content: page }],
          }),
          null,
        ),
      );
      expect(result.success).toBe(false);
      if (!result.success) {
        expect(result.errorMessage).toContain(
          'UNAPPROVED_DEPENDENCY: Theme imports "zod"',
        );
      }
    },
  );

  // A Vite Web Worker is its own bundle, built with `worker.plugins` only;
  // the guard of the main graphs runs there too.
  const WORKER_PAGE = `---
export const prerender = true;
---
<html><body><button id="go">go</button>
<script>
import ProbeWorker from "../workers/probe?worker";
document.getElementById("go")?.addEventListener("click", () => new ProbeWorker());
</script>
</body></html>
`;
  const workerFiles = (worker: string, config?: string) =>
    astroThemeFiles({
      ...(config ? { config } : {}),
      pages: [],
      extra: [
        { path: "src/pages/worker.astro", content: WORKER_PAGE },
        { path: "src/workers/probe.ts", content: worker },
        {
          path: "src/workers/label.ts",
          content: 'export const WORKER_LABEL = "astro-worker-guard-allowed-probe";\n',
        },
      ],
    });

  it(
    "refuses a Web Worker that imports a package the toolchain does not approve",
    BUILD,
    async () => {
      const result = await run(
        astroInput(
          "astro-runner-worker-guard",
          workerFiles(`import { z } from "zod";
self.onmessage = (event: MessageEvent) => self.postMessage(z.string().safeParse(event.data).success);
`),
          null,
        ),
      );
      expect(result.success).toBe(false);
      if (!result.success) {
        expect(result.errorMessage).toContain(
          'UNAPPROVED_DEPENDENCY: Theme imports "zod"',
        );
      }
    },
  );

  it(
    "refuses an unapproved package the Theme's own pre-ordered worker resolver hands a worker",
    BUILD,
    async () => {
      // The Theme's config may carry worker plugins. This one answers a
      // made-up name with an unapproved package's file, ordered "pre" at both
      // levels; it is still the guard that decides.
      const config = `import { createRequire } from "node:module";
import { defineConfig } from "astro/config";
import cloudflare from "@astrojs/cloudflare";
const zod = createRequire(import.meta.url).resolve("zod");
export default defineConfig({
  output: "server",
  adapter: cloudflare({ imageService: "passthrough", inspectorPort: false }),
  session: false,
  devToolbar: { enabled: false },
  telemetry: false,
  vite: {
    worker: {
      plugins: () => [
        {
          name: "theme-pre-resolver",
          enforce: "pre",
          resolveId: {
            order: "pre",
            handler(source) {
              return source === "sneaky-package" ? zod : null;
            },
          },
        },
      ],
    },
  },
});
`;
      const result = await run(
        astroInput(
          "astro-runner-worker-resolver",
          workerFiles(
            `import { z } from "sneaky-package";
self.onmessage = (event: MessageEvent) => self.postMessage(z.string().safeParse(event.data).success);
`,
            config,
          ),
          null,
        ),
      );
      expect(result.success).toBe(false);
      if (!result.success) {
        expect(result.errorMessage).toContain("UNAPPROVED_DEPENDENCY:");
        expect(result.errorMessage).toContain('"zod"');
      }
    },
  );

  it(
    "refuses a Web Worker whose entry is an unapproved package's file",
    BUILD,
    async () => {
      const page = `---
export const prerender = true;
---
<html><body><button id="go">go</button>
<script>
document.getElementById("go")?.addEventListener("click", () =>
  new Worker(new URL("../../node_modules/zod/index.js", import.meta.url), { type: "module" }),
);
</script>
</body></html>
`;
      const result = await run(
        astroInput(
          "astro-runner-worker-entry",
          astroThemeFiles({
            pages: [],
            extra: [{ path: "src/pages/worker.astro", content: page }],
          }),
          null,
        ),
      );
      expect(result.success).toBe(false);
      if (!result.success) {
        expect(result.errorMessage).toContain(
          'in package "zod", which is not an approved dependency.',
        );
      }
    },
  );

  it(
    "refuses a Web Worker asset URL that resolves outside the workspace",
    BUILD,
    async () => {
      const result = await run(
        astroInput(
          "astro-runner-worker-asset",
          workerFiles(`const hosts = new URL("${"../".repeat(24)}etc/hosts", import.meta.url);
self.onmessage = () => self.postMessage(hosts.href);
`),
          null,
        ),
      );
      expect(result.success).toBe(false);
      if (!result.success) {
        expect(result.errorMessage).toMatch(
          /WORKER_ASSET_URL_UNSUPPORTED:|WORKSPACE_PATH_ESCAPE:/,
        );
      }
    },
  );

  it(
    "refuses a stylesheet in a Web Worker before its @import is read",
    BUILD,
    async () => {
      const files = [
        ...workerFiles(`import styles from "./probe.css?inline";
self.onmessage = () => self.postMessage(styles);
`),
        { path: "src/workers/probe.css", content: '@import "zod/package.json";\n' },
      ];
      const result = await run(astroInput("astro-runner-worker-css", files, null));
      expect(result.success).toBe(false);
      if (!result.success) {
        expect(result.errorMessage).toContain("WORKER_CSS_UNSUPPORTED:");
      }
    },
  );

  it(
    "still builds a Web Worker that imports its own module",
    BUILD,
    async () => {
      const result = await run(
        astroInput(
          "astro-runner-worker-allowed",
          workerFiles(`import { WORKER_LABEL } from "./label";
self.onmessage = (event: MessageEvent) => self.postMessage(WORKER_LABEL + String(event.data));
`),
          null,
        ),
      );
      if (!result.success) throw new Error(result.errorMessage);
      expect(
        result.artifacts.some(
          (artifact) =>
            artifact.path.startsWith("runtime/client/") &&
            artifact.path.endsWith(".js") &&
            (text(artifact.content) ?? "").includes("astro-worker-guard-allowed-probe"),
        ),
        result.artifacts.map((artifact) => artifact.path).join("\n"),
      ).toBe(true);
    },
  );

  it(
    "processes an image kept under src/ with imageService \"compile\"",
    BUILD,
    async () => {
      // docs/astro-theme-plan.md 5.2.5: the build-time image pipeline 5.2
      // could not verify while a revision had nowhere to keep the image.
      const config = `import { defineConfig } from "astro/config";
import cloudflare from "@astrojs/cloudflare";
export default defineConfig({
  output: "server",
  adapter: cloudflare({ imageService: "compile" }),
  session: false,
  devToolbar: { enabled: false },
  telemetry: false,
});
`;
      const page = `---
import { Image } from "astro:assets";
import hero from "../assets/hero.png";
export const prerender = true;
---
<html><body><Image src={hero} alt="hero" width={32} height={24} /></body></html>
`;
      const result = await run(
        astroInput(
          "astro-runner-compile-image",
          astroThemeFiles({
            config,
            pages: [],
            extra: [{ path: "src/pages/photo.astro", content: page }],
          }),
          null,
          [{ path: "src/assets/hero.png", bytes: noisyPng(64, 48) }],
        ),
      );
      if (!result.success) throw new Error(result.errorMessage);
      const variants = result.artifacts
        .map((artifact) => artifact.path)
        .filter((path) => /^runtime\/client\/_astro\/hero\.[\w-]+\.webp$/.test(path));
      expect(variants.length, result.artifacts.map((a) => a.path).join("\n")).toBeGreaterThan(0);
      const html = file(result, "runtime/client/photo/index.html");
      expect(html).toMatch(/<img[^>]+src="\/_astro\/hero\.[\w-]+\.webp"/);
      expect(html).toContain('width="32"');
      // The source image is the build's input, never part of what it serves.
      expect(
        result.artifacts.some((artifact) => artifact.path.includes("src/assets")),
      ).toBe(false);
    },
  );

  it(
    "builds a project with no Wrangler config, on the adapter's defaults",
    BUILD,
    async () => {
      const files = astroThemeFiles().filter(
        (entry) => entry.path !== "wrangler.jsonc",
      );
      const result = await run(
        astroInput("astro-runner-no-wrangler", files, ["/about"]),
      );
      if (!result.success) throw new Error(result.errorMessage);
      expect(file(result, "runtime/client/about/index.html")).toContain(
        VALUE_SEALED,
      );
      const worker = JSON.parse(file(result, "runtime/server/wrangler.json")!) as {
        main?: string;
        compatibility_date?: string;
      };
      expect(worker.main).toBe("entry.mjs");
      expect(worker.compatibility_date).toMatch(/^\d{4}-\d{2}-\d{2}$/);
      // Miniflare's state from the prerender stays in the workspace.
      expect(
        result.artifacts.some((artifact) => artifact.path.includes(".wrangler")),
      ).toBe(false);
    },
  );

  it(
    "is refused for a file outside the workspace",
    BUILD,
    async () => {
      // From src/pages/ in the runner's workspace (.morph-builds/<pass>/),
      // four levels up is this checkout's own package.json.
      const page = `---
import pkg from "../../../../package.json";
export const prerender = true;
---
<p>{pkg.name}</p>
`;
      const result = await run(
        astroInput(
          "astro-runner-escape",
          astroThemeFiles({
            pages: [],
            extra: [{ path: "src/pages/escape.astro", content: page }],
          }),
          null,
        ),
      );
      expect(result.success).toBe(false);
      if (!result.success) {
        expect(result.errorMessage).toContain(
          'WORKSPACE_PATH_ESCAPE: Import "../../../../package.json" resolves outside the Theme.',
        );
      }
    },
  );

  it(
    "lets Astro's own virtual modules through the import guard",
    BUILD,
    async () => {
      const page = `---
import { getImage } from "astro:assets";
import { defineMiddleware } from "astro:middleware";
export const prerender = true;
const kinds = [typeof getImage, typeof defineMiddleware].join(",");
---
<p>virtual:{kinds}</p>
`;
      const result = await run(
        astroInput(
          "astro-runner-virtual",
          astroThemeFiles({
            pages: [],
            extra: [{ path: "src/pages/virtual.astro", content: page }],
          }),
          null,
        ),
      );
      expect(file(result, "runtime/client/virtual/index.html")).toContain(
        "virtual:function,function",
      );
    },
  );

  it(
    "is refused without the server's Astro switch, before any workspace",
    BUILD,
    async () => {
      const result = await run(
        astroInput("astro-runner-off", astroThemeFiles(), ["/about"]),
        {},
      );
      expect(result).toMatchObject({
        success: false,
        diagnosticsJson: { stage: "framework" },
      });
    },
  );

  it(
    "keeps trailingSlash the author chose, with the sealed content",
    BUILD,
    async () => {
      const result = await run(
        astroInput(
          "astro-runner-always",
          astroThemeFiles({ config: astroConfig('trailingSlash: "always",') }),
          ["/about"],
        ),
      );
      expect(file(result, "runtime/client/about/index.html")).toContain(VALUE_SEALED);
    },
  );

  it(
    "builds, persists to R2, and plans production publish for a dynamic getStaticPaths route over imported src/ JSON alongside sealed pages",
    BUILD,
    async () => {
      const cases = [
        { slug: "first-case", title: "CASE-TITLE-FIRST" },
        { slug: "第二個案例", title: "CASE-TITLE-SECOND" },
      ];
      const input = astroInput(
        "astro-runner-json-static-paths",
        astroThemeFiles({
          plain: true,
          extra: [
            {
              path: "src/data/cases.json",
              content: JSON.stringify(cases),
            },
            {
              path: "src/pages/works/[slug].astro",
              content: `---
import cases from "../../data/cases.json";
export const prerender = true;
export function getStaticPaths() {
  return cases.map((item) => ({
    params: { slug: item.slug },
    props: { title: item.title },
  }));
}
const { title } = Astro.props;
---
<html><body><h1>{title}</h1></body></html>
`,
            },
          ],
        }),
        ["/about"],
      );
      const result = await run(input);
      if (!result.success) throw new Error(result.errorMessage);
      expect(result.contentDependency).toBe("dependent");
      expect(file(result, "runtime/client/about/index.html")).toContain(VALUE_SEALED);
      expect(file(result, "runtime/client/about/index.html")).not.toContain(VALUE_DEFAULT);
      expect(file(result, "runtime/client/works/first-case/index.html")).toContain(
        "CASE-TITLE-FIRST",
      );
      expect(file(result, "runtime/client/works/第二個案例/index.html")).toContain(
        "CASE-TITLE-SECOND",
      );

      // Persist the built artifacts through the real R2 store and verify the
      // production deployment plan includes every prerendered JSON case page.
      const objects = new Map<string, Uint8Array>();
      const r2Bucket: R2BucketLike = {
        get: async (key) => {
          const bytes = objects.get(key);
          if (!bytes) return null;
          return {
            body: null,
            size: bytes.byteLength,
            httpEtag: `etag-${bytes.byteLength}`,
            arrayBuffer: async () =>
              bytes.buffer.slice(
                bytes.byteOffset,
                bytes.byteOffset + bytes.byteLength,
              ) as ArrayBuffer,
            text: async () => new TextDecoder().decode(bytes),
          };
        },
        head: async (key) => {
          const bytes = objects.get(key);
          if (!bytes) return null;
          return { size: bytes.byteLength, httpEtag: `etag-${bytes.byteLength}` };
        },
        put: async (key, value, options) => {
          if (options?.onlyIf?.etagDoesNotMatch === "*" && objects.has(key)) {
            return null;
          }
          const bytes =
            typeof value === "string"
              ? new TextEncoder().encode(value)
              : ArrayBuffer.isView(value)
                ? new Uint8Array(value.buffer, value.byteOffset, value.byteLength)
                : new Uint8Array(value as ArrayBuffer);
          objects.set(key, new Uint8Array(bytes));
          return {
            key,
            size: bytes.byteLength,
            httpEtag: `etag-${bytes.byteLength}`,
          };
        },
        delete: async (keys) => {
          for (const key of Array.isArray(keys) ? keys : [keys]) {
            objects.delete(key);
          }
        },
      };
      const store = new CloudflareR2ThemeBuildArtifactStore({ r2Bucket });
      const persisted = await store.persistBuildArtifacts({
        build: {
          id: input.buildId,
          storefrontId: input.storefrontId,
          themeId: input.themeId,
          sourceRevisionId: input.sourceRevisionId,
          status: "building",
          inputHash: input.inputHash,
          compilerId: input.compilerId,
          compilerVersion: input.compilerVersion,
          artifactPrefix: null,
          startedAt: "2026-12-17T00:00:00.000Z",
          createdAt: "2026-12-17T00:00:00.000Z",
        } as StorefrontThemeBuildDTO,
        buildInput: input,
        artifacts: result.artifacts.map((artifact) =>
          themeBuildArtifactFromBytes({
            path: artifact.path,
            content: artifact.content,
            mimeType: artifact.mimeType,
          }),
        ),
        runnerManifest: result.manifestJson,
      });

      const wranglerText = file(result, "runtime/server/wrangler.json");
      expect(wranglerText).toBeTruthy();
      const planned = planThemeWorkerDeployment({
        target: "production",
        storefrontId: input.storefrontId,
        manifest: persisted.manifest,
        workerConfig: JSON.parse(wranglerText!) as Record<string, unknown>,
      });
      expect(planned.success, planned.success ? undefined : planned.message).toBe(true);
      if (!planned.success) return;

      const servedPaths = new Set(planned.plan.assets.map((asset) => asset.servedPath));
      expect(servedPaths.has("/works/first-case/index.html")).toBe(true);
      expect(servedPaths.has("/works/第二個案例/index.html")).toBe(true);

      const storedFirst = await store.getArtifact({
        storefrontId: input.storefrontId,
        themeId: input.themeId,
        buildId: input.buildId,
        path: "runtime/client/works/first-case/index.html",
      });
      const storedChinese = await store.getArtifact({
        storefrontId: input.storefrontId,
        themeId: input.themeId,
        buildId: input.buildId,
        path: "runtime/client/works/第二個案例/index.html",
      });
      expect(storedFirst).not.toBeNull();
      expect(storedChinese).not.toBeNull();
      expect(new TextDecoder().decode(await storedFirst!.read())).toContain(
        "CASE-TITLE-FIRST",
      );
      expect(new TextDecoder().decode(await storedChinese!.read())).toContain(
        "CASE-TITLE-SECOND",
      );
    },
  );

  it(
    "builds a content-independent getStaticPaths JSON route on pass 1 without a sealed snapshot",
    BUILD,
    async () => {
      const result = await run(
        astroInput(
          "astro-runner-json-independent",
          astroThemeFiles({
            pages: [],
            extra: [
              {
                path: "src/data/cases.json",
                content: JSON.stringify([
                  { slug: "alpha", title: "INDEPENDENT-ALPHA" },
                  { slug: "案例二", title: "INDEPENDENT-CHINESE" },
                ]),
              },
              {
                path: "src/pages/works/[slug].astro",
                content: `---
import cases from "../../data/cases.json";
export const prerender = true;
export function getStaticPaths() {
  return cases.map((item) => ({
    params: { slug: item.slug },
    props: { title: item.title },
  }));
}
const { title } = Astro.props;
---
<html><body><h1>{title}</h1></body></html>
`,
              },
            ],
          }),
          null,
        ),
      );
      if (!result.success) throw new Error(result.errorMessage);
      expect(result.contentDependency).toBe("independent");
      expect(file(result, "runtime/client/works/alpha/index.html")).toContain(
        "INDEPENDENT-ALPHA",
      );
      expect(file(result, "runtime/client/works/案例二/index.html")).toContain(
        "INDEPENDENT-CHINESE",
      );
    },
  );

  it(
    "still refuses a dynamic getStaticPaths page that reads unsealed Morph content",
    BUILD,
    async () => {
      const result = await run(
        astroInput(
          "astro-runner-dynamic-unsealed",
          astroThemeFiles({
            plain: true,
            extra: [
              {
                path: "src/pages/blog/[slug].astro",
                content: DYNAMIC_READING_PAGE,
              },
            ],
          }),
          ["/about"],
        ),
      );
      expect(result.success).toBe(false);
      if (result.success) return;
      expect(result.errorMessage).toContain("NATIVE_PRERENDER_PATH_NOT_SEALED");
    },
  );
});

/**
 * The same runner on the Astro 7.5 toolchain: `@astrojs/cloudflare` 15, whose
 * config is `cloudflare.config.ts` and whose build writes the Cloudflare
 * Build Output (cloudflare-build-output.ts). The toolchain is the one the
 * project's own files choose, as a new build records it.
 */
describe.skipIf(!astro75ToolchainInstalled)(
  "a native Astro 7.5 build with cloudflare.config.ts in the build runner",
  () => {
    const ASTRO_75 = themeToolchainsForFramework("astro").find(
      (toolchain) => toolchain.directDependencies.astro === "7.5.2",
    )!;
    const cloudflareConfig = (worker: string) => ({
      path: "cloudflare.config.ts",
      content: `import { bindings, defineConfig } from "cf/config";
export default defineConfig({
  worker: {
    name: "morph-astro-75",
    compatibilityDate: "2026-11-01",
    compatibilityFlags: ["nodejs_compat"],
    ${worker}
  },
});
void bindings;
`,
    });
    /** The fixture project, moved to the official setup of the new adapter. */
    const project = (options: Parameters<typeof astroThemeFiles>[0] = {}, worker = "") => [
      ...astroThemeFiles(options).filter((file) => file.path !== "wrangler.jsonc"),
      cloudflareConfig(worker),
    ];
    const input75 = (id: string, files: Files, sealed: readonly string[] | null) => {
      const chosen = selectThemeToolchain("astro", files);
      expect(chosen).toBe(ASTRO_75);
      return astroInput(id, files, sealed, [], chosen.id);
    };

    it(
      "builds the Worker and its prerendered pages from the Cloudflare Build Output",
      BUILD,
      async () => {
        const input = input75("astro75-runner", project({ plain: true }), ["/about"]);
        expect(input.compilerVersion).toMatch(/^7\.5\.2\+/);
        const result = await run(input);
        if (!result.success) throw new Error(result.errorMessage);
        expect(result.contentDependency).toBe("dependent");
        for (const page of ["runtime/client/index.html", "runtime/client/about/index.html"]) {
          expect(file(result, page)).toContain(VALUE_SEALED);
          expect(file(result, page)).not.toContain(VALUE_DEFAULT);
        }
        expect(result.manifestJson.artifactEntry).toBe("runtime/server/entry.mjs");
        expect(result.manifestJson.metadata).toMatchObject({
          framework: "astro",
          build: "native",
          runtime: "cloudflare-worker",
          workerEntry: "runtime/server/entry.mjs",
          clientAssetsDirectory: "runtime/client",
        });
        // What cloudflare.config.ts set, in the shape the deployment plan reads.
        expect(JSON.parse(file(result, "runtime/server/wrangler.json")!)).toEqual({
          name: "morph-astro-75",
          main: "entry.mjs",
          compatibility_date: "2026-11-01",
          compatibility_flags: ["nodejs_compat"],
          assets: { directory: "../client", binding: "ASSETS" },
        });
        const paths = result.artifacts.map((artifact) => artifact.path);
        expect(paths).toContain("runtime/server/entry.mjs");
        for (const forbidden of [".morph", ".prerender", ".cloudflare", ".wrangler"]) {
          expect(paths.some((path) => path.includes(forbidden)), forbidden).toBe(false);
        }
        expect(paths.some((path) => /^runtime\/server\/.*\.map$/.test(path))).toBe(false);
        const server = result.artifacts
          .filter((artifact) => artifact.path.startsWith("runtime/server/"))
          .map((artifact) => text(artifact.content))
          .join("\n");
        expect(server).not.toContain(VALUE_SEALED);
        expect(server).not.toContain("__MORPH_ASTRO_PRERENDER_WRAPPER__");
      },
    );

    it(
      "builds a project with no Cloudflare config on the adapter's defaults",
      BUILD,
      async () => {
        const files = [
          ...astroThemeFiles({ plain: true }).filter(
            (entry) => entry.path !== "wrangler.jsonc" && entry.path !== "package.json",
          ),
          {
            path: "package.json",
            content: '{ "name": "morph-astro-75", "type": "module", "dependencies": { "astro": "^7.5.0" } }\n',
          },
        ];
        const result = await run(input75("astro75-runner-defaults", files, ["/about"]));
        if (!result.success) throw new Error(result.errorMessage);
        const worker = JSON.parse(file(result, "runtime/server/wrangler.json")!) as {
          main?: string;
          compatibility_date?: string;
          assets?: { binding?: string };
        };
        expect(worker.main).toBe("entry.mjs");
        // The adapter's default: the date of the workerd its plugin installs.
        expect(worker.compatibility_date).toBe("2026-12-08");
        expect(worker.assets?.binding).toBe("ASSETS");
      },
    );

    it("emits a sealed static site without a Worker or deployment files", BUILD, async () => {
      const config = astroConfig().replace('output: "server"', 'output: "static"');
      const result = await run(input75(
        "astro75-static",
        project({ config, plain: true }).filter(({ path }) => path !== "src/pages/ssr.astro"),
        ["/about"],
      ));
      if (!result.success) throw new Error(result.errorMessage);
      expect(result.manifestJson.artifactEntry).toBe("runtime/client/index.html");
      expect(result.manifestJson.metadata).toMatchObject({
        framework: "astro", runtime: "static", clientAssetsDirectory: "runtime/client",
      });
      for (const page of ["runtime/client/index.html", "runtime/client/about/index.html"]) {
        expect(file(result, page)).toContain(VALUE_SEALED);
      }
      for (const artifact of result.artifacts) {
        expect(artifact.path).toMatch(/^runtime\/client\//);
        expect(artifact.path).not.toMatch(/wrangler|_headers|\.prerender|worker\.config/);
      }
    });

    // Owner decision 2026-12-17 (Theme-owned bindings): a site's own KV,
    // secrets and the other four resource types are admitted and recorded
    // by name only; a domain it sets is ignored with a notice, because Morph
    // serves the site on the domains connected in Settings.
    it(
      "records a site binding and secret cloudflare.config.ts declares, and ignores its domain with a notice",
      BUILD,
      async () => {
        const result = await run(
          input75(
            "astro75-site-bindings",
            project(
              { pages: [], plain: true },
              'env: { CACHE: bindings.kv(), TOKEN: bindings.secret() },\n    domains: ["shop.example.com"],',
            ),
            null,
          ),
        );
        if (!result.success) throw new Error(result.errorMessage);
        expect(result.manifestJson.metadata).toMatchObject({
          siteBindings: {
            bindings: [{ name: "CACHE", type: "kv" }],
            secrets: [{ name: "TOKEN" }],
            ignoredRoutingKeys: expect.arrayContaining(["domains"]),
          },
        });
        const warnings = (result.diagnosticsJson as {
          warnings?: { code?: string; message: string }[];
        }).warnings ?? [];
        expect(warnings).toContainEqual(
          expect.objectContaining({
            code: "SITE_ROUTING_IGNORED",
            message: expect.stringContaining("shop.example.com"),
          }),
        );
      },
    );

    it(
      "is refused for a binding type Morph does not support or a mail binding with no allowed sender",
      BUILD,
      async () => {
        for (const [worker, code] of [
          ["env: { JOBS: bindings.queue() },", "NATIVE_BINDINGS_UNMAPPED"],
          ["env: { EMAIL: bindings.sendEmail() },", "SITE_EMAIL_SENDER_UNRESTRICTED"],
        ] as const) {
          const result = await run(
            input75(`astro75-${code}`, project({ pages: [], plain: true }, worker), null),
          );
          expect(result, worker).toMatchObject({
            success: false,
            diagnosticsJson: { stage: "output-collection" },
          });
          if (!result.success) {
            expect(result.errorMessage).toMatch(new RegExp(`^${code}: `));
            expect(result.errorMessage).toContain("cloudflare.config.ts");
          }
        }
      },
    );

    it(
      "declares the adapter's default SESSION store as the site's own KV",
      BUILD,
      async () => {
        const config = `import { defineConfig } from "astro/config";
import cloudflare from "@astrojs/cloudflare";
export default defineConfig({
  output: "server",
  adapter: cloudflare({ imageService: "passthrough" }),
  devToolbar: { enabled: false },
  telemetry: false,
});
`;
        const result = await run(
          input75("astro75-session", project({ config, pages: [], plain: true }), null),
        );
        if (!result.success) throw new Error(result.errorMessage);
        expect(result.manifestJson).toMatchObject({
          metadata: { siteBindings: { bindings: [{ name: "SESSION", type: "kv" }] } },
        });
      },
    );

    it("builds a site with no adapter, whose wrangler.jsonc only names its files", BUILD, async () => {
      const files = [
        ...project({ config: 'import { defineConfig } from "astro/config";\nexport default defineConfig({});\n', pages: [], plain: true })
          .filter(({ path }) => !path.startsWith("src/pages/") && !["cloudflare.config.ts", "package.json"].includes(path)),
        { path: "package.json", content: '{ "type": "module", "dependencies": { "astro": "^7.5.0" } }\n' },
        { path: "src/pages/index.astro", content: "<h1>Plain home</h1>\n" },
        { path: "src/pages/404.astro", content: "<h1>Nothing here</h1>\n" },
        {
          path: "wrangler.jsonc",
          content: '{ "name": "plain-site", "compatibility_date": "2026-09-01", "assets": { "directory": "./dist" } }\n',
        },
      ];
      const result = await run(input75("astro75-static-wrangler", files, null));
      if (!result.success) throw new Error(result.errorMessage);
      expect(file(result, "runtime/client/index.html")).toContain("Plain home");
      expect(result.artifacts.map(({ path }) => path).some((path) => path.includes(".cloudflare"))).toBe(false);
      expect(JSON.parse(file(result, "runtime/server/wrangler.json")!)).toMatchObject({
        name: "plain-site",
        compatibility_date: "2026-09-01",
        assets: { directory: "../client", not_found_handling: "404-page" },
      });
    });

    it("is refused before any build when it still has wrangler.jsonc and no cloudflare.config.ts", () => {
      const files = [
        ...astroThemeFiles({ plain: true }).filter((entry) => entry.path !== "package.json"),
        {
          path: "package.json",
          content: '{ "name": "morph-astro-75", "type": "module", "dependencies": { "astro": "^7.5.0" } }\n',
        },
      ];
      expect(selectThemeToolchain("astro", files)).toBe(ASTRO_75);
      expect(() => astroInput("astro75-unmigrated", files, null, [], ASTRO_75.id)).toThrow(
        /^NATIVE_CLOUDFLARE_CONFIG: .*cf migrate --bundler vite/,
      );
    });
  },
);
