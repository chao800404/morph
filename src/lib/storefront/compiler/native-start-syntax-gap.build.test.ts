// @vitest-environment node
import { describe, expect, it } from "vitest";
import type {
  StorefrontThemeBuildDTO,
  StorefrontThemeBuildInput,
} from "../dto/storefront-theme-build.dto";
import { STARTER_THEME_FILES } from "../starter-theme-files";
import { verifyRegisteredStaticPagesArtifact } from "../service/astro-static-release";
import { planThemeWorkerDeployment } from "../service/theme-worker-deployment-plan";
import { NATIVE_PROOF_VERSION } from "../theme-framework/native-start-proof";
import {
  CloudflareR2ThemeBuildArtifactStore,
  type R2BucketLike,
} from "./cloudflare-r2-theme-build-artifact-store";
import { LocalViteThemeBuildRunner } from "./local-vite-theme-build-runner";
import { START_TOOLCHAIN } from "./sandbox-toolchain.test-support";
import { themeBuildArtifactFromBytes } from "./theme-build-artifact-file";
import {
  heldThemeBuildResult,
  type HeldThemeBuildRunnerResult,
} from "./theme-build-artifact-file.test-support";
import { NATIVE_START_COMPILER_ID } from "./theme-build-materializer";
import type { ThemeBuildRunnerInput } from "./theme-build-runner.types";
import { withThemeStartBuildIdentity } from "./theme-morph-sdk";
import { THEME_START_TOOLCHAIN } from "./theme-start-toolchain";

/**
 * Native TanStack Start syntax gap probe, round 1
 * (~/handoff/2026-12-17/next-agy-tasks.md, Task B).
 *
 * Tests eight common TanStack Start storefront patterns through the real
 * `LocalViteThemeBuildRunner`, `CloudflareR2ThemeBuildArtifactStore`, and
 * `planThemeWorkerDeployment({ target: "production" })` without changing
 * product code.
 */
const BUILD = { timeout: 300_000 };

const OWN_VITE_CONFIG = (prerenderPaths: readonly string[]) => `
import { defineConfig } from "vite";
import { cloudflare } from "@cloudflare/vite-plugin";
import tailwindcss from "@tailwindcss/vite";
import { tanstackStart } from "@tanstack/react-start/plugin/vite";
import viteReact from "@vitejs/plugin-react";

export default defineConfig({
  plugins: [
    cloudflare({ viteEnvironment: { name: "ssr" } }),
    tailwindcss(),
    tanstackStart(${
      prerenderPaths.length > 0
        ? `{
      prerender: { enabled: true, crawlLinks: false, autoStaticPathsDiscovery: false },
      pages: ${JSON.stringify(prerenderPaths.map((path) => ({ path })))},
    }`
        : ""
    }),
    viteReact(),
  ],
});
`;

const OWN_WRANGLER = `{
  "name": "start-gap-r1",
  "compatibility_date": "2025-09-02",
  "compatibility_flags": ["nodejs_compat"],
  "main": "@tanstack/react-start/server-entry"
}`;

const PLAIN_ROOT = `import type { ReactNode } from "react";
import { HeadContent, Outlet, Scripts, createRootRoute } from "@tanstack/react-router";
export const Route = createRootRoute({
  component: () => <Outlet />,
  notFoundComponent: () => <main><h1>ROOT-NOT-FOUND-FALLBACK</h1></main>,
  shellComponent: ({ children }: { children: ReactNode }) => (
    <html lang="en"><head><HeadContent /></head><body>{children}<Scripts /></body></html>
  ),
});
`;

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

