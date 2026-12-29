// @vitest-environment node
import { describe, expect, it } from "vitest";
import {
  collectNativeAstroArtifact,
  planNativeAstroBuild,
} from "./astro-native-build";
import { astroConfig, astroThemeFiles } from "./astro-native-prerender.fixtures";
import { planNativeStartBuild } from "./tanstack-start-native-build";

// docs/astro-theme-plan.md 5.2.4: a Wrangler config is optional for Astro;
// what the build produces is checked either way, and the tool directories
// never come from a Theme's source.

const withoutWrangler = () =>
  astroThemeFiles().filter((file) => file.path !== "wrangler.jsonc");

describe("an Astro plan's Wrangler config", () => {
  it("uses the project's own, through Morph's copy, when it has one", () => {
    const plan = planNativeAstroBuild(astroThemeFiles());
    if (!plan.ok) throw new Error(plan.message);
    expect(plan.env.CLOUDFLARE_VITE_WRANGLER_CONFIG_PATH).toBe(
      ".morph/wrangler.json",
    );
    expect(plan.workspaceFiles.map((file) => file.path)).toContain(
      ".morph/wrangler.json",
    );
  });

  it("leaves the adapter's defaults when it has none", () => {
    const plan = planNativeAstroBuild(withoutWrangler());
    if (!plan.ok) throw new Error(plan.message);
    expect(plan.env).not.toHaveProperty("CLOUDFLARE_VITE_WRANGLER_CONFIG_PATH");
    expect(plan.workspaceFiles.map((file) => file.path)).not.toContain(
      ".morph/wrangler.json",
    );
  });

  it.each([
    [
      "wrangler.toml",
      'name = "x"\ncompatibility_date = "2026-03-27"\npages_build_output_dir = "./dist"\n',
    ],
    [
      "wrangler.jsonc",
      '{ // Pages\n "name": "x", "compatibility_date": "2026-03-27", "pages_build_output_dir": "dist", }',
    ],
  ])("plans Pages Functions projects for %s with Wrangler compilation instead of refusing", (path, content) => {
    const plan = planNativeAstroBuild([
      ...withoutWrangler(),
      { path, content },
      { path: "functions/api/stats.ts", content: "export const onRequest = () => new Response();" },
    ]);
    expect(plan.ok).toBe(true);
    if (!plan.ok) return;
    expect(plan.pagesFunctionsCompile?.args).toEqual(
      expect.arrayContaining(["pages", "functions", "build", "functions"]),
    );
  });

  it("refuses a wrangler.toml before the build, with or without another config", () => {
    for (const files of [withoutWrangler(), astroThemeFiles()]) {
      const plan = planNativeAstroBuild([
        ...files,
        { path: "wrangler.toml", content: 'name = "x"\n' },
      ]);
      expect(plan).toMatchObject({ ok: false, code: "NATIVE_WRANGLER_CONFIG" });
    }
  });

  it("refuses a project config that declares a binding Morph cannot map, previews included", () => {
    for (const config of [
      '{ "name": "x", "d1_databases": [{ "binding": "DB" }] }',
      '{ "name": "x", "previews": { "r2_buckets": [{ "binding": "B" }] } }',
    ]) {
      const plan = planNativeAstroBuild([
        ...withoutWrangler(),
        { path: "wrangler.jsonc", content: config },
      ]);
      expect(plan).toMatchObject({
        ok: false,
        code: "NATIVE_BINDINGS_UNMAPPED",
      });
    }
  });
});

