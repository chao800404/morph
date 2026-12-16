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
    });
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

  it("refuses a binding cloudflare.config.ts declares, saying whose domains and secrets are", async () => {
    await expect(
      collectNativeAstroArtifact(
        built({
          env: {
            ASSETS: { type: "assets" },
            CACHE: { type: "kv" },
            DB: { type: "d1" },
          },
        }),
      ),
    ).rejects.toThrow(
      /^NATIVE_BINDINGS_UNMAPPED: .*declares CACHE \(kv\), DB \(d1\), which Morph cannot map to its own resources yet\. Remove them from "env" in cloudflare\.config\.ts.*Domains, bindings and secrets of a Theme Worker are Morph's/,
    );
  });

  it("refuses a secret by name, and never names a variable's value", async () => {
    await expect(
      collectNativeAstroArtifact(
        built({ env: { ASSETS: { type: "assets" }, TOKEN: { type: "secret" } } }),
      ),
    ).rejects.toThrow(/^NATIVE_SECRET_UNMAPPED: .*TOKEN.*Secrets reach a Theme Worker only from Morph/);
    const refusal = await collectNativeAstroArtifact(
      built({
        env: {
          ASSETS: { type: "assets" },
          GREETING: { type: "text", value: "do-not-print-me" },
          CONF: { type: "json", value: { a: "nor-me" } },
        },
      }),
    ).then(
      () => null,
      (error: Error) => error.message,
    );
    expect(refusal).toMatch(/^NATIVE_VARS_UNMAPPED: .*GREETING, CONF/);
    expect(refusal).not.toContain("do-not-print-me");
    expect(refusal).not.toContain("nor-me");
  });

  it("refuses a domain, a trigger, a log destination, a limit and an account, each by name", async () => {
    for (const [worker, code] of [
      [{ domains: ["shop.example.com"] }, "NATIVE_ROUTE_CLAIM"],
      [
        { triggers: [{ type: "scheduled", schedule: "0 * * * *" }] },
        "NATIVE_WRANGLER_SETTING_UNSUPPORTED",
      ],
      [{ tailConsumers: [{ service: "logs" }] }, "NATIVE_WRANGLER_SETTING_UNSUPPORTED"],
      [{ limits: { cpuMs: 100 } }, "NATIVE_WRANGLER_SETTING_UNSUPPORTED"],
      [{ placement: { mode: "smart" } }, "NATIVE_WRANGLER_SETTING_UNSUPPORTED"],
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
    // The domain refusal says where a domain is connected.
    await expect(
      collectNativeAstroArtifact(built({ domains: ["shop.example.com"] })),
    ).rejects.toThrow(/connect the domain in Settings > Domains/);
  });

  it("accepts the same settings when they declare nothing", async () => {
    await collectNativeAstroArtifact(
      built({ domains: [], triggers: [], observability: { enabled: false }, cache: { enabled: false } }),
    );
  });

  it("names Astro's own settings for the adapter's default bindings, before the generic refusal", async () => {
    await expect(
      collectNativeAstroArtifact(
        built({ env: { ASSETS: { type: "assets" }, SESSION: { type: "kv" } } }),
      ),
    ).rejects.toThrow(/^ASTRO_SESSION_BINDING_UNSUPPORTED: .*session: false/);
    await expect(
      collectNativeAstroArtifact(
        built({ env: { ASSETS: { type: "assets" }, IMAGES: { type: "images" } } }),
      ),
    ).rejects.toThrow(/^ASTRO_IMAGES_BINDING_UNSUPPORTED: /);
    await expect(
      collectNativeAstroArtifact(built({ cache: { enabled: true } })),
    ).rejects.toThrow(/^ASTRO_WORKER_CACHE_UNSUPPORTED: /);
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