function startInput(
  buildId: string,
  prerenderPaths: readonly string[],
  extraFiles: ThemeBuildRunnerInput["files"],
  options: { sealedStaticPath?: string } = {},
): ThemeBuildRunnerInput {
  const overrides = new Map<string, { path: string; content: string }>([
    ["src/routes/__root.tsx", { path: "src/routes/__root.tsx", content: PLAIN_ROOT }],
    ["vite.config.ts", { path: "vite.config.ts", content: OWN_VITE_CONFIG(prerenderPaths) }],
    ["wrangler.jsonc", { path: "wrangler.jsonc", content: OWN_WRANGLER }],
    ...extraFiles.map((file) => [file.path, file] as const),
  ]);
  return {
    buildId,
    storefrontId: "store",
    themeId: "theme",
    sourceRevisionId: "source",
    revisionNumber: 1,
    entry: "src/routes/index.tsx",
    inputHash: "c".repeat(64),
    compilerId: NATIVE_START_COMPILER_ID,
    compilerVersion: `${withThemeStartBuildIdentity(
      THEME_START_TOOLCHAIN.reactStart,
    )}.${NATIVE_PROOF_VERSION}`,
    toolchainId: START_TOOLCHAIN.id,
    buildMode: "native",
    files: [
      ...STARTER_THEME_FILES.filter((file) => !overrides.has(file.path)),
      ...overrides.values(),
    ],
    ...(options.sealedStaticPath
      ? {
          contentSnapshot: {
            publicationId: "pub-start-gap",
            storefrontId: "store",
            themeId: "theme",
            documents: [
              {
                item: {
                  id: "item-static",
                  publicationId: "pub-start-gap",
                  itemType: "template",
                  contentId: "page-static",
                  revisionId: "rev-static",
                  metadata: { routePath: options.sealedStaticPath },
                },
                document: {
                  version: 1,
                  sections: [],
                  renderPolicy: { mode: "ssg" },
                },
              },
            ],
          } as never,
        }
      : {}),
  };
}

const runBuild = (input: ThemeBuildRunnerInput) =>
  heldThemeBuildResult(
    new LocalViteThemeBuildRunner({
      maxDurationMs: 240_000,
    }).run(input),
  );

const text = (content: string | Uint8Array | undefined) =>
  content === undefined
    ? undefined
    : typeof content === "string"
      ? content
      : new TextDecoder().decode(content);

async function persistAndPlan(
  input: ThemeBuildRunnerInput,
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
      framework: "tanstack-start",
      contentPublicationId: input.contentSnapshot?.publicationId ?? null,
      artifactPrefix: null,
      startedAt: "2026-12-17T00:00:00.000Z",
      createdAt: "2026-12-17T00:00:00.000Z",
    } as StorefrontThemeBuildDTO,
    buildInput: input as unknown as StorefrontThemeBuildInput,
    artifacts: result.artifacts.map((artifact) =>
      themeBuildArtifactFromBytes({
        path: artifact.path,
        content: artifact.content,
        mimeType: artifact.mimeType,
      }),
    ),
    runnerManifest: result.manifestJson,
  });

  const wranglerArtifact = result.artifacts.find(
    (a) => a.path === "runtime/server/wrangler.json",
  );
  expect(wranglerArtifact).toBeTruthy();
  const planned = planThemeWorkerDeployment({
    target: "production",
    storefrontId: input.storefrontId,
    manifest: persisted.manifest,
    workerConfig: JSON.parse(text(wranglerArtifact?.content) ?? "{}") as Record<
      string,
      unknown
    >,
  });

  const readStored = async (artifactPath: string) => {
    const file = await store.getArtifact({
      storefrontId: input.storefrontId,
      themeId: input.themeId,
      buildId: input.buildId,
      path: artifactPath,
    });
    return file ? new TextDecoder().decode(await file.read()) : null;
  };

  return { r2Bucket, store, persisted, planned, readStored };
}