describe("an Astro config's options", () => {
  it("refuses a configPath passed to the adapter, but not one in a comment or string", () => {
    const withOption = planNativeAstroBuild(
      astroThemeFiles({
        config: astroConfig().replace(
          "inspectorPort: false",
          'inspectorPort: false, configPath: "./other.jsonc"',
        ),
      }),
    );
    expect(withOption).toMatchObject({
      ok: false,
      code: "NATIVE_CUSTOM_CONFIG_PATH",
    });
    for (const config of [
      astroConfig('// configPath: "./other.jsonc"'),
      astroConfig('vite: { define: { LABEL: "configPath: ./other.jsonc" } },'),
    ]) {
      const plan = planNativeAstroBuild(astroThemeFiles({ config }));
      expect(plan.ok).toBe(true);
    }
  });

  it("holds only the adapter call to configPath: another plugin's option is not refused", () => {
    const config = astroConfig().replace(
      "export default",
      'import other from "other-plugin";\nexport default',
    ).replace(
      "session: false,",
      'session: false,\n  integrations: [other({ configPath: "./other.json" })],',
    );
    expect(planNativeAstroBuild(astroThemeFiles({ config })).ok).toBe(true);
  });

  it("refuses configPath in the adapter's options under any local name, shorthand or quoted", () => {
    for (const adapter of [
      "cloudflare({ configPath })",
      'cloudflare({ "configPath": "./x.jsonc" })',
      'cloudflare({ ["configPath"]: "./x.jsonc" })',
    ]) {
      const config = astroConfig().replace(
        'cloudflare({ imageService: "passthrough", inspectorPort: false })',
        adapter,
      );
      expect(planNativeAstroBuild(astroThemeFiles({ config }))).toMatchObject({
        ok: false,
        code: "NATIVE_CUSTOM_CONFIG_PATH",
      });
    }
    const renamed = astroConfig()
      .replace("import cloudflare from", "import adapterFn from")
      .replace(
        'cloudflare({ imageService: "passthrough", inspectorPort: false })',
        'adapterFn({ configPath: "./x.jsonc" })',
      );
    expect(planNativeAstroBuild(astroThemeFiles({ config: renamed }))).toMatchObject({
      ok: false,
      code: "NATIVE_CUSTOM_CONFIG_PATH",
    });
  });

  it("refuses adapter options Morph cannot read, naming that they must be a literal object", () => {
    for (const adapter of [
      "cloudflare(options)",
      "cloudflare({ ...options })",
      "cloudflare({ [key]: 1 })",
    ]) {
      const config = astroConfig().replace(
        'cloudflare({ imageService: "passthrough", inspectorPort: false })',
        adapter,
      );
      const plan = planNativeAstroBuild(astroThemeFiles({ config }));
      expect(plan).toMatchObject({
        ok: false,
        code: "NATIVE_CUSTOM_CONFIG_PATH",
      });
      if (!plan.ok) expect(plan.message).toContain("literal object");
    }
    // No options at all, and a literal without configPath, are fine.
    for (const adapter of ["cloudflare()", "cloudflare({ imageService: \"compile\" })"]) {
      const config = astroConfig().replace(
        'cloudflare({ imageService: "passthrough", inspectorPort: false })',
        adapter,
      );
      expect(planNativeAstroBuild(astroThemeFiles({ config })).ok).toBe(true);
    }
  });

  it("warns, without refusing, when the config declares a Vite proxy", () => {
    const plan = planNativeAstroBuild(
      astroThemeFiles({
        config: astroConfig(
          'vite: { server: { proxy: { "/api": "http://127.0.0.1:9" } } },',
        ),
      }),
    );
    if (!plan.ok) throw new Error(plan.message);
    expect(plan.warnings).toContainEqual(
      expect.objectContaining({
        code: "PREVIEW_PROXY_INACTIVE",
        path: "astro.config.mjs",
      }),
    );
  });

  it("ignores example environment files and .npmrc, warns, and keeps them out of the build", () => {
    const plan = planNativeAstroBuild(
      astroThemeFiles({
        extra: [
          { path: ".env.example", content: "SECRET=example" },
          { path: ".npmrc", content: "//registry/:_authToken=secret-token" },
          { path: "src/pages/_x.ts", content: 'navigator.serviceWorker.register("/sw.js")' },
        ],
      }),
    );
    if (!plan.ok) throw new Error(plan.message);
    const paths = plan.workspaceFiles.map((file) => file.path);
    expect(plan.warnings).toContainEqual(
      expect.objectContaining({
        code: "NATIVE_SERVICE_WORKER_PUBLISHED_ONLY",
        path: "src/pages/_x.ts",
      }),
    );
    expect(paths).not.toContain(".env.example");
    expect(paths).not.toContain(".npmrc");
    expect(plan.warnings).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          code: "NATIVE_ENV_EXAMPLE_IGNORED",
          path: ".env.example",
        }),
        expect.objectContaining({
          code: "NATIVE_PACKAGE_MANAGER_CONFIG_IGNORED",
          path: ".npmrc",
        }),
      ]),
    );
    expect(JSON.stringify(plan.warnings)).not.toContain("secret-token");
  });

  it("says which .npmrc settings the install honours when the Theme installs from its lockfile", () => {
    const plan = planNativeAstroBuild(
      astroThemeFiles({
        extra: [
          { path: ".npmrc", content: "legacy-peer-deps=true\nsave-exact=true\n" },
          { path: "package-lock.json", content: "{}" },
        ],
      }),
    );
    if (!plan.ok) throw new Error(plan.message);
    const warning = (plan.warnings ?? []).find(
      (entry) => entry.code === "NATIVE_PACKAGE_MANAGER_CONFIG_IGNORED",
    );
    expect(warning?.message).toContain("honours legacy-peer-deps");
    expect(warning?.message).toContain("does not use save-exact");
    expect(warning?.message).not.toContain("ignores this file");
  });

  it("still refuses a real .env file", () => {
    const plan = planNativeAstroBuild(
      astroThemeFiles({
        extra: [{ path: ".env.production", content: "SECRET=1" }],
      }),
    );
    expect(plan).toMatchObject({ ok: false, code: "NATIVE_SECRET_UNMAPPED" });
  });
});

