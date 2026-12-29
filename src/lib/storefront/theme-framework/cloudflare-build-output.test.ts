// @vitest-environment node
import { describe, expect, it } from "vitest";
import {
  collectNativeAstroArtifact,
  nativeAstroAllowedPackages,
  nativeAstroCompilerIdentity,
  planNativeAstroBuild,
} from "./astro-native-build";
import { astroConfig, astroThemeFiles } from "./astro-native-prerender.fixtures";
import {
  checkCloudflareBuildOutputWorker,
  cloudflareBuildOutputWranglerConfig,
} from "./cloudflare-build-output";
import { themeToolchainsForFramework } from "./theme-toolchains";
import { readThemeBuildOutputText } from "../compiler/theme-build-outputs";
import { NATIVE_ASTRO_COMPILER_ID } from "@/lib/storefront/theme-framework/astro-native-build";
import { planThemeWorkerDeployment } from "../service/theme-worker-deployment-plan";

/**
 * `@astrojs/cloudflare` 15 (Astro 7.5): the project's Cloudflare config is
 * `cloudflare.config.ts`, and the build writes the Cloudflare Build Output
 * (`.cloudflare/output/v1/`) instead of `dist/` and a Wrangler deploy record.
 * The shapes below are what Astro 7.5.2 with the adapter 15.0.0 and
 * `@cloudflare/vite-plugin` 2.0.3 wrote on 2026-12-16; the real builds are
 * native-astro-runner.build.test.ts's and sandbox-theme-deps-smoke.test.ts's.
 */

const [ASTRO_74, ASTRO_75] = themeToolchainsForFramework("astro");

const OUT = ".cloudflare/output/v1";
const enc = (value: unknown) => JSON.stringify(value);

/** What the build of a server-rendered project with the adapter's defaults wrote. */
const DEFAULT_WORKER = {
  name: "theme",
  compatibilityDate: "2026-12-08",
  env: { ASSETS: { type: "assets" } },
  manifest: { type: "partial", mainModule: "entry.mjs", modules: {} },
};

const built = (
  worker: Record<string, unknown> = {},
  extra: Record<string, string> = {},
  record: Record<string, unknown> = {},
) =>
  new Map(
    Object.entries({
      [`${OUT}/config.json`]: enc({
        producer: { name: "@cloudflare/vite-plugin", version: "2.0.3" },
        buildContext: { isPreview: false, mode: "production" },
        ...record,
      }),
      [`${OUT}/workers/default/worker.config.json`]: enc({
        ...DEFAULT_WORKER,
        ...worker,
      }),
      [`${OUT}/workers/default/bundle/entry.mjs`]: "export default {}",
      [`${OUT}/workers/default/bundle/chunks/ssr_abc.mjs`]: "export {}",
      [`${OUT}/workers/default/assets/_headers`]:
        "/_astro/*\n  Cache-Control: public, max-age=31536000, immutable\n",
      [`${OUT}/workers/default/assets/index.html`]: "<h1>home</h1>",
      [`${OUT}/workers/prerender/worker.config.json`]: enc({
        name: "prerender",
        compatibilityDate: "2026-12-08",
        compatibilityFlags: ["nodejs_als"],
        env: {},
        manifest: { type: "partial", mainModule: "prerender-entry.x.mjs", modules: {} },
      }),
      ".cloudflare/state/v3/kv/miniflare-KVNamespaceObject/metadata.sqlite": "state",
      ".cloudflare/types/index.d.ts": "export {}",
      ...extra,
    }),
  );

const text = async (
  artifact: Awaited<ReturnType<typeof collectNativeAstroArtifact>>,
  path: string,
) => new TextDecoder().decode(await artifact.files.get(path)!.read());