describe("native TanStack Start syntax gaps (round 1)", () => {
  it(
    "1. createFileRoute loader data: builds, passes production plan, and renders loader HTML",
    BUILD,
    async () => {
      const input = startInput(
        "start-gap-loader",
        ["/loader-demo"],
        [
          {
            path: "src/routes/loader-demo.tsx",
            content: `import { createFileRoute } from "@tanstack/react-router";
export const Route = createFileRoute("/loader-demo")({
  loader: async () => ({ headline: "LOADER-HEADLINE-OK" }),
  component: function LoaderDemo() {
    const data = Route.useLoaderData();
    return <main><h1>{data.headline}</h1></main>;
  },
});
`,
          },
        ],
        { sealedStaticPath: "/loader-demo" },
      );
      const result = await runBuild(input);
      const { planned, readStored } = await persistAndPlan(input, result);
      expect(planned.success, planned.success ? undefined : planned.message).toBe(true);
      const html = await readStored("runtime/client/loader-demo/index.html");
      expect(html).toContain("LOADER-HEADLINE-OK");
    },
  );

  it(
    "2. createServerFn called from a loader: builds, passes production plan, and renders HTML",
    BUILD,
    async () => {
      const input = startInput(
        "start-gap-server-fn",
        ["/fn-demo"],
        [
          {
            path: "src/routes/fn-demo.tsx",
            content: `import { createFileRoute } from "@tanstack/react-router";
import { createServerFn } from "@tanstack/react-start";

const getBadge = createServerFn({ method: "GET" }).handler(async () => {
  return { badge: "SERVER-FN-BADGE-OK" };
});

export const Route = createFileRoute("/fn-demo")({
  loader: () => getBadge(),
  component: function FnDemo() {
    const data = Route.useLoaderData();
    return <main><p>{data.badge}</p></main>;
  },
});
`,
          },
        ],
        { sealedStaticPath: "/fn-demo" },
      );
      const result = await runBuild(input);
      const { planned, readStored } = await persistAndPlan(input, result);
      expect(planned.success, planned.success ? undefined : planned.message).toBe(true);
      const html = await readStored("runtime/client/fn-demo/index.html");
      expect(html).toContain("SERVER-FN-BADGE-OK");
    },
  );

  it(
    "3. search params with validateSearch: builds, passes production plan, and renders default search HTML",
    BUILD,
    async () => {
      const input = startInput(
        "start-gap-validate-search",
        ["/search-demo"],
        [
          {
            path: "src/routes/search-demo.tsx",
            content: `import { createFileRoute } from "@tanstack/react-router";
export const Route = createFileRoute("/search-demo")({
  validateSearch: (search: Record<string, unknown>) => ({
    q: typeof search.q === "string" ? search.q : "DEFAULT-SEARCH-QUERY",
  }),
  component: function SearchDemo() {
    const { q } = Route.useSearch();
    return <main><p data-q={q}>{q}</p></main>;
  },
});
`,
          },
        ],
        { sealedStaticPath: "/search-demo" },
      );
      const result = await runBuild(input);
      const { planned, readStored } = await persistAndPlan(input, result);
      expect(planned.success, planned.success ? undefined : planned.message).toBe(true);
      const html = await readStored("runtime/client/search-demo/index.html");
      expect(html).toContain("DEFAULT-SEARCH-QUERY");
    },
  );

  it(
    "4. pathless layout route with <Outlet />: builds, passes production plan, and renders wrapper + child HTML",
    BUILD,
    async () => {
      const input = startInput(
        "start-gap-layout-outlet",
        ["/catalog"],
        [
          {
            path: "src/routes/_shop.tsx",
            content: `import { Outlet, createFileRoute } from "@tanstack/react-router";
export const Route = createFileRoute("/_shop")({
  component: () => (
    <div data-shell="SHOP-LAYOUT-SHELL">
      <nav>SHOP-LAYOUT-NAV</nav>
      <Outlet />
    </div>
  ),
});
`,
          },
          {
            path: "src/routes/_shop.catalog.tsx",
            content: `import { createFileRoute } from "@tanstack/react-router";
export const Route = createFileRoute("/_shop/catalog")({
  component: () => <section>SHOP-CATALOG-CHILD</section>,
});
`,
          },
        ],
        { sealedStaticPath: "/catalog" },
      );
      const result = await runBuild(input);
      const { planned, readStored } = await persistAndPlan(input, result);
      expect(planned.success, planned.success ? undefined : planned.message).toBe(true);
      const html = await readStored("runtime/client/catalog/index.html");
      expect(html).toContain("SHOP-LAYOUT-SHELL");
      expect(html).toContain("SHOP-LAYOUT-NAV");
      expect(html).toContain("SHOP-CATALOG-CHILD");
    },
  );

  it(
    "5. notFound() and notFoundComponent: builds and passes production plan",
    BUILD,
    async () => {
      const input = startInput(
        "start-gap-not-found",
        [],
        [
          {
            path: "src/routes/missing.tsx",
            content: `import { createFileRoute, notFound } from "@tanstack/react-router";
export const Route = createFileRoute("/missing")({
  loader: () => {
    throw notFound();
  },
  notFoundComponent: () => <main><h1>CUSTOM-NOT-FOUND-UI</h1></main>,
  component: () => <main>NEVER</main>,
});
`,
          },
        ],
      );
      const result = await runBuild(input);
      const { planned } = await persistAndPlan(input, result);
      expect(planned.success, planned.success ? undefined : planned.message).toBe(true);
      if (!result.success) return;
      const serverBundle = result.artifacts
        .filter((a) => a.path.startsWith("runtime/server/"))
        .map((a) => text(a.content) ?? "")
        .join("\n");
      expect(serverBundle).toContain("CUSTOM-NOT-FOUND-UI");
    },
  );

  it(
    "6. route head() meta: builds, passes production plan, and emits <title> + <meta> in HTML",
    BUILD,
    async () => {
      const input = startInput(
        "start-gap-head-meta",
        ["/meta-demo"],
        [
          {
            path: "src/routes/meta-demo.tsx",
            content: `import { createFileRoute } from "@tanstack/react-router";
export const Route = createFileRoute("/meta-demo")({
  head: () => ({
    meta: [
      { title: "START-HEAD-META-TITLE" },
      { name: "description", content: "START-HEAD-META-DESC" },
    ],
  }),
  component: () => <main><p>META-BODY-OK</p></main>,
});
`,
          },
        ],
        { sealedStaticPath: "/meta-demo" },
      );
      const result = await runBuild(input);
      const { planned, readStored } = await persistAndPlan(input, result);
      expect(planned.success, planned.success ? undefined : planned.message).toBe(true);
      const html = await readStored("runtime/client/meta-demo/index.html");
      expect(html).toContain("START-HEAD-META-TITLE");
      expect(html).toContain("START-HEAD-META-DESC");
    },
  );

  it(
    "7. ssr: false (selective SSR) on one route: builds and passes production plan",
    BUILD,
    async () => {
      const input = startInput(
        "start-gap-selective-ssr",
        [],
        [
          {
            path: "src/routes/client-only.tsx",
            content: `import { createFileRoute } from "@tanstack/react-router";
export const Route = createFileRoute("/client-only")({
  ssr: false,
  component: () => <main><p>CLIENT-ONLY-WIDGET</p></main>,
});
`,
          },
        ],
      );
      const result = await runBuild(input);
      const { planned } = await persistAndPlan(input, result);
      expect(planned.success, planned.success ? undefined : planned.message).toBe(true);
      if (!planned.success) return;
      expect(planned.plan.modules.length).toBeGreaterThan(0);
    },
  );

  it(
    "8. sealed static prerendered route (prerender in vite.config.ts): registers in staticPages, verifies R2 integrity, and excludes HTML from Worker assets",
    BUILD,
    async () => {
      const input = startInput(
        "start-gap-sealed-static",
        ["/static-page"],
        [
          {
            path: "src/routes/static-page.tsx",
            content: `import { createFileRoute } from "@tanstack/react-router";
export const Route = createFileRoute("/static-page")({
  component: () => <main><h1>SEALED-START-STATIC-OK</h1></main>,
});
`,
          },
        ],
        { sealedStaticPath: "/static-page" },
      );
      const result = await runBuild(input);
      const { r2Bucket, persisted, planned, readStored } = await persistAndPlan(
        input,
        result,
      );
      expect(planned.success, planned.success ? undefined : planned.message).toBe(true);
      if (!result.success || !planned.success) return;
      expect(
        persisted.manifest.runtime?.staticPages?.map((p) => p.path),
      ).toContain("/static-page");
      await verifyRegisteredStaticPagesArtifact({
        bucket: r2Bucket,
        build: {
          id: input.buildId,
          storefrontId: input.storefrontId,
          themeId: input.themeId,
          sourceRevisionId: input.sourceRevisionId,
          compilerId: input.compilerId,
          status: "succeeded",
          contentPublicationId: input.contentSnapshot!.publicationId,
          contentDependency: result.contentDependency,
          artifactPrefix: persisted.artifactPrefix,
          manifestJson: persisted.manifest,
        },
      });
      // Registered static HTML is served by Core from R2, not deployed to Worker assets.
      expect(
        planned.plan.assets.some((a) => a.servedPath === "/static-page/index.html"),
      ).toBe(false);
      const html = await readStored("runtime/client/static-page/index.html");
      expect(html).toContain("SEALED-START-STATIC-OK");
    },
  );
});