describe("a native build's source", () => {
  const reserved = [
    ".wrangler/state/v3/kv/miniflare-KVNamespaceObject/data.sqlite",
    ".wrangler/deploy/config.json",
    ".morph/astro-build-integration.mjs",
    ".Wrangler/state/x",
  ];

  it("never supplies the build's tool or Morph directories (Astro)", () => {
    for (const path of reserved) {
      expect(
        planNativeAstroBuild([...astroThemeFiles(), { path, content: "x" }]),
      ).toMatchObject({ ok: false, code: "NATIVE_RESERVED_PATH" });
    }
  });

  it("never supplies them for Start either", () => {
    const start = [
      { path: "vite.config.ts", content: "export default {};" },
      {
        path: "wrangler.jsonc",
        content:
          // A compatibility date: the Wrangler key contract requires one.
          '{ "name": "x", "main": "@tanstack/react-start/server-entry", "compatibility_date": "2025-09-02" }',
      },
    ];
    expect(planNativeStartBuild(start).ok).toBe(true);
    for (const path of reserved) {
      expect(
        planNativeStartBuild([...start, { path, content: "x" }]),
      ).toMatchObject({ ok: false, code: "NATIVE_RESERVED_PATH" });
    }
  });
});

const enc = (value: unknown) => JSON.stringify(value);
const built = (
  worker: Record<string, unknown>,
  extra: Record<string, string> = {},
) =>
  new Map(
    Object.entries({
      ".wrangler/deploy/config.json": enc({
        configPath: "../../dist/server/wrangler.json",
      }),
      "dist/server/wrangler.json": enc({
        main: "entry.mjs",
        assets: { binding: "ASSETS", directory: "../client" },
        ...worker,
      }),
      "dist/server/entry.mjs": "export default {}",
      "dist/client/index.html": "<h1>home</h1>",
      ".wrangler/state/v3/kv/data.sqlite": "state",
      ...extra,
    }),
  );

describe("the Worker config an Astro build wrote", () => {
  it("passes with the adapter's own defaults, and leaves the tool state out", async () => {
    const artifact = (await collectNativeAstroArtifact(
      built({
        compatibility_date: "2026-10-01",
        compatibility_flags: [],
        kv_namespaces: [],
      }),
    ));
    expect(
      [...artifact.files.keys()].some((path) => path.includes(".wrangler")),
    ).toBe(false);
  });

  it("leaves the Worker's source maps out of the artifact, as none is deployed with it", async () => {
    const artifact = await collectNativeAstroArtifact(
      built(
        {},
        {
          "dist/server/entry.mjs.map": "{}",
          "dist/server/chunks/page_abc.mjs": "export {}",
          "dist/server/chunks/page_abc.mjs.map": "{}",
          "dist/server/chunks/Page.MAP": "{}",
          // A static asset is the author's to publish; only the Worker's
          // own maps are the build's by-product.
          "dist/client/_astro/app.js.map": "{}",
        },
      ),
    );
    const paths = [...artifact.files.keys()].sort();
    expect(
      paths.filter(
        (path) => path.startsWith("runtime/server/") && /\.map$/i.test(path),
      ),
    ).toEqual([]);
    expect(paths).toContain("runtime/server/entry.mjs");
    expect(paths).toContain("runtime/server/chunks/page_abc.mjs");
    expect(paths).toContain("runtime/client/_astro/app.js.map");
  });

  it("is refused when it declares a binding Morph cannot map, whoever wrote it", async () => {
    for (const worker of [
      { d1_databases: [{ binding: "DB" }] },
      { previews: { queues: { producers: [{ binding: "Q" }] } } },
    ]) {
      await expect(async () => collectNativeAstroArtifact(built(worker))).rejects.toThrow(
        /^NATIVE_BINDINGS_UNMAPPED: /,
      );
    }
  });

  it("is refused when the tool state lands inside the Worker's directory", async () => {
    await expect(async () =>
      collectNativeAstroArtifact(
        built({}, { "dist/server/.wrangler/state/v3/kv/data.sqlite": "state" }),
      ),
    ).rejects.toThrow(/^NATIVE_ARTIFACT_TOOL_STATE: /);
  });
});