describe("the Cloudflare Build Output of an Astro 7.5 build", () => {
  it("becomes the same artifact layout, with the Worker config the deployment plan reads", async () => {
    const artifact = await collectNativeAstroArtifact(
      built({
        compatibilityDate: "2026-11-01",
        compatibilityFlags: ["nodejs_compat"],
        observability: { enabled: true },
      }),
    );
    expect([...artifact.files.keys()].sort()).toEqual([
      "runtime/client/_headers",
      "runtime/client/index.html",
      "runtime/server/chunks/ssr_abc.mjs",
      "runtime/server/entry.mjs",
      "runtime/server/wrangler.json",
    ]);
    expect(artifact.workerEntry).toBe("runtime/server/entry.mjs");
    expect(artifact.clientAssetsDirectory).toBe("runtime/client");
    // Wrangler's shape, as a build with the earlier adapter leaves it: the
    // entry, the date and flags the build set, and the assets beside it.
    expect(JSON.parse(await text(artifact, "runtime/server/wrangler.json"))).toEqual({
      name: "theme",
      main: "entry.mjs",
      compatibility_date: "2026-11-01",
      compatibility_flags: ["nodejs_compat"],
      assets: { directory: "../client", binding: "ASSETS" },
      observability: { enabled: true },
    });
  });

  it("deploys the project's own variables, limits and placement as it wrote them", async () => {
    const artifact = await collectNativeAstroArtifact(
      built({
        env: {
          ASSETS: { type: "assets" },
          GREETING: { type: "text", value: "hello" },
          CONF: { type: "json", value: { a: 1 } },
        },
        limits: { cpuMs: 100, subrequests: 20 },
        placement: { mode: "smart" },
      }),
    );
    const workerConfig = JSON.parse(await text(artifact, "runtime/server/wrangler.json"));
    const plan = (config: unknown) => {
      const result = planThemeWorkerDeployment({
        target: "production",
        storefrontId: "store_1",
        manifest: {
          compilerId: NATIVE_ASTRO_COMPILER_ID,
          runtime: {
            workerEntry: "runtime/server/entry.mjs",
            clientAssetsDirectory: "runtime/client",
          },
          files: [...artifact.files.keys()].map((path) => ({ path, size: 1, sha256: "0".repeat(64) })),
        },
        workerConfig: config,
      } as unknown as Parameters<typeof planThemeWorkerDeployment>[0]);
      if (!result.success) throw new Error(result.message);
      return result.plan;
    };
    expect(plan(workerConfig).native).toEqual({
      vars: { GREETING: "hello", CONF: { a: 1 } },
      observabilityEnabled: false,
      limits: { cpu_ms: 100, subrequests: 20 },
      placement: { mode: "smart" },
    });
    // A site that sets none, and an older release holding what a build is
    // refused for now, deploy as they did.
    const { vars: _v, limits: _l, placement: _p, ...bare } = workerConfig;
    expect(plan(bare).native).toBeUndefined();
    expect(plan({ ...workerConfig, vars: { MORPH_X: "1" } }).native).toBeUndefined();
  });

  it("is deployed from the date and flags the build wrote, read as a Wrangler build's are", async () => {
    const artifact = await collectNativeAstroArtifact(
      built({
        compatibilityDate: "2026-11-01",
        compatibilityFlags: ["nodejs_compat"],
      }),
    );
    const workerConfig = JSON.parse(
      await text(artifact, "runtime/server/wrangler.json"),
    ) as Record<string, unknown>;
    const result = planThemeWorkerDeployment({
      target: "build-preview",
      storefrontId: "store_1",
      manifest: {
        runtime: {
          workerEntry: "runtime/server/entry.mjs",
          clientAssetsDirectory: "runtime/client",
        },
        files: [...artifact.files.keys()].map((path) => ({
          path,
          size: 1,
          sha256: "0".repeat(64),
        })),
      },
      workerConfig,
    } as unknown as Parameters<typeof planThemeWorkerDeployment>[0]);
    expect(result).toMatchObject({
      success: true,
      plan: {
        mainModule: "entry.mjs",
        compatibilityDate: "2026-11-01",
        compatibilityFlags: ["nodejs_compat"],
        assetsBinding: "ASSETS",
      },
    });
  });

  it("keeps the adapter's default date when cloudflare.config.ts sets none, and no flags", async () => {
    const artifact = await collectNativeAstroArtifact(built());
    expect(
      JSON.parse(await text(artifact, "runtime/server/wrangler.json")),
    ).toMatchObject({
      compatibility_date: "2026-12-08",
      compatibility_flags: [],
    });
  });

  it("leaves the tool state, the prerender Worker's config and the Worker's source maps out", async () => {
    const artifact = await collectNativeAstroArtifact(
      built(
        {},
        {
          [`${OUT}/workers/default/bundle/entry.mjs.map`]: "{}",
          [`${OUT}/workers/default/bundle/chunks/ssr_abc.mjs.map`]: "{}",
          [`${OUT}/workers/default/assets/_astro/app.js.map`]: "{}",
        },
      ),
    );
    const paths = [...artifact.files.keys()];
    expect(paths.some((path) => path.includes(".cloudflare"))).toBe(false);
    expect(paths.some((path) => path.includes("prerender"))).toBe(false);
    expect(
      paths.filter((path) => path.startsWith("runtime/server/") && /\.map$/.test(path)),
    ).toEqual([]);
    // A static asset's map is the author's file.
    expect(paths).toContain("runtime/client/_astro/app.js.map");
  });

  // Since the theme-owned bindings plan (owner decision 2026-12-17) D1, R2,
  // KV, send_email and rate-limit bindings and secrets are admitted
  // (site-bindings-admit.test.ts); every other binding type is refused.
  it("refuses a binding type Morph does not provide, saying which ones it does", async () => {
    await expect(
      collectNativeAstroArtifact(
        built({
          env: {
            ASSETS: { type: "assets" },
            JOBS: { type: "queue" },
            AI: { type: "ai" },
          },
        }),
      ),
    ).rejects.toThrow(
      /^NATIVE_BINDINGS_UNMAPPED: .*declares JOBS \(queue\), AI \(ai\), which Morph cannot map to its own resources yet\. Remove them from "env" in cloudflare\.config\.ts.*A Theme can declare D1, R2, KV, send_email and rate-limit bindings and secrets/,
    );
  });

  it("admits a secret by name, and never names the value of a variable it refuses", async () => {
    const admitted = await collectNativeAstroArtifact(
      built({ env: { ASSETS: { type: "assets" }, TOKEN: { type: "secret" } } }),
    );
    expect("metadata" in admitted && admitted.metadata).toEqual({
      siteBindings: { bindings: [], secrets: [{ name: "TOKEN" }], ignoredRoutingKeys: [] },
    });
    const refusal = await collectNativeAstroArtifact(
      built({
        env: {
          ASSETS: { type: "assets" },
          MORPH_GREETING: { type: "text", value: "do-not-print-me" },
          CONF: { type: "json", value: { a: "nor-me" } },
        },
      }),
    ).then(
      () => null,
      (error: Error) => error.message,
    );
    expect(refusal).toMatch(/^NATIVE_BINDING_NAME_CLASH: .*MORPH_GREETING/);
    expect(refusal).not.toContain("do-not-print-me");
    expect(refusal).not.toContain("nor-me");
  });

  it("refuses a trigger, a log destination, a limit and an account, each by name", async () => {
    for (const [worker, code] of [
      [
        { triggers: [{ type: "scheduled", schedule: "0 * * * *" }] },
        "NATIVE_WRANGLER_SETTING_UNSUPPORTED",
      ],
      [{ tailConsumers: [{ service: "logs" }] }, "NATIVE_WRANGLER_SETTING_UNSUPPORTED"],
      [{ limits: { cpuMs: 300_000 } }, "NATIVE_WRANGLER_SETTING_UNSUPPORTED"],
      [{ placement: { mode: "nearby" } }, "NATIVE_WRANGLER_CONFIG"],
      [{ exports: { Thing: {} } }, "NATIVE_WRANGLER_SETTING_UNSUPPORTED"],
      [{ observability: { enabled: true, logs: { enabled: true } } }, "NATIVE_WRANGLER_SETTING_UNSUPPORTED"],
      [{ assets: { notFoundHandling: "404-page" } }, "NATIVE_WRANGLER_ASSET_ROUTING"],
      [{ someFutureSetting: true }, "NATIVE_WRANGLER_SETTING_UNKNOWN"],
    ] as const) {
      await expect(
        collectNativeAstroArtifact(built(worker)),
        JSON.stringify(worker),
      ).rejects.toThrow(new RegExp(`^${code}: `));
    }
    await expect(
      collectNativeAstroArtifact(
        built({}, {}, { settings: { accountId: "0123456789abcdef0123456789abcdef" } }),
      ),
    ).rejects.toThrow(/^NATIVE_DEPLOY_TARGET: cloudflare\.config\.ts sets accountId/);
    // A domain is ignored with a notice saying where it is connected
    // (plan §3 c); nothing of it reaches the deploy config.
    const routed = await collectNativeAstroArtifact(
      built({ domains: ["shop.example.com"] }),
    );
    expect("warnings" in routed && routed.warnings).toEqual([
      expect.objectContaining({
        code: "SITE_ROUTING_IGNORED",
        message: expect.stringMatching(/shop\.example\.com.*Settings > Domains/),
      }),
    ]);
  });

  it("accepts the same settings when they declare nothing", async () => {
    await collectNativeAstroArtifact(
      built({ domains: [], triggers: [], observability: { enabled: false }, cache: { enabled: false } }),
    );
  });

  it("keeps the Images binding the adapter adds for <Image>, by its name", async () => {
    const ASSETS = { type: "assets" };
    const artifact = await collectNativeAstroArtifact(
      built({ env: { ASSETS, PICTURES: { type: "images" } } }),
    );
    expect(artifact).not.toHaveProperty("metadata.siteBindings");
    const config = artifact.files.get("runtime/server/wrangler.json")!;
    expect(JSON.parse(await readThemeBuildOutputText(config))).toMatchObject({
      images: { binding: "PICTURES" },
    });
    for (const env of [
      { ASSETS, A: { type: "images" }, B: { type: "images" } },
      { ASSETS, MORPH_IMAGES: { type: "images" } },
      { ASSETS, IMAGES: { type: "images", remote: true } },
    ]) {
      await expect(
        collectNativeAstroArtifact(built({ env })),
        JSON.stringify(env),
      ).rejects.toThrow(/^NATIVE_BINDINGS_UNMAPPED: /);
    }
  });

  it("declares the store Astro sessions need as the site's own KV, by the name the project gave it", async () => {
    for (const name of ["SESSION", "VISITORS"]) {
      const artifact = await collectNativeAstroArtifact(
        built({ env: { ASSETS: { type: "assets" }, [name]: { type: "kv" } } }),
      );
      expect(artifact).toMatchObject({
        metadata: { siteBindings: { bindings: [{ name, type: "kv" }] } },
      });
    }
  });

  it("keeps the Worker's own cache when the project turns it on, and no other cache setting", async () => {
    const config = async (cache?: unknown) =>
      JSON.parse(
        await text(
          await collectNativeAstroArtifact(built(cache ? { cache } : {})),
          "runtime/server/wrangler.json",
        ),
      ) as Record<string, unknown>;
    expect((await config({ enabled: true })).cache).toEqual({ enabled: true });
    expect(await config({ enabled: false })).toEqual(await config());
    await expect(
      config({ enabled: true, crossVersionCache: true }),
    ).rejects.toThrow(/^NATIVE_WRANGLER_SETTING_UNKNOWN: /);
  });

  it("refuses a second Worker, an entry the build did not write, and an output with both records", async () => {
    await expect(
      collectNativeAstroArtifact(
        built({}, { [`${OUT}/workers/aux/bundle/index.mjs`]: "export default {}" }),
      ),
    ).rejects.toThrow(/^NATIVE_BUILD_OUTPUT_UNSUPPORTED: .*a second Worker/);
    await expect(
      collectNativeAstroArtifact(
        built({}, { [`${OUT}/workers/prerender/bundle/entry.mjs`]: "export default {}" }),
      ),
    ).rejects.toThrow(/^NATIVE_BUILD_OUTPUT_UNSUPPORTED: /);
    for (const mainModule of ["missing.mjs", "../../../outside.mjs", "/abs.mjs"]) {
      await expect(
        collectNativeAstroArtifact(
          built({ manifest: { type: "partial", mainModule, modules: {} } }),
        ),
      ).rejects.toThrow(/^NATIVE_ARTIFACT_INCOMPLETE: /);
    }
    await expect(
      collectNativeAstroArtifact(
        built({}, { ".wrangler/deploy/config.json": enc({ configPath: "x" }) }),
      ),
    ).rejects.toThrow(/^NATIVE_ARTIFACT_AMBIGUOUS: /);
  });

  it("requires a compatibility date and an assets binding", () => {
    expect(() =>
      checkCloudflareBuildOutputWorker({ ...DEFAULT_WORKER, compatibilityDate: undefined }),
    ).toThrow(/^NATIVE_ARTIFACT_INCOMPLETE: .*compatibilityDate/);
    expect(() =>
      checkCloudflareBuildOutputWorker({
        ...DEFAULT_WORKER,
        env: { MORPH_ASSETS: { type: "assets" } },
      }),
    ).toThrow(/^NATIVE_BINDING_NAME_CLASH: /);
    expect(
      cloudflareBuildOutputWranglerConfig(
        checkCloudflareBuildOutputWorker(DEFAULT_WORKER),
      ),
    ).toEqual({
      name: "theme",
      main: "entry.mjs",
      compatibility_date: "2026-12-08",
      compatibility_flags: [],
      assets: { directory: "../client", binding: "ASSETS" },
    });
  });
});

