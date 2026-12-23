// @vitest-environment node
import { createHash, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { unstable_startWorker } from "wrangler";
import {
  NATIVE_COMPAT_ASTRO_CASES,
  NATIVE_COMPAT_ASTRO_FILES,
} from "../compat/native-compat-astro-theme";
import { previewContentAsCoreWrites } from "./theme-preview-content.test-support";
import type { StorefrontThemeBuildDTO } from "../dto/storefront-theme-build.dto";
import type { StorefrontThemeRevisionDTO } from "../dto/storefront-theme-file.dto";
import { noisyPng } from "../theme-image.test-support";
import {
  VALUE_SEALED,
  astroConfig,
  astroThemeFiles,
  sealedSnapshot,
} from "../theme-framework/astro-native-prerender.fixtures";
import { astroToolchainInstalled } from "../theme-framework/astro-native-prerender.test-support";
import { themeToolchainForFramework } from "../theme-framework/theme-toolchains";
import {
  CloudflareR2ThemeBuildArtifactStore,
  type R2BucketLike,
} from "./cloudflare-r2-theme-build-artifact-store";
import { LocalVitePreviewServer } from "./local-vite-preview-server";
import { LocalViteThemeBuildRunner } from "./local-vite-theme-build-runner";
import { DEFAULT_APPROVED_DEPENDENCIES } from "./sandbox-vite-theme-build-runner.types";
import { themeBuildArtifactFromBytes } from "./theme-build-artifact-file";
import {
  heldThemeBuildResult,
  type HeldThemeBuildRunnerResult,
} from "./theme-build-artifact-file.test-support";
import { materializeThemeBuildInput } from "./theme-build-materializer";
import { verifyStaticAstroRelease } from "../service/astro-static-release";
import { serveStaticAstro } from "../service/astro-static-response";
import {
  startCorePublicEntry,
  type CorePublicEntry,
} from "../service/core-public-entry.test-support";
import { wranglerDeployConfig } from "../service/sandbox-wrangler-theme-worker-deployer";
import { planThemeWorkerDeployment } from "../service/theme-worker-deployment-plan";

/**
 * Native Astro syntax gap probe, round 3 (~/handoff/2026-12-17/native-syntax-gap-round3-spec.md).
 *
 * Feeds the eight round-2 native Astro syntaxes through Core's real publish
 * registration (`CloudflareR2ThemeBuildArtifactStore.persistBuildArtifacts` ->
 * `registerAstroPages` / `verifyStaticAstroRelease` / `planThemeWorkerDeployment`)
 * and serving path (`serveStaticAstro` for Build Preview and public site).
 */
const BUILD = { timeout: 300_000 };

type Files = ReturnType<typeof astroThemeFiles>;

function createMemoryR2(): R2BucketLike {
  const objects = new Map<string, Uint8Array>();
  return {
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
}

function binarySnapshot(
  binaries: readonly { path: string; bytes: Uint8Array }[],
) {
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
  /** More sealed documents, such as the site layout's. */
  documents: ReturnType<typeof sealedSnapshot>["documents"] = [],
) {
  const base = sealed ? sealedSnapshot(sealed) : undefined;
  const snapshot = base
    ? { ...base, documents: [...base.documents, ...documents] }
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
      toolchainId: themeToolchainForFramework("astro").id,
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

const runBuild = (input: ReturnType<typeof astroInput>) =>
  heldThemeBuildResult(
    new LocalViteThemeBuildRunner({
      maxDurationMs: 240_000,
      astroThemes: true,
    }).run(input),
  );

const staticConfig = (extra = "") =>
  astroConfig(extra).replace('output: "server"', 'output: "static"');

const stripSsr = (files: Files) =>
  files.filter((file) => file.path !== "src/pages/ssr.astro");

const text = (content: string | Uint8Array | undefined) =>
  content === undefined
    ? undefined
    : typeof content === "string"
      ? content
      : new TextDecoder().decode(content);

const artifactText = (result: HeldThemeBuildRunnerResult, path: string) => {
  if (!result.success) throw new Error(result.errorMessage);
  return text(result.artifacts.find((artifact) => artifact.path === path)?.content);
};

async function persistAndVerifyStatic(
  input: ReturnType<typeof astroInput>,
  result: HeldThemeBuildRunnerResult,
) {
  if (!result.success) throw new Error(result.errorMessage);
  const r2Bucket = createMemoryR2();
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
    releaseId: "rel-r3",
    bucket: r2Bucket,
    enabled: true,
  };

  return {
    persisted,
    serve: async (path: string) => {
      const preview = await serveStaticAstro(
        new Request(`https://preview.example${path}`),
        { ...resolved, preview: true },
      );
      const pub = await serveStaticAstro(
        new Request(`https://shop.example${path}`),
        resolved,
      );
      return {
        previewStatus: preview.status,
        publicStatus: pub.status,
        previewBody: await preview.text(),
        publicBody: await pub.text(),
      };
    },
  };
}

async function persistAndPlanWorker(
  input: ReturnType<typeof astroInput>,
  result: HeldThemeBuildRunnerResult,
) {
  if (!result.success) throw new Error(result.errorMessage);
  const r2Bucket = createMemoryR2();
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
      contentPublicationId: input.contentSnapshot?.publicationId ?? null,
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
  const wranglerText = artifactText(result, "runtime/server/wrangler.json");
  expect(wranglerText).toBeTruthy();
  const planned = planThemeWorkerDeployment({
    target: "production",
    storefrontId: input.storefrontId,
    manifest: persisted.manifest,
    workerConfig: JSON.parse(wranglerText!) as Record<string, unknown>,
  });
  return { store, persisted, planned };
}

describe.skipIf(!astroToolchainInstalled)(
  "native Astro syntax publish & serve gaps (round 3)",
  () => {
    it(
      "1. import.meta.glob: registers as static release and serves identical HTML in Build Preview and public",
      BUILD,
      async () => {
        const input = astroInput(
          "gap-r3-glob",
          stripSsr(
            astroThemeFiles({
              config: staticConfig(),
              pages: [],
              plain: true,
              extra: [
                {
                  path: "src/data/notes/first.json",
                  content: JSON.stringify({ title: "GLOB-NOTE-ALPHA" }),
                },
                {
                  path: "src/data/notes/second.json",
                  content: JSON.stringify({ title: "GLOB-NOTE-BETA" }),
                },
                {
                  path: "src/pages/notes.astro",
                  content: `---
const modules = import.meta.glob<{ default: { title: string } }>(
  "../data/notes/*.json",
  { eager: true },
);
const titles = Object.values(modules).map((m) => m.default.title).sort();
---
<html><body><ul>{titles.map((t) => <li>{t}</li>)}</ul></body></html>
`,
                },
              ],
            }),
          ),
          [],
        );
        const result = await runBuild(input);
        const { serve } = await persistAndVerifyStatic(input, result);
        const page = await serve("/notes/");
        expect(page.previewStatus).toBe(200);
        expect(page.publicStatus).toBe(200);
        expect(page.previewBody).toBe(page.publicBody);
        expect(page.publicBody).toContain("<li>GLOB-NOTE-ALPHA</li>");
        expect(page.publicBody).toContain("<li>GLOB-NOTE-BETA</li>");
      },
    );

    it(
      "2. Content Layer file() loader + getCollection: registers as static release and serves HTML",
      BUILD,
      async () => {
        const input = astroInput(
          "gap-r3-file-loader",
          stripSsr(
            astroThemeFiles({
              config: staticConfig(),
              pages: [],
              plain: true,
              extra: [
                {
                  path: "src/data/catalog.json",
                  content: JSON.stringify([
                    { id: "chair", name: "FILE-LOADER-CHAIR" },
                    { id: "lamp", name: "FILE-LOADER-LAMP" },
                  ]),
                },
                {
                  path: "src/content.config.ts",
                  content: `import { defineCollection } from "astro:content";
import { file } from "astro/loaders";
import { z } from "astro/zod";
export const collections = {
  catalog: defineCollection({
    loader: file("src/data/catalog.json"),
    schema: z.object({ name: z.string() }),
  }),
};
`,
                },
                {
                  path: "src/pages/catalog.astro",
                  content: `---
import { getCollection } from "astro:content";
const items = await getCollection("catalog");
---
<html><body>{items.map((item) => <p>{item.data.name}</p>)}</body></html>
`,
                },
              ],
            }),
          ),
          [],
        );
        const result = await runBuild(input);
        const { serve } = await persistAndVerifyStatic(input, result);
        const page = await serve("/catalog/");
        expect(page.previewStatus).toBe(200);
        expect(page.publicStatus).toBe(200);
        expect(page.previewBody).toBe(page.publicBody);
        expect(page.publicBody).toContain("FILE-LOADER-CHAIR");
        expect(page.publicBody).toContain("FILE-LOADER-LAMP");
      },
    );

    it(
      "3. Markdown entry with render(entry) + <Content /> on [id].astro: registers as static release and serves identical HTML, and publishes as a Worker in output: server",
      BUILD,
      async () => {
        const extra = [
          {
            path: "src/content/posts/hello.md",
            content: `---\ntitle: MARKDOWN-POST-TITLE\n---\n\nHello **MARKDOWN-BOLD-BODY**.\n`,
          },
          {
            path: "src/content.config.ts",
            content: `import { defineCollection } from "astro:content";
import { glob } from "astro/loaders";
import { z } from "astro/zod";
export const collections = {
  posts: defineCollection({
    loader: glob({ pattern: "**/*.md", base: "./src/content/posts" }),
    schema: z.object({ title: z.string() }),
  }),
};
`,
          },
          {
            path: "src/pages/posts/[id].astro",
            content: `---
import { getCollection, render } from "astro:content";
export const prerender = true;
export async function getStaticPaths() {
  const posts = await getCollection("posts");
  return posts.map((entry) => ({ params: { id: entry.id }, props: { entry } }));
}
const { entry } = Astro.props;
const { Content } = await render(entry);
---
<html><body><h1>{entry.data.title}</h1><article><Content /></article></body></html>
`,
          },
        ];

        // Static mode: the page the build recorded for [id].astro is
        // registered, verified in R2 and served.
        const staticInput = astroInput(
          "gap-r3-md-static",
          stripSsr(astroThemeFiles({ config: staticConfig(), pages: [], plain: true, extra })),
          [],
        );
        const staticRun = await runBuild(staticInput);
        const { persisted, serve } = await persistAndVerifyStatic(
          staticInput,
          staticRun,
        );
        expect(
          persisted.manifest.runtime?.staticPages?.map((page) => page.path),
        ).toEqual(["/plain", "/posts/hello"]);
        const post = await serve("/posts/hello/");
        expect(post.previewStatus).toBe(200);
        expect(post.publicStatus).toBe(200);
        expect(post.previewBody).toBe(post.publicBody);
        expect(post.publicBody).toContain("<h1>MARKDOWN-POST-TITLE</h1>");
        expect(post.publicBody).toContain("<strong>MARKDOWN-BOLD-BODY</strong>");
        expect((await serve("/posts/other/")).publicStatus).toBe(404);

        // Server mode persists to R2 and passes production Worker deployment planning.
        const workerInput = astroInput(
          "gap-r3-md-worker",
          astroThemeFiles({ pages: [], extra }),
          null,
        );
        const workerRun = await runBuild(workerInput);
        const { store, planned } = await persistAndPlanWorker(
          workerInput,
          workerRun,
        );
        expect(planned.success, planned.success ? undefined : planned.message).toBe(true);
        if (!planned.success) return;
        expect(
          planned.plan.assets.some((a) => a.servedPath === "/posts/hello/index.html"),
        ).toBe(true);
        const stored = await store.getArtifact({
          storefrontId: workerInput.storefrontId,
          themeId: workerInput.themeId,
          buildId: workerInput.buildId,
          path: "runtime/client/posts/hello/index.html",
        });
        expect(stored).not.toBeNull();
        const html = new TextDecoder().decode(await stored!.read());
        expect(html).toContain("<h1>MARKDOWN-POST-TITLE</h1>");
        expect(html).toContain("<strong>MARKDOWN-BOLD-BODY</strong>");
      },
    );

    it(
      "4. Astro.redirect + prerender = false: Worker deployment plan keeps /go on Worker and serves /target as static asset",
      BUILD,
      async () => {
        const input = astroInput(
          "gap-r3-redirect-worker",
          astroThemeFiles({
            pages: [],
            extra: [
              {
                path: "src/pages/target.astro",
                content: `---\nexport const prerender = true;\n---\n<html><body><p>REDIRECT-TARGET-OK</p></body></html>\n`,
              },
              {
                path: "src/pages/go.astro",
                content: `---\nexport const prerender = false;\nreturn Astro.redirect("/target/", 302);\n---\n`,
              },
            ],
          }),
          null,
        );
        const result = await runBuild(input);
        const { store, planned } = await persistAndPlanWorker(input, result);
        expect(planned.success, planned.success ? undefined : planned.message).toBe(true);
        if (!planned.success) return;
        expect(
          planned.plan.assets.some((a) => a.servedPath === "/target/index.html"),
        ).toBe(true);
        expect(
          planned.plan.assets.some((a) => a.servedPath === "/go/index.html"),
        ).toBe(false);
        expect(planned.plan.mainModule).toBe("entry.mjs");
        expect(planned.plan.modules.length).toBeGreaterThan(0);
        const storedTarget = await store.getArtifact({
          storefrontId: input.storefrontId,
          themeId: input.themeId,
          buildId: input.buildId,
          path: "runtime/client/target/index.html",
        });
        expect(
          storedTarget && new TextDecoder().decode(await storedTarget.read()),
        ).toContain("REDIRECT-TARGET-OK");
      },
    );

    it(
      "5. src/middleware.ts (defineMiddleware + context.locals): registers as static release and serves HTML",
      BUILD,
      async () => {
        const input = astroInput(
          "gap-r3-middleware",
          stripSsr(
            astroThemeFiles({
              config: staticConfig(),
              pages: [],
              plain: true,
              extra: [
                {
                  path: "src/middleware.ts",
                  content: `import { defineMiddleware } from "astro:middleware";
export const onRequest = defineMiddleware((context, next) => {
  (context.locals as Record<string, string>).greeting = "MIDDLEWARE-LOCALS-HELLO";
  return next();
});
`,
                },
                {
                  path: "src/pages/greet.astro",
                  content: `---
const greeting = (Astro.locals as Record<string, string>).greeting ?? "MISSING";
---
<html><body><p>{greeting}</p></body></html>
`,
                },
              ],
            }),
          ),
          [],
        );
        const result = await runBuild(input);
        const { serve } = await persistAndVerifyStatic(input, result);
        const page = await serve("/greet/");
        expect(page.previewStatus).toBe(200);
        expect(page.publicStatus).toBe(200);
        expect(page.previewBody).toBe(page.publicBody);
        expect(page.publicBody).toContain("<p>MIDDLEWARE-LOCALS-HELLO</p>");
      },
    );

    it(
      "6. astro:assets <Image> with local PNG (imageService: compile): registers as static release and serves HTML + /_astro/ asset",
      BUILD,
      async () => {
        const config = staticConfig().replace(
          'imageService: "passthrough"',
          'imageService: "compile"',
        );
        const input = astroInput(
          "gap-r3-image",
          stripSsr(
            astroThemeFiles({
              config,
              pages: [],
              plain: true,
              extra: [
                {
                  path: "src/pages/gallery.astro",
                  content: `---
import { Image } from "astro:assets";
import photo from "../assets/photo.png";
---
<html><body><Image src={photo} alt="LOCAL-IMAGE-ALT" width={32} height={32} /></body></html>
`,
                },
              ],
            }),
          ),
          [],
          [{ path: "src/assets/photo.png", bytes: noisyPng(64, 64) }],
        );
        const result = await runBuild(input);
        const { serve } = await persistAndVerifyStatic(input, result);
        const page = await serve("/gallery/");
        expect(page.previewStatus).toBe(200);
        expect(page.publicStatus).toBe(200);
        expect(page.previewBody).toBe(page.publicBody);
        expect(page.publicBody).toContain('alt="LOCAL-IMAGE-ALT"');
        const match = page.publicBody.match(/src="(\/_astro\/[^"]+)"/);
        expect(match?.[1]).toBeTruthy();
        const asset = await serve(match![1]!);
        expect(asset.previewStatus).toBe(200);
        expect(asset.publicStatus).toBe(200);
      },
    );

    it(
      "7. layout with named slots + Astro.slots.has: registers as static release and serves HTML",
      BUILD,
      async () => {
        const input = astroInput(
          "gap-r3-slots",
          stripSsr(
            astroThemeFiles({
              config: staticConfig(),
              pages: [],
              plain: true,
              extra: [
                {
                  path: "src/layouts/Frame.astro",
                  content: `---
const hasHeader = Astro.slots.has("header");
const hasFooter = Astro.slots.has("footer");
---
<html><body><header data-has-header={String(hasHeader)}><slot name="header" /></header><main><slot /></main>{hasFooter ? <footer><slot name="footer" /></footer> : <p>NO-FOOTER-FALLBACK</p>}</body></html>
`,
                },
                {
                  path: "src/pages/framed.astro",
                  content: `---
import Frame from "../layouts/Frame.astro";
---
<Frame><span slot="header">SLOT-HEADER-TEXT</span><p>SLOT-DEFAULT-BODY</p></Frame>
`,
                },
              ],
            }),
          ),
          [],
        );
        const result = await runBuild(input);
        const { serve } = await persistAndVerifyStatic(input, result);
        const page = await serve("/framed/");
        expect(page.previewStatus).toBe(200);
        expect(page.publicStatus).toBe(200);
        expect(page.previewBody).toBe(page.publicBody);
        expect(page.publicBody).toContain('data-has-header="true"');
        expect(page.publicBody).toContain("SLOT-HEADER-TEXT");
        expect(page.publicBody).toContain("NO-FOOTER-FALLBACK");
      },
    );

    it(
      "8. Astro.props on dynamic getStaticPaths route (without morphLoader, ASCII and Chinese slug): registers as static release and serves identical HTML, and publishes as a Worker in output: server",
      BUILD,
      async () => {
        const extra = [
          {
            path: "src/pages/cases/[slug].astro",
            content: `---
export const prerender = true;
export function getStaticPaths() {
  return [
    { params: { slug: "oak-house" }, props: { title: "PROPS-OAK-HOUSE", area: 42 } },
    { params: { slug: "清水模" }, props: { title: "PROPS-CONCRETE", area: 68 } },
  ];
}
const { title, area } = Astro.props;
---
<html><body><h1>{title}</h1><p data-area={String(area)}>{area}坪</p></body></html>
`,
          },
        ];

        const staticInput = astroInput(
          "gap-r3-props-static",
          stripSsr(astroThemeFiles({ config: staticConfig(), pages: [], plain: true, extra })),
          [],
        );
        const staticRun = await runBuild(staticInput);
        const { persisted, serve } = await persistAndVerifyStatic(
          staticInput,
          staticRun,
        );
        expect(
          persisted.manifest.runtime?.staticPages?.map((page) => page.path),
        ).toEqual(["/cases/oak-house", "/cases/清水模", "/plain"]);
        for (const [path, title] of [
          ["/cases/oak-house/", "PROPS-OAK-HOUSE"],
          [`/cases/${encodeURIComponent("清水模")}/`, "PROPS-CONCRETE"],
        ] as const) {
          const page = await serve(path);
          expect(page.previewStatus).toBe(200);
          expect(page.publicStatus).toBe(200);
          expect(page.previewBody).toBe(page.publicBody);
          expect(page.publicBody).toContain(`<h1>${title}</h1>`);
        }

        const workerInput = astroInput(
          "gap-r3-props-worker",
          astroThemeFiles({ pages: [], extra }),
          null,
        );
        const workerRun = await runBuild(workerInput);
        const { store, planned } = await persistAndPlanWorker(workerInput, workerRun);
        expect(planned.success, planned.success ? undefined : planned.message).toBe(true);
        if (!planned.success) return;
        const served = new Set(planned.plan.assets.map((a) => a.servedPath));
        expect(served.has("/cases/oak-house/index.html")).toBe(true);
        expect(served.has("/cases/清水模/index.html")).toBe(true);
        const storedChinese = await store.getArtifact({
          storefrontId: workerInput.storefrontId,
          themeId: workerInput.themeId,
          buildId: workerInput.buildId,
          path: "runtime/client/cases/清水模/index.html",
        });
        expect(
          storedChinese && new TextDecoder().decode(await storedChinese.read()),
        ).toContain("<h1>PROPS-CONCRETE</h1>");
      },
    );

    it(
      '9. output: "static" with one page and one endpoint rendered on demand: publishes as a Worker, the other pages as files',
      BUILD,
      async () => {
        const input = astroInput(
          "gap-r3-static-on-demand",
          stripSsr(
            astroThemeFiles({
              config: staticConfig(),
              pages: [],
              plain: true,
              extra: [
                {
                  path: "src/pages/about.astro",
                  content: `<html><body><p>HYBRID-STATIC-PAGE</p></body></html>\n`,
                },
                {
                  path: "src/pages/search.astro",
                  content: `---\nexport const prerender = false;\n---\n<html><body><p>{Astro.url.search}</p></body></html>\n`,
                },
                {
                  path: "src/pages/api/contact.ts",
                  content: `export const prerender = false;\nexport const POST = () => new Response("sent");\n`,
                },
              ],
            }),
          ),
          null,
        );
        const result = await runBuild(input);
        const { planned } = await persistAndPlanWorker(input, result);
        expect(planned.success, planned.success ? undefined : planned.message).toBe(true);
        if (!planned.success) return;
        const served = planned.plan.assets.map((asset) => asset.servedPath);
        expect(served).toContain("/about/index.html");
        expect(served).not.toContain("/search/index.html");
        expect(planned.plan.mainModule).toBe("entry.mjs");
        expect(artifactText(result, "runtime/client/about/index.html")).toContain(
          "HYBRID-STATIC-PAGE",
        );
      },
    );
  },
);

/**
 * The config `astro add cloudflare` leaves: `output` at its default "static",
 * the adapter's own defaults, and options beside them, so no literal static
 * config (astro-static-worker.ts). Every page is prerendered.
 */
describe.skipIf(!astroToolchainInstalled)(
  "a static Astro project with the Cloudflare adapter and other options",
  () => {
    it(
      "publishes as a Worker with every page a file, holding the build's sealed content",
      BUILD,
      async () => {
        const input = astroInput(
          "static-adapter-options",
          stripSsr(
            astroThemeFiles({
              config: `import { defineConfig } from "astro/config";
import cloudflare from "@astrojs/cloudflare";
import react from "@astrojs/react";
export default defineConfig({
  site: "https://shop.example",
  adapter: cloudflare(),
  integrations: [react()],
  redirects: { "/old": "/about", "/away": "https://elsewhere.example/there" },
});
`,
              extra: [
                {
                  path: "src/pages/feed.xml.ts",
                  content: 'export const GET = () => new Response("<feed>FEED</feed>");\n',
                },
              ],
            }),
          ),
          ["/about"],
        );
        const result = await runBuild(input);
        const { planned } = await persistAndPlanWorker(input, result);
        expect(planned.success, planned.success ? undefined : planned.message).toBe(true);
        if (!planned.success || !result.success) return;
        // The first pass had no content and was refused it; the second had
        // the sealed content.
        expect(result.contentDependency).toBe("dependent");
        for (const page of ["index.html", "about/index.html"]) {
          expect(artifactText(result, `runtime/client/${page}`)).toContain(VALUE_SEALED);
        }
        expect(planned.plan.mainModule).toBe("entry.mjs");
        const served = planned.plan.assets.map((asset) => asset.servedPath);
        expect(served).toEqual(
          expect.arrayContaining([
            "/index.html",
            "/about/index.html",
            "/feed.xml",
            "/away/index.html",
          ]),
        );
      },
    );
  },
);

/**
 * Named-param pages that are not a Morph collection route in `output:
 * "static"` (~/handoff/2026-12-17/static-dynamic-routes-design.md): what the
 * build emitted is admitted only from this build's own record, and the pages
 * read only what the build sealed.
 */
describe.skipIf(!astroToolchainInstalled)(
  "static Astro named-param pages outside collections",
  () => {
    const LAYOUT_DOCUMENT = {
      item: {
        id: "item-layout-static",
        publicationId: "pub",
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
    } as never;
    const SITE_LAYOUT = {
      path: "src/layouts/SiteLayout.astro",
      content: `---
import { morph } from "@morph/sdk/astro";
const layout = await morph.layouts.get("default", { path: Astro.url.pathname });
const brand = (layout.header as { brand?: string } | undefined)?.brand ?? "LAYOUT-DEFAULT";
---
<html><body><header>{brand}</header><slot /></body></html>
`,
    };
    const staticFiles = (extra: Files) =>
      stripSsr(
        astroThemeFiles({ config: staticConfig(), pages: [], plain: true, extra }),
      );
    const postPage = (frontmatter: string, body: string) => ({
      path: "src/pages/posts/[id].astro",
      content: `---
${frontmatter}
export function getStaticPaths() {
  return [
    { params: { id: "first" }, props: { title: "POST-FIRST" } },
    { params: { id: "清水模" }, props: { title: "POST-CONCRETE" } },
  ];
}
const { title } = Astro.props;
---
${body}
`,
    });

    it(
      "renders the sealed layout of the page's route template through the shared Layout and Astro.url.pathname",
      BUILD,
      async () => {
        const input = astroInput(
          "static-dynamic-layout",
          staticFiles([
            SITE_LAYOUT,
            postPage(
              'import SiteLayout from "../../layouts/SiteLayout.astro";',
              "<SiteLayout><h1>{title}</h1></SiteLayout>",
            ),
          ]),
          [],
          [],
          [LAYOUT_DOCUMENT],
        );
        const result = await runBuild(input);
        const { serve } = await persistAndVerifyStatic(input, result);
        for (const [path, title] of [
          ["/posts/first/", "POST-FIRST"],
          [`/posts/${encodeURIComponent("清水模")}/`, "POST-CONCRETE"],
        ] as const) {
          const page = await serve(path);
          expect(page.publicStatus).toBe(200);
          expect(page.previewBody).toBe(page.publicBody);
          expect(page.publicBody).toContain("<header>LAYOUT-SEALED-BANNER</header>");
          expect(page.publicBody).not.toContain("LAYOUT-DEFAULT");
          expect(page.publicBody).toContain(`<h1>${title}</h1>`);
        }
      },
    );

    it(
      "renders the template's sealed layout on a prerendered page of an output: server Theme too",
      BUILD,
      async () => {
        const result = await runBuild(
          astroInput(
            "server-dynamic-layout",
            astroThemeFiles({
              pages: [],
              extra: [
                SITE_LAYOUT,
                postPage(
                  'import SiteLayout from "../../layouts/SiteLayout.astro";\nexport const prerender = true;',
                  "<SiteLayout><h1>{title}</h1></SiteLayout>",
                ),
              ],
            }),
            [],
            [],
            [LAYOUT_DOCUMENT],
          ),
        );
        if (!result.success) throw new Error(result.errorMessage);
        expect(result.contentDependency).toBe("dependent");
        for (const [id, title] of [
          ["first", "POST-FIRST"],
          ["清水模", "POST-CONCRETE"],
        ] as const) {
          const html = artifactText(result, `runtime/client/posts/${id}/index.html`);
          expect(html).toContain("<header>LAYOUT-SEALED-BANNER</header>");
          expect(html).toContain(`<h1>${title}</h1>`);
        }
      },
    );

    it(
      "refuses the build when such a page reads a Page Document for its own path",
      BUILD,
      async () => {
        const result = await runBuild(
          astroInput(
            "static-dynamic-page-read",
            staticFiles([
              postPage(
                'import { morph } from "@morph/sdk/astro";\nconst own = await morph.pages.get(Astro.url.pathname);',
                "<html><body><h1>{title}</h1><p>{JSON.stringify(own)}</p></body></html>",
              ),
            ]),
            [],
            [],
            [LAYOUT_DOCUMENT],
          ),
        );
        expect(result.success).toBe(false);
        if (result.success) return;
        expect(result.errorMessage).toContain("NATIVE_PRERENDER_PATH_NOT_SEALED");
        expect(result.errorMessage).toContain("/posts/first");
      },
    );

    // A static Theme has no way to add HTML beside its pages: its config is
    // a literal with no integrations or Vite plugins (astro-static-output.ts),
    // and public/ takes no index.html. So no real build reaches the
    // collector with such a file; what the collector does with one, and with
    // a recorded page of no template, is cloudflare-build-output.test.ts's.
    it.each([
      // Under the page's own template.
      "public/posts/planted/index.html",
      // Outside every page template.
      "public/rogue/index.html",
    ])("has no public/ HTML to pass off as a page: %s", (path) => {
      expect(() =>
        astroInput(
          "static-dynamic-public-html",
          staticFiles([
            postPage("", "<html><body><h1>{title}</h1></body></html>"),
          ]),
          [],
          [{ path, bytes: new TextEncoder().encode("<h1>ROGUE-HTML</h1>") }],
        ),
      ).toThrow(/^PUBLIC_FILE_REFUSED: /);
    });

    it(
      "refuses a build whose named-param page emits 501 pages and says so in Chinese",
      BUILD,
      async () => {
        const result = await runBuild(
          astroInput(
            "static-dynamic-limit",
            staticFiles([
              {
                path: "src/pages/posts/[id].astro",
                content: `---
export function getStaticPaths() {
  return Array.from({ length: 501 }, (_, index) => ({ params: { id: "p-" + index } }));
}
---
<html><body><h1>{Astro.params.id}</h1></body></html>
`,
              },
            ]),
            [],
          ),
        );
        expect(result.success).toBe(false);
        if (result.success) return;
        expect(result.errorMessage).toContain(
          "ASTRO_STATIC_PAGE_LIMIT_EXCEEDED: The dynamic routes of a fully static site can make at most 500 pages, and this build made 501.",
        );
      },
    );
  },
);

/**
 * Astro's own server and routing features, in the Worker Morph deploys and
 * in the Live Preview, held to one list of what each feature answers
 * (`native-compat-astro-theme.ts`).
 */
describe.skipIf(!astroToolchainInstalled)(
  "Astro's native features in the built Worker, behind Core's public entry",
  { timeout: 60_000 },
  () => {
    let directory = "";
    let worker: Awaited<ReturnType<typeof unstable_startWorker>> | null = null;
    let core: CorePublicEntry | null = null;

    beforeAll(async () => {
      const input = astroInput("compat-astro", NATIVE_COMPAT_ASTRO_FILES, null);
      const result = await runBuild(input);
      const { planned } = await persistAndPlanWorker(input, result);
      if (!planned.success) throw new Error(planned.message);
      if (!result.success) throw new Error(result.errorMessage);
      const bytes = new Map(
        result.artifacts.map((artifact) => [artifact.path, artifact.content]),
      );
      // What the plan deploys, under the config the deployer writes for it.
      directory = await mkdtemp(path.join(tmpdir(), "native-compat-astro-"));
      const write = async (file: string, content: string | Uint8Array) => {
        const target = path.join(directory, file);
        await mkdir(path.dirname(target), { recursive: true });
        await writeFile(target, content);
      };
      for (const { modulePath, artifactPath } of planned.plan.modules) {
        await write(`server/${modulePath}`, bytes.get(artifactPath)!);
      }
      for (const { servedPath, artifactPath } of planned.plan.assets) {
        await write(`client${servedPath}`, bytes.get(artifactPath)!);
      }
      await write(
        "server/wrangler.json",
        JSON.stringify(wranglerDeployConfig(planned.plan)),
      );
      worker = await unstable_startWorker({
        config: path.join(directory, "server/wrangler.json"),
        dev: { server: { port: 0 }, inspector: false, logLevel: "error" },
      });
      await worker.ready;
      core = await startCorePublicEntry({
        fetch: async (forwarded) => {
          // Dispatched with the request's own URL, as a service binding is:
          // the Worker sees the visitor's host.
          const headers = new Headers(forwarded.headers);
          for (const name of ["connection", "content-length"]) headers.delete(name);
          const hasBody = !["GET", "HEAD"].includes(forwarded.method);
          // `worker.fetch` holds a body until it is complete.
          if (forwarded.url.endsWith("/stream")) {
            return fetch(new URL("/stream", await worker!.url), {
              headers: { "accept-encoding": "identity" },
            });
          }
          return (await worker!.fetch(forwarded.url, {
            method: forwarded.method,
            headers,
            redirect: "manual",
            ...(hasBody ? { body: forwarded.body, duplex: "half" } : {}),
          } as never)) as unknown as Response;
        },
      });
    }, 360_000);

    afterAll(async () => {
      core?.close();
      await worker?.dispose();
      if (directory) await rm(directory, { recursive: true, force: true });
    }, 60_000);

    it.each(NATIVE_COMPAT_ASTRO_CASES)("$name", async ({ read, expected }) => {
      const { origin } = core!;
      expect(
        await read(
          (pathname, init) =>
            fetch(origin + pathname, { redirect: "manual", ...init }),
          origin,
        ),
      ).toEqual(expected);
    });
  },
);

describe.skipIf(!astroToolchainInstalled)(
  "Astro's native features in the Live Preview",
  { timeout: 60_000 },
  () => {
    const PREVIEW_ID = "native-compat-astro";
    const workspacesRoot = path.join(
      process.cwd(),
      ".morph-previews-astro-test",
      `run-${randomUUID()}`,
    );
    let server: LocalVitePreviewServer;
    let origin = "";

    beforeAll(async () => {
      await mkdir(workspacesRoot, { recursive: true });
      server = new LocalVitePreviewServer({
        workspacesRoot,
        toolchainRoot: process.cwd(),
        approvedDependencies: DEFAULT_APPROVED_DEPENDENCIES,
        readyTimeoutMs: 120_000,
      });
      const started = await server.start({
        previewId: PREVIEW_ID,
        files: NATIVE_COMPAT_ASTRO_FILES,
        entry: "",
        previewHostname: "127.0.0.1",
        platformHostEnv: {},
        framework: "astro",
        astroThemes: true,
        previewContent: previewContentAsCoreWrites() as never,
      });
      if (!started.ok) {
        throw new Error(
          [
            `${started.stage}: ${started.errorMessage}`,
            ...(started.logs ?? []).slice(-40),
          ].join("\n"),
        );
      }
      origin = new URL(started.url).origin;
    }, 180_000);

    afterAll(async () => {
      await server?.stop(PREVIEW_ID).catch(() => {});
      if (existsSync(workspacesRoot)) {
        await rm(workspacesRoot, { recursive: true, force: true });
      }
    }, 60_000);

    it.each(NATIVE_COMPAT_ASTRO_CASES)("$name", async ({ read, expected }) => {
      expect(
        await read(
          (pathname, init) =>
            fetch(origin + pathname, { redirect: "manual", ...init }),
          origin,
        ),
      ).toEqual(expected);
    });
  },
);