describe("an Astro build and @morph/sdk/astro", () => {
  it("carries the platform's SDK copy and names it in the build's identity", async () => {
    const {
      themeMorphSdkAstroMiddlewareFile,
      themeMorphSdkFiles,
      themeMorphSdkSourceHash,
    } = await import("../compiler/theme-morph-sdk");
    const { nativeAstroCompilerIdentity } =
      await import("./astro-native-build");
    const plan = planNativeAstroBuild(astroThemeFiles());
    if (!plan.ok) throw new Error("fixture: the plan is refused");
    const planned = new Map(
      plan.workspaceFiles.map((file) => [file.path, file.content]),
    );
    for (const sdk of [
      ...themeMorphSdkFiles(),
      themeMorphSdkAstroMiddlewareFile(),
    ]) {
      expect(planned.get(sdk.path), sdk.path).toBe(sdk.content);
    }
    // The SDK's identifier, then the Web Worker guard's
    // (theme-worker-guard-version.ts).
    expect(
      nativeAstroCompilerIdentity().version.includes(
        `+morph-sdk.${themeMorphSdkSourceHash().slice(0, 16)}.`,
      ),
    ).toBe(true);
  });
});

describe("an Astro build and the D3 Hide guard", () => {
  it("names the Astro Hide guard version in its identity, read back apart from Start's", async () => {
    const { buildAstroHideGuardVersion, buildHideGuardVersion } =
      await import("../compiler/theme-morph-sdk");
    const { nativeAstroCompilerIdentity } =
      await import("./astro-native-build");
    const { ASTRO_HIDE_GUARD_VERSION } = await import("./astro-hide-guard");
    const version = nativeAstroCompilerIdentity().version;
    expect(buildAstroHideGuardVersion(version)).toBe(ASTRO_HIDE_GUARD_VERSION);
    // Start's reader never mistakes it for its own guard.
    expect(buildHideGuardVersion(version)).toBeNull();
    // A build recorded before the guard names none.
    expect(
      buildAstroHideGuardVersion(version.replace(`.${ASTRO_HIDE_GUARD_VERSION}`, "")),
    ).toBeNull();
    expect(buildAstroHideGuardVersion(null)).toBeNull();
    expect(version.length).toBeLessThanOrEqual(50);
  });
});

describe("Astro Wrangler site resources", () => {
  const files = (extra = {}) => [...withoutWrangler(), {
    path: "wrangler.jsonc",
    content: enc({
      compatibility_date: "2026-09-01",
      d1_databases: [{ binding: "DB", database_id: "author-db", database_name: "original" }],
      kv_namespaces: [{ binding: "CACHE", id: "author-kv" }],
      r2_buckets: [{ binding: "FILES", bucket_name: "author-bucket" }],
      secrets: { required: ["API_TOKEN"] },
      ...extra,
    }),
  }];
  it("keeps declarations out of the deploy config and seals them beside Astro sessions", async () => {
    const plan = planNativeAstroBuild(files());
    if (!plan.ok) throw new Error(plan.message);
    const config = plan.workspaceFiles.find(f => f.path === ".morph/wrangler.json")!;
    expect(config.content).not.toMatch(/author-|API_TOKEN|kv_namespaces/);
    const artifact = await collectNativeAstroArtifact(
      built({ kv_namespaces: [{ binding: "SESSION" }] }), undefined, files(),
    );
    expect(artifact).toMatchObject({ metadata: { siteBindings: {
      bindings: expect.arrayContaining([
        { type: "kv", name: "SESSION" }, { type: "kv", name: "CACHE" },
        { type: "d1", name: "DB", migrationsDir: null }, { type: "r2", name: "FILES" },
      ]),
      secrets: [{ name: "API_TOKEN" }],
    } } });
    await expect(collectNativeAstroArtifact(
      built({ kv_namespaces: [{ binding: "DB" }] }), undefined, files(),
    )).rejects.toThrow(/DB/);
  });
  it("rejects remote access, name collisions and nested binding overrides", () => {
    for (const extra of [
      { kv_namespaces: [{ binding: "CACHE", remote: true }] },
      { secrets: { required: ["DB"] } },
      { previews: { kv_namespaces: [{ binding: "SIDE" }] } },
      { env: { production: { kv_namespaces: [{ binding: "SIDE" }] } } },
    ]) expect(planNativeAstroBuild(files(extra)).ok).toBe(false);
  });
});