describe("a static Astro 7.5 build's Cloudflare Build Output", () => {
  const staticSources = astroThemeFiles({
    config: astroConfig().replace('output: "server"', 'output: "static"'),
    plain: true,
  }).filter((file) => file.path !== "src/pages/ssr.astro" && file.path !== "wrangler.jsonc");
  const staticBuilt = (extra: Record<string, string> = {}) => {
    const outputs = built(
      { manifest: undefined },
      {
        [`${OUT}/workers/default/assets/about/index.html`]: "<h1>about</h1>",
        [`${OUT}/workers/default/assets/plain/index.html`]: "<h1>plain</h1>",
        [`${OUT}/workers/default/assets/_astro/app.js`]: "export {}",
        ...extra,
      },
    );
    outputs.delete(`${OUT}/workers/default/bundle/entry.mjs`);
    outputs.delete(`${OUT}/workers/default/bundle/chunks/ssr_abc.mjs`);
    for (const [path, content] of Object.entries(extra)) outputs.set(path, content);
    return outputs;
  };

  it("is the registered pages and their assets alone, with no Worker and no deployment file", async () => {
    const artifact = await collectNativeAstroArtifact(
      staticBuilt(),
      undefined,
      staticSources,
    );
    expect([...artifact.files.keys()].sort()).toEqual([
      "runtime/client/_astro/app.js",
      "runtime/client/about/index.html",
      "runtime/client/index.html",
      "runtime/client/plain/index.html",
    ]);
    expect("staticEntry" in artifact && artifact.staticEntry).toBe(
      "runtime/client/index.html",
    );
  });

  it("refuses a Worker bundle, an unregistered page, and a missing one", async () => {
    await expect(
      collectNativeAstroArtifact(
        staticBuilt({ [`${OUT}/workers/default/bundle/entry.mjs`]: "export default {}" }),
        undefined,
        staticSources,
      ),
    ).rejects.toThrow(/^ASTRO_STATIC_UNEXPECTED_OUTPUT: /);
    await expect(
      collectNativeAstroArtifact(
        staticBuilt({ [`${OUT}/workers/default/assets/extra/index.html`]: "x" }),
        undefined,
        staticSources,
      ),
    ).rejects.toThrow(/^ASTRO_STATIC_UNREGISTERED_HTML: /);
    const missing = staticBuilt();
    missing.delete(`${OUT}/workers/default/assets/plain/index.html`);
    await expect(
      collectNativeAstroArtifact(missing, undefined, staticSources),
    ).rejects.toThrow(/^ASTRO_STATIC_HTML_MISSING/);
  });
});

describe("a static Astro build with a named-param page that is not a collection route", () => {
  const NONCE = "a".repeat(32);
  const sources = [
    ...astroThemeFiles({
      config: astroConfig().replace('output: "server"', 'output: "static"'),
      plain: true,
    }).filter(
      (file) =>
        file.path !== "src/pages/ssr.astro" && file.path !== "wrangler.jsonc",
    ),
    {
      path: "src/pages/posts/[id].astro",
      content:
        "---\nexport function getStaticPaths() { return []; }\n---\n<p />\n",
    },
  ];
  const ASSETS = `${OUT}/workers/default/assets`;
  const STATIC_PAGES = ["/", "/about", "/plain"];
  const ndjson = (records: readonly Record<string, unknown>[]) =>
    records.map((record) => JSON.stringify(record)).join("\n") + "\n";
  /** What the build recorded it prerendered, and the HTML it wrote. */
  const staticBuilt = (
    recorded: readonly string[],
    html: readonly string[],
    record: (pages: readonly Record<string, unknown>[]) => string = ndjson,
  ) => {
    const outputs = built(
      { manifest: undefined },
      Object.fromEntries([
        [`${ASSETS}/_astro/app.js`, "export {}"],
        ...html.map((page) => [
          `${ASSETS}${page === "/" ? "" : page}/index.html`,
          "<h1>page</h1>",
        ]),
      ]),
    );
    outputs.delete(`${OUT}/workers/default/bundle/entry.mjs`);
    outputs.delete(`${OUT}/workers/default/bundle/chunks/ssr_abc.mjs`);
    outputs.set(
      ".morph/prerender-pages.ndjson",
      record([
        ...recorded.map((path) => ({ nonce: NONCE, path })),
        { nonce: NONCE, done: true },
      ]),
    );
    return outputs;
  };
  const collect = (
    outputs: Map<string, string>,
    ...nonce: [string | undefined] | []
  ) => collectNativeAstroArtifact(outputs, nonce.length ? nonce[0] : NONCE, sources);

  it("is the static pages and exactly the pages the build recorded for the template", async () => {
    const pages = [
      ...STATIC_PAGES,
      "/posts/hello",
      // Astro requests a page encoded; the record holds it as requested.
      "/posts/%E6%B8%85%E6%B0%B4%E6%A8%A1",
    ];
    const artifact = await collect(
      staticBuilt(pages, [...STATIC_PAGES, "/posts/hello", "/posts/清水模"]),
    );
    expect([...artifact.files.keys()].sort()).toEqual([
      "runtime/client/_astro/app.js",
      "runtime/client/about/index.html",
      "runtime/client/index.html",
      "runtime/client/plain/index.html",
      "runtime/client/posts/hello/index.html",
      "runtime/client/posts/清水模/index.html",
    ]);
  });

  it("refuses HTML the record does not name, whatever its path", async () => {
    // Written beside the pages by a plugin or a script: under the template…
    await expect(
      collect(staticBuilt(STATIC_PAGES, [...STATIC_PAGES, "/posts/planted"])),
    ).rejects.toThrow(/^ASTRO_STATIC_UNREGISTERED_HTML: posts\/planted\/index\.html$/);
    // …or outside every page template.
    await expect(
      collect(
        staticBuilt(
          [...STATIC_PAGES, "/posts/hello"],
          [...STATIC_PAGES, "/posts/hello", "/rogue"],
        ),
      ),
    ).rejects.toThrow(/^ASTRO_STATIC_UNREGISTERED_HTML: rogue\/index\.html$/);
  });

  it("refuses a recorded page that is of no page template, and one with no HTML", async () => {
    // A route an integration injected is recorded as Astro's own are.
    await expect(
      collect(
        staticBuilt([...STATIC_PAGES, "/rogue/page"], [...STATIC_PAGES, "/rogue/page"]),
      ),
    ).rejects.toThrow(/^ASTRO_STATIC_UNREGISTERED_HTML: \/rogue\/page$/);
    await expect(
      collect(staticBuilt([...STATIC_PAGES, "/posts/hello"], STATIC_PAGES)),
    ).rejects.toThrow(/^ASTRO_STATIC_HTML_MISSING/);
    // A static page the build did not render, though a file has its name.
    await expect(
      collect(staticBuilt(["/", "/about", "/posts/hello"], [...STATIC_PAGES, "/posts/hello"])),
    ).rejects.toThrow(/^ASTRO_STATIC_HTML_MISSING: \/plain$/);
  });

  it("takes the pages from this build's finished record alone", async () => {
    const pages = [...STATIC_PAGES, "/posts/hello"];
    // Another build's nonce.
    await expect(
      collect(staticBuilt(pages, pages), "b".repeat(32)),
    ).rejects.toThrow(/^NATIVE_PRERENDER_RECORD_INVALID: /);
    // No nonce to hold the record to.
    await expect(collect(staticBuilt(pages, pages), undefined)).rejects.toThrow(
      /^NATIVE_PRERENDER_RECORD_INVALID: /,
    );
    // No record.
    const missing = staticBuilt(pages, pages);
    missing.delete(".morph/prerender-pages.ndjson");
    await expect(collect(missing)).rejects.toThrow(
      /^NATIVE_PRERENDER_RECORD_INVALID: /,
    );
    // Unfinished: Astro never reached astro:build:done.
    await expect(
      collect(
        staticBuilt(pages, pages, (records) => ndjson(records.slice(0, -1))),
      ),
    ).rejects.toThrow(/^NATIVE_PRERENDER_RECORD_INVALID: /);
    // A line a Theme file or another build added.
    await expect(
      collect(
        staticBuilt(
          pages,
          [...pages, "/posts/other"],
          (records) =>
            ndjson([{ nonce: "c".repeat(32), path: "/posts/other" }, ...records]),
        ),
      ),
    ).rejects.toThrow(/^NATIVE_PRERENDER_RECORD_INVALID: /);
    // A path that is not a URL path.
    await expect(
      collect(staticBuilt([...pages, "/posts/%E6"], pages)),
    ).rejects.toThrow(/^NATIVE_PRERENDER_RECORD_INVALID: /);
  });
});

describe("an Astro plan on the cloudflare.config.ts toolchain", () => {
  const CLOUDFLARE_CONFIG = {
    path: "cloudflare.config.ts",
    content:
      'import { defineConfig } from "cf/config";\nexport default defineConfig({ worker: { name: "theme", compatibilityDate: "2026-11-01" } });\n',
  };
  const withoutWrangler = () =>
    astroThemeFiles().filter((file) => file.path !== "wrangler.jsonc");

  it("leaves cloudflare.config.ts in the project as written and supplies no Wrangler copy", () => {
    const plan = planNativeAstroBuild([...withoutWrangler(), CLOUDFLARE_CONFIG], {
      toolchain: ASTRO_75,
    });
    if (!plan.ok) throw new Error(plan.message);
    expect(plan.env).not.toHaveProperty("CLOUDFLARE_VITE_WRANGLER_CONFIG_PATH");
    const paths = plan.workspaceFiles.map((file) => file.path);
    expect(paths).not.toContain(".morph/wrangler.json");
    expect(
      plan.workspaceFiles.find((file) => file.path === "cloudflare.config.ts")
        ?.content,
    ).toBe(CLOUDFLARE_CONFIG.content);
    expect(plan.command).toEqual([
      "astro",
      "build",
      "--config",
      ".morph/astro.build.config.mjs",
    ]);
  });

  it("builds a project with neither config on the adapter's defaults", () => {
    const plan = planNativeAstroBuild(withoutWrangler(), { toolchain: ASTRO_75 });
    expect(plan.ok).toBe(true);
  });

  it("refuses a Wrangler file without cloudflare.config.ts, with the adapter's own remedy", () => {
    for (const path of ["wrangler.jsonc", "wrangler.json", "wrangler.toml"]) {
      const plan = planNativeAstroBuild(
        [...withoutWrangler(), { path, content: "{}" }],
        { toolchain: ASTRO_75 },
      );
      expect(plan).toMatchObject({ ok: false, code: "NATIVE_CLOUDFLARE_CONFIG" });
      if (!plan.ok) {
        expect(plan.message).toContain("cf migrate --bundler vite");
        expect(plan.message).toContain("@astrojs/cloudflare 15.0.0");
      }
    }
  });

  describe("a site that names no adapter, which `astro build` never loads one for", () => {
    const site = (
      wrangler: Record<string, unknown>,
      extra: readonly { path: string; content: string }[] = [],
      dependencies: Record<string, string> = {},
      config = 'import { defineConfig } from "astro/config";\nexport default defineConfig({});\n',
    ) => [
      {
        path: "package.json",
        content: JSON.stringify({ type: "module", dependencies: { astro: "^7.5.4", ...dependencies } }),
      },
      { path: "astro.config.mjs", content: config },
      { path: "src/pages/index.astro", content: "<h1>Home</h1>" },
      { path: "wrangler.jsonc", content: JSON.stringify({ name: "site", compatibility_date: "2026-09-01", ...wrangler }) },
      ...extra,
    ];
    const plan = (files: ReturnType<typeof site>) => planNativeAstroBuild(files, { toolchain: ASTRO_75 });
    const wrapper = (built: ReturnType<typeof plan>) => {
      if (!built.ok) throw new Error(built.message);
      expect(built.warnings ?? []).not.toContainEqual(
        expect.objectContaining({ code: "NATIVE_WRANGLER_CONFIG_IGNORED" }),
      );
      return built.workspaceFiles.find((file) => file.path === ".morph/astro.build.config.mjs")!.content;
    };

    it("builds a static site whose wrangler.jsonc only names its files", () => {
      expect(wrapper(plan(site({ assets: { directory: "./dist" } })))).not.toContain("@astrojs/cloudflare");
    });

    it("builds a Pages Functions site", () => {
      const files = site({ pages_build_output_dir: "./dist" }, [
        { path: "functions/_middleware.js", content: "export const onRequest = (c) => c.next();" },
      ]);
      expect(wrapper(plan(files))).not.toContain("@astrojs/cloudflare");
    });

    it.each([
      ["a Worker of its own", site({ main: "src/worker.ts", assets: { directory: "./dist" } })],
      ["the adapter as a package", site({ assets: { directory: "./dist" } }, [], { "@astrojs/cloudflare": "^15.0.0" })],
      ["a page rendered on demand", site({ assets: { directory: "./dist" } }, [
        { path: "src/pages/live.astro", content: "---\nexport const prerender = false;\n---\n<p>live</p>" },
      ])],
    ])("still refuses %s", (_label, files) => {
      expect(plan(files)).toMatchObject({ ok: false, code: "NATIVE_CLOUDFLARE_CONFIG" });
    });
  });

  it("says a wrangler.jsonc beside cloudflare.config.ts is not read, and copies nothing from it", () => {
    const plan = planNativeAstroBuild([...astroThemeFiles(), CLOUDFLARE_CONFIG], {
      toolchain: ASTRO_75,
    });
    if (!plan.ok) throw new Error(plan.message);
    expect(plan.warnings).toContainEqual(
      expect.objectContaining({
        code: "NATIVE_WRANGLER_CONFIG_IGNORED",
        path: "wrangler.jsonc",
      }),
    );
    expect(plan.workspaceFiles.map((file) => file.path)).not.toContain(
      ".morph/wrangler.json",
    );
  });

  it("never takes the build output or Miniflare's state from a Theme's source", () => {
    for (const path of [
      ".cloudflare/output/v1/config.json",
      ".cloudflare/output/v1/workers/default/worker.config.json",
      ".cloudflare/state/v3/kv/x.sqlite",
      ".Cloudflare/output/v1/config.json",
    ]) {
      for (const toolchain of [ASTRO_74, ASTRO_75]) {
        expect(
          planNativeAstroBuild(
            [...withoutWrangler(), { path, content: "{}" }],
            { toolchain },
          ),
        ).toMatchObject({ ok: false, code: "NATIVE_RESERVED_PATH" });
      }
    }
  });

  it("refuses cloudflare.config.ts on the wrangler.jsonc toolchain, which would ignore it", () => {
    const plan = planNativeAstroBuild([...astroThemeFiles(), CLOUDFLARE_CONFIG], {
      toolchain: ASTRO_74,
    });
    expect(plan).toMatchObject({ ok: false, code: "NATIVE_CLOUDFLARE_CONFIG" });
    // ...and the default plan is still the baseline's, unchanged.
    expect(planNativeAstroBuild(astroThemeFiles()).ok).toBe(true);
  });

  it("names its own Astro in the build's identity and allows its own packages", () => {
    expect(nativeAstroCompilerIdentity(ASTRO_75).version).toMatch(/^7\.5\.2\+/);
    expect(nativeAstroCompilerIdentity(ASTRO_74).version).toMatch(/^7\.4\.4\+/);
    expect(nativeAstroCompilerIdentity()).toEqual(
      nativeAstroCompilerIdentity(ASTRO_74),
    );
    expect(nativeAstroAllowedPackages([], ASTRO_75)).toContain("cf");
    expect(nativeAstroAllowedPackages([], ASTRO_74)).not.toContain("cf");
    expect(nativeAstroAllowedPackages()).toEqual(
      nativeAstroAllowedPackages([], ASTRO_74),
    );
  });
});

describe("pure-static adapterless Astro builds with integrations (7.5 and 7.4)", () => {
  const NONCE = "d".repeat(32);
  const starlightFiles = (extra: readonly { path: string; content: string }[] = []) => [
    { path: "package.json", content: JSON.stringify({ name: "docs-site", type: "module" }) },
    {
      path: "astro.config.mjs",
      content: `import { defineConfig } from "astro/config";
import starlight from "@astrojs/starlight";
export default defineConfig({
  site: "https://docs.example",
  integrations: [starlight({ title: "Docs" })],
});
`,
    },
    { path: "src/pages/index.astro", content: "<h1>Home</h1>" },
    { path: "src/pages/favicon.ico.ts", content: "export const GET = () => new Response();" },
    ...extra,
  ];
  const staticRecord = (nonce = NONCE) =>
    JSON.stringify({ nonce, adapterlessStatic: true, routeCount: 3 });

  it("collects flat dist only for a verified locked static Node build", async () => {
    const sources = starlightFiles([{
      path: "package-lock.json",
      content: JSON.stringify({ packages: { "node_modules/astro": { version: "7.3.1" } } }),
    }]);
    const out = new Map([
      [".morph/static-adapterless.json", staticRecord()],
      ["dist/index.html", "<h1>Home</h1>"],
    ]);
    const result = await collectNativeAstroArtifact(out, NONCE, sources);
    expect(result.files.has("runtime/client/index.html")).toBe(true);
    await expect(collectNativeAstroArtifact(out, NONCE, starlightFiles())).rejects.toThrow();
    await expect(collectNativeAstroArtifact(out, "a".repeat(32), sources)).rejects.toThrow();
    out.set("dist/_worker.js", "export default {}");
    await expect(collectNativeAstroArtifact(out, NONCE, sources)).rejects.toThrow("ASTRO_STATIC_UNEXPECTED_OUTPUT");
  });

  const build75 = (
    extra: Record<string, string> = {},
    workerOverrides: Record<string, unknown> = {},
  ) => {
    const out = built(
      { manifest: undefined, ...workerOverrides },
      {
        [`${OUT}/workers/default/assets/welcome-to-docs/index.html`]: "<h1>Docs</h1>",
        [`${OUT}/workers/default/assets/404.html`]: "<h1>Not Found</h1>",
        [`${OUT}/workers/default/assets/favicon.ico`]: "ICO",
        [`${OUT}/workers/default/assets/_headers`]:
          "/_astro/*\n  Cache-Control: public, max-age=31536000, immutable\n",
        [`${OUT}/workers/default/assets/_redirects`]:
          "/old /new 301\n/* /404.html 404\n",
        [`${OUT}/workers/default/assets/_routes.json`]: enc({
          version: 1,
          include: ["/*"],
          exclude: ["/_astro/*"],
        }),
        ".morph/static-adapterless.json": staticRecord(),
        ...extra,
      },
    );
    out.delete(`${OUT}/workers/default/bundle/entry.mjs`);
    out.delete(`${OUT}/workers/default/bundle/chunks/ssr_abc.mjs`);
    for (const [key, value] of Object.entries(extra)) out.set(key, value);
    return out;
  };

  const build74 = (
    extra: Record<string, string> = {},
    wranglerOverrides: Record<string, unknown> = {},
  ) =>
    new Map(
      Object.entries({
        ".wrangler/deploy/config.json": enc({ configPath: "../../dist/client/wrangler.json" }),
        "dist/client/wrangler.json": enc({
          name: "docs-site",
          compatibility_date: "2026-12-08",
          compatibility_flags: [],
          assets: { directory: "." },
          ...wranglerOverrides,
        }),
        "dist/client/.assetsignore": "wrangler.json\n.dev.vars\n",
        "dist/client/_headers": "/_astro/*\n  Cache-Control: public, max-age=31536000, immutable\n",
        "dist/client/_redirects": "/old /new 301\n/* /404.html 404\n",
        "dist/client/index.html": "<h1>Home</h1>",
        "dist/client/welcome-to-docs/index.html": "<h1>Docs</h1>",
        "dist/client/404.html": "<h1>Not Found</h1>",
        "dist/client/favicon.ico": "ICO",
        ".morph/static-adapterless.json": staticRecord(),
        ...extra,
      }),
    );

  it("collects valid pure-static adapterless Astro 7.5 output into a deployable static-assets Worker artifact", async () => {
    const artifact = await collectNativeAstroArtifact(build75(), NONCE, starlightFiles());
    expect("workerEntry" in artifact && artifact.workerEntry).toBe("runtime/server/entry.mjs");
    expect(artifact.files.has("runtime/client/index.html")).toBe(true);
    expect(artifact.files.has("runtime/client/welcome-to-docs/index.html")).toBe(true);
    expect(artifact.files.has("runtime/client/favicon.ico")).toBe(true);
    expect(artifact.files.has("runtime/client/404.html")).toBe(true);
    expect(artifact.files.has("runtime/client/_headers")).toBe(false);
    expect(artifact.files.has("runtime/client/_redirects")).toBe(false);
    expect(artifact.files.has("runtime/client/_routes.json")).toBe(false);
    expect("metadata" in artifact && artifact.metadata).toMatchObject({
      staticHeaders: expect.stringContaining("/_astro/*"),
      staticRedirects: "/old /new 301\n",
      notFoundHandling: "404-page",
    });
    const workerConfig = JSON.parse(await text(artifact, "runtime/server/wrangler.json"));
    expect(workerConfig.kv_namespaces).toBeUndefined();
    expect(workerConfig.images).toBeUndefined();
    expect(workerConfig.assets).toEqual({
      directory: "../client",
      binding: "ASSETS",
      not_found_handling: "404-page",
    });
    const planned = planThemeWorkerDeployment({
      target: "build-preview",
      storefrontId: "sf-1",
      manifest: {
        schemaVersion: 1,
        buildId: "b-1",
        storefrontId: "sf-1",
        themeId: "t-1",
        sourceRevisionId: "r-1",
        compilerId: "astro-native",
        compilerVersion: "7.5.2",
        artifactEntry: "runtime/server/entry.mjs",
        runtime: {
          kind: "cloudflare-worker",
          workerEntry: "runtime/server/entry.mjs",
          clientAssetsDirectory: "runtime/client",
          ...("metadata" in artifact ? artifact.metadata : {}),
        },
        files: [...artifact.files.entries()].map(([p, f]) => ({
          path: p,
          sizeBytes: f.size,
          sha256: f.sha256,
          contentType: p.endsWith(".html") ? "text/html" : "application/octet-stream",
        })),
      } as never,
      workerConfig,
    });
    expect(planned.success, planned.success ? "" : planned.message).toBe(true);
  });

  it("collects valid pure-static adapterless Astro 7.4 output (dist/client/wrangler.json)", async () => {
    const artifact = await collectNativeAstroArtifact(build74(), NONCE, starlightFiles());
    expect("workerEntry" in artifact && artifact.workerEntry).toBe("runtime/server/entry.mjs");
    expect(artifact.files.has("runtime/client/welcome-to-docs/index.html")).toBe(true);
    expect("metadata" in artifact && artifact.metadata).toMatchObject({
      staticRedirects: "/old /new 301\n",
      notFoundHandling: "404-page",
    });
  });

  it("refuses missing Worker for dynamic, explicit-adapter, missing/wrong-nonce record, unexpected bundle, bindings, and bad routing files", async () => {
    // Missing or wrong nonce record.
    const noRecord = build75();
    noRecord.delete(".morph/static-adapterless.json");
    await expect(
      collectNativeAstroArtifact(noRecord, NONCE, starlightFiles()),
    ).rejects.toThrow(/^NATIVE_ARTIFACT_INCOMPLETE: /);
    await expect(
      collectNativeAstroArtifact(
        build75({ ".morph/static-adapterless.json": staticRecord("e".repeat(32)) }),
        NONCE,
        starlightFiles(),
      ),
    ).rejects.toThrow(/^NATIVE_ARTIFACT_INCOMPLETE: /);

    // Explicit adapter, prerender = false, redirects, server:defer, actions must refuse missing Worker.
    const nonStaticCases = [
      starlightFiles().map((f) =>
        f.path === "astro.config.mjs" ? { ...f, content: astroConfig() } : f,
      ),
      starlightFiles([{ path: "src/pages/live.astro", content: "---\nexport const prerender = false;\n---" }]),
      starlightFiles([{ path: "src/pages/index.astro", content: "<Card server:defer />" }]),
      starlightFiles([{ path: "src/actions/index.ts", content: "export const server = {};" }]),
      starlightFiles().map((f) =>
        f.path === "astro.config.mjs"
          ? { ...f, content: 'export default { redirects: { "/a": "/b" } };' }
          : f,
      ),
    ];
    for (const sources of nonStaticCases) {
      await expect(
        collectNativeAstroArtifact(build75(), NONCE, sources),
      ).rejects.toThrow(/^NATIVE_ARTIFACT_INCOMPLETE: /);
    }

    // Unexpected Worker bundle file.
    await expect(
      collectNativeAstroArtifact(
        build75({ [`${OUT}/workers/default/bundle/entry.mjs`]: "export default {}" }),
        NONCE,
        starlightFiles(),
      ),
    ).rejects.toThrow(/^ASTRO_STATIC_UNEXPECTED_OUTPUT: /);
    await expect(
      collectNativeAstroArtifact(
        build74({ "dist/server/entry.mjs": "export default {}" }),
        NONCE,
        starlightFiles(),
      ),
    ).rejects.toThrow(/^ASTRO_STATIC_UNEXPECTED_OUTPUT: /);

    // Bindings / images binding refused.
    await expect(
      collectNativeAstroArtifact(
        build75({}, { env: { ASSETS: { type: "assets" }, DB: { type: "d1" } } }),
        NONCE,
        starlightFiles(),
      ),
    ).rejects.toThrow(/^SITE_BINDING_STATIC: /);
    await expect(
      collectNativeAstroArtifact(
        build75({}, { env: { ASSETS: { type: "assets" }, IMAGES: { type: "images" } } }),
        NONCE,
        starlightFiles(),
      ),
    ).rejects.toThrow(/^SITE_BINDING_STATIC: /);
    await expect(
      collectNativeAstroArtifact(
        build74({}, { kv_namespaces: [{ binding: "SESSION", id: "abc" }] }),
        NONCE,
        starlightFiles(),
      ),
    ).rejects.toThrow(/^SITE_BINDING_STATIC: /);

    // Forbidden _headers, hijacked _redirects, malformed _routes.json.
    await expect(
      collectNativeAstroArtifact(
        build75({ [`${OUT}/workers/default/assets/_headers`]: "/*\n  Set-Cookie: a=1\n" }),
        NONCE,
        starlightFiles(),
      ),
    ).rejects.toThrow(/STATIC_HEADERS_INVALID/);
    await expect(
      collectNativeAstroArtifact(
        build75({ [`${OUT}/workers/default/assets/_redirects`]: "/_morph/x /evil 302\n" }),
        NONCE,
        starlightFiles(),
      ),
    ).rejects.toThrow(/STATIC_REDIRECTS_INVALID/);
    await expect(
      collectNativeAstroArtifact(
        build75({ [`${OUT}/workers/default/assets/_routes.json`]: "{bad json" }),
        NONCE,
        starlightFiles(),
      ),
    ).rejects.toThrow(/PAGES_ROUTES_INVALID/);

    // No HTML output refused.
    const noHtml = build75();
    for (const k of [...noHtml.keys()]) {
      if (k.endsWith(".html")) noHtml.delete(k);
    }
    await expect(
      collectNativeAstroArtifact(noHtml, NONCE, starlightFiles()),
    ).rejects.toThrow(/^NATIVE_ARTIFACT_INCOMPLETE: /);

    // Explicit-adapter server build with missing Worker bundle is refused on both 7.5 and 7.4.
    const serverSources = [
      { path: "astro.config.mjs", content: astroConfig() },
      { path: "src/pages/index.astro", content: "<h1>Home</h1>" },
    ];
    const missingWorker75 = built({ manifest: undefined });
    missingWorker75.delete(`${OUT}/workers/default/bundle/entry.mjs`);
    await expect(
      collectNativeAstroArtifact(missingWorker75, NONCE, serverSources),
    ).rejects.toThrow(/^NATIVE_ARTIFACT_INCOMPLETE: /);
    const missingWorker74 = build74();
    missingWorker74.delete(".morph/static-adapterless.json");
    await expect(
      collectNativeAstroArtifact(missingWorker74, NONCE, serverSources),
    ).rejects.toThrow(/^NATIVE_ARTIFACT_INCOMPLETE: /);
  });
});
