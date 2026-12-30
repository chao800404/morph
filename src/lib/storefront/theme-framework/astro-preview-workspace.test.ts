// @vitest-environment node
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { runInNewContext } from "node:vm";
import { describe, expect, it } from "vitest";

import { ATOMIC_WRITE_TEMP_PATTERN } from "../compiler/atomic-write-temp";
import { THEME_PREVIEW_BRIDGE_PATH } from "../compiler/theme-preview-bridge-entry";
import {
  THEME_PREVIEW_START_CLIENT_PATH,
  THEME_PREVIEW_START_WORKER_PATH,
} from "../compiler/theme-preview-start-runtime";
import type { PlanThemeWorkspaceInput } from "../compiler/theme-sandbox-workspace";
import { refuseThemeWorkspacePath } from "../compiler/theme-workspace-path";
import {
  ASTRO_HIDE_GUARD_VERSION,
  ASTRO_HIDE_PREVIEW_PLAN_PATH,
} from "./astro-hide-guard";
import { astroHidePreviewPlanText } from "./astro-hide-plan";
import {
  astroConfig,
  astroThemeFiles,
  collectionThemeFiles,
} from "./astro-native-prerender.fixtures";
import { COLLECTIONS_SCHEMA_FILE } from "../collections/astro-collection-loaders";
import { parseThemeDeclarationAst } from "../ast/theme-content-fields-source";
import {
  ASTRO_PREVIEW_CONFIG_PATH,
  ASTRO_PREVIEW_DEV_SERVER,
  ASTRO_PREVIEW_INTEGRATION_PATH,
  ASTRO_PREVIEW_NODE_MIDDLEWARE_PATH,
  ASTRO_PREVIEW_WRANGLER_PATH,
  planAstroPreviewWorkspace,
} from "./astro-preview-workspace";
import { themeToolchainsForFramework } from "./theme-toolchains";
import { SITE_D1_MIGRATIONS_VIRTUAL_ID } from "../site-bindings/site-binding-live-preview";
import {
  THEME_MORPH_SDK_ASTRO_MIDDLEWARE,
  themeMorphSdkAstroMiddlewareFile,
  themeMorphSdkFiles,
} from "../compiler/theme-morph-sdk";

const input = (
  files: PlanThemeWorkspaceInput["files"],
  overrides: Partial<PlanThemeWorkspaceInput> = {},
): PlanThemeWorkspaceInput => ({
  files,
  entry: null,
  buildId: "preview-1",
  approvedDependencies: new Set(),
  mode: "preview-server",
  ...overrides,
});

const planned = (files: PlanThemeWorkspaceInput["files"]) => {
  const plan = planAstroPreviewWorkspace(input(files));
  if (!plan.ok) throw new Error(plan.errorMessage);
  return {
    plan,
    file: (path: string) =>
      (
        plan.workspaceFiles.find(
          (file) => file.path === `/workspace/${path}`,
        ) as { content: string } | undefined
      )?.content,
  };
};

describe("an Astro Live Preview workspace", () => {
  it("is the project's files unchanged, plus Morph's own beside them", () => {
    const files = astroThemeFiles();
    const { plan, file } = planned(files);
    for (const authored of files) {
      expect(file(authored.path), authored.path).toBe(authored.content);
    }
    for (const path of [
      ASTRO_PREVIEW_CONFIG_PATH,
      ASTRO_PREVIEW_INTEGRATION_PATH,
      ASTRO_PREVIEW_WRANGLER_PATH,
      THEME_PREVIEW_START_WORKER_PATH,
      THEME_PREVIEW_START_CLIENT_PATH,
      THEME_PREVIEW_BRIDGE_PATH,
    ]) {
      expect(file(path), path).toBeTruthy();
    }
    expect(plan.workspaceFingerprint).toMatch(/^[0-9a-f]{64}$/);
  });

  it("imports the project's config and replaces only the adapter, for the preview", () => {
    const { file } = planned(astroThemeFiles());
    const wrapper = file(ASTRO_PREVIEW_CONFIG_PATH)!;
    expect(wrapper).toContain('import themeConfig from "../astro.config.mjs";');
    expect(wrapper).toContain(
      "cloudflare({ inspectorPort: false, persistState: false, remoteBindings: false })",
    );
    expect(wrapper).toContain("adapter: false && own.adapter === undefined");
    expect(wrapper).toContain("devToolbar: { enabled: false }");
    expect(wrapper).toContain("morphAstroPreview()");
    expect(wrapper).toContain('createRequire(import.meta.url)("./astro-preview-integration.mjs")');
  });

  it("previews static projects without granting theme code the supplied image service", () => {
    const plan = planAstroPreviewWorkspace(input(astroThemeFiles(), {
      platformPackages: ["@astrojs/cloudflare"],
    }));
    if (!plan.ok) throw new Error(plan.errorMessage);
    const wrapper = plan.workspaceFiles.find(
      (file) => file.path === "/workspace/" + ASTRO_PREVIEW_CONFIG_PATH,
    );
    expect(wrapper).toMatchObject({
      content: expect.stringContaining('adapter: true && own.adapter === undefined && (own.output ?? "static") === "static"'),
    });
    expect(wrapper).toMatchObject({
      content: expect.stringContaining('imageService: "passthrough"'),
    });
  });

  it("enters through the preview Worker entry wrapping Astro's own server entry", () => {
    const { file } = planned(astroThemeFiles());
    expect(JSON.parse(file(ASTRO_PREVIEW_WRANGLER_PATH)!)).toMatchObject({
      main: `../${THEME_PREVIEW_START_WORKER_PATH}`,
    });
    expect(JSON.parse(file(ASTRO_PREVIEW_WRANGLER_PATH)!)).not.toHaveProperty(
      "kv_namespaces",
    );
    expect(file(THEME_PREVIEW_START_WORKER_PATH)).toContain(
      'import startEntry from "@astrojs/cloudflare/entrypoints/server";',
    );
    // The dev server finds that config the way the Cloudflare plugin reads it.
    expect(ASTRO_PREVIEW_DEV_SERVER.env).toMatchObject({
      CLOUDFLARE_VITE_WRANGLER_CONFIG_PATH: ASTRO_PREVIEW_WRANGLER_PATH,
      ASTRO_TELEMETRY_DISABLED: "1",
    });
  });

  it("loads the bridge as a document, with no router", () => {
    const client = planned(astroThemeFiles()).file(
      THEME_PREVIEW_START_CLIENT_PATH,
    )!;
    expect(client).toContain("DOMContentLoaded");
    expect(client).not.toContain("__TSR_ROUTER__");
    expect(client).not.toContain("__morphPreviewRouter");
  });

  it("tells the bridge it navigates as documents, before the bridge loads (D3)", () => {
    const client = planned(astroThemeFiles()).file(
      THEME_PREVIEW_START_CLIENT_PATH,
    )!;
    const declared = client.indexOf(
      'globalThis.__morphPreviewNavigation = "document";',
    );
    expect(declared).toBeGreaterThan(-1);
    expect(declared).toBeLessThan(
      client.indexOf(`import("/${THEME_PREVIEW_BRIDGE_PATH}")`),
    );
  });

  // The bridge reads which snapshot a page shows from the document's own
  // navigation entry, and the editor waits for a new document after each
  // navigation. Astro's <ClientRouter /> swaps the next page into the
  // document in hand, whose entry still names the first page's snapshot.
  describe("a page with Astro's <ClientRouter />", () => {
    type Listener = (event: Record<string, unknown>) => void;
    const listeners = () => {
      const heard = new Map<string, { listener: Listener; capture: boolean }>();
      const client = planned(astroThemeFiles())
        .file(THEME_PREVIEW_START_CLIENT_PATH)!
        .replace(/^import .*;\n/, "")
        .replace(/await import\([^)]*\);/g, "");
      runInNewContext(`(async () => { ${client} })()`, {
        document: {
          readyState: "complete",
          addEventListener: (
            type: string,
            listener: Listener,
            options?: { capture?: boolean },
          ) => heard.set(type, { listener, capture: options?.capture === true }),
        },
        documentPreviewRuntimeChannel: () => ({}),
      });
      return heard;
    };
    const element = () => {
      const attributes = new Map<string, string>();
      return {
        attributes,
        setAttribute: (name: string, value: string) =>
          attributes.set(name, value),
      };
    };

    it("follows a link as a document: Astro's own data-astro-reload, set before its listener", () => {
      const click = listeners().get("click");
      const link = element();
      expect(click?.capture).toBe(true);
      click!.listener({
        composedPath: () => [{ closest: () => link }],
      });
      expect(link.attributes.get("data-astro-reload")).toBe("");
      // A click on no link is nobody's navigation.
      click!.listener({ composedPath: () => [{ closest: () => null }] });
    });

    it("sends a form as a document, its fields with it", () => {
      const submit = listeners().get("submit");
      const form = element();
      expect(submit?.capture).toBe(true);
      submit!.listener({ target: form });
      expect(form.attributes.get("data-astro-reload")).toBe("");
    });

    it("has navigate() load the page, but never drops the fields it was given", () => {
      const prepare = listeners().get("astro:before-preparation");
      const prevented = (formData?: unknown) => {
        let refused = false;
        prepare!.listener({
          formData,
          preventDefault: () => {
            refused = true;
          },
        });
        return refused;
      };
      expect(prevented()).toBe(true);
      expect(prevented({})).toBe(false);
    });
  });

  it("guards imports, relays HMR over HTTP and states what the dev server may read", () => {
    const integration = planned(astroThemeFiles()).file(
      ASTRO_PREVIEW_INTEGRATION_PATH,
    )!;
    expect(integration).toContain("morph:astro-preview-import-guard");
    expect(integration).toContain('name: "morph-preview-http-hmr"');
    expect(integration).toContain("fs: { strict: true, allow: [");
    expect(integration).toContain('"astro"');
    // Polling sees every file; a save's temporary file is none of the
    // Theme's (atomicWriteTempPath).
    expect(integration).toContain(
      `watch: { usePolling: true, interval: 100, ignored: [${ATOMIC_WRITE_TEMP_PATTERN}] },`,
    );
    // Never the shared toolchain's own cache.
    expect(integration).toContain(
      'const depsCacheDir = path.join(workspaceRoot, ".vite");',
    );
    expect(integration).toContain("cacheDir: depsCacheDir,");
  });

  it("is refused without exactly one Astro config, and for a build", () => {
    const withoutConfig = astroThemeFiles().filter(
      (file) => file.path !== "astro.config.mjs",
    );
    expect(planAstroPreviewWorkspace(input(withoutConfig))).toMatchObject({
      ok: false,
      errorMessage: expect.stringMatching(/^NATIVE_ASTRO_CONFIG: /),
    });
    expect(
      planAstroPreviewWorkspace(
        input([...astroThemeFiles(), { path: "astro.config.ts", content: "" }]),
      ),
    ).toMatchObject({ ok: false });
    expect(
      planAstroPreviewWorkspace(input(astroThemeFiles(), { mode: "build" })),
    ).toMatchObject({ ok: false });
  });

  it("never lets an authored file stand in for one Morph writes", () => {
    expect(
      planAstroPreviewWorkspace(
        input([
          ...astroThemeFiles(),
          {
            path: THEME_PREVIEW_START_WORKER_PATH,
            content: "export default {}",
          },
        ]),
      ),
    ).toMatchObject({
      ok: false,
      errorMessage: expect.stringMatching(/^NATIVE_RESERVED_PATH: /),
    });
  });

  it("says which adapter options the preview does not carry over", () => {
    const plan = planAstroPreviewWorkspace(
      input(
        astroThemeFiles({
          config: astroConfig().replace(
            'imageService: "passthrough"',
            'imageService: "compile"',
          ),
        }),
      ),
    );
    expect(plan.ok && plan.previewWarnings).toEqual([
      expect.objectContaining({
        path: "astro.config.mjs",
        message: expect.stringContaining("imageService"),
      }),
    ]);
  });

  it("does not take an adapter option or a proxy from a comment", () => {
    const config = astroConfig()
      .replace('imageService: "passthrough", ', "")
      .replace(
        "export default defineConfig({",
        '// imageService: "compile"\n// server: { proxy: {} }\nexport default defineConfig({',
      );
    const plan = planAstroPreviewWorkspace(
      input(astroThemeFiles({ config })),
    );
    if (!plan.ok) throw new Error(plan.errorMessage);
    expect(plan.previewWarnings).toEqual([]);
  });

  it("warns about a proxy declared in the Astro config", () => {
    const plan = planAstroPreviewWorkspace(
      input(
        astroThemeFiles({
          config: astroConfig(
            'vite: { server: { proxy: { "/api": "http://127.0.0.1:9" } } },',
          ),
        }),
      ),
    );
    if (!plan.ok) throw new Error(plan.errorMessage);
    expect(plan.previewWarnings).toContainEqual(
      expect.objectContaining({
        path: "astro.config.mjs",
        message: expect.stringContaining("server.proxy"),
      }),
    );
  });

  it("leaves example variables and .npmrc out of the preview, with a warning", () => {
    const plan = planAstroPreviewWorkspace(
      input(
        astroThemeFiles({
          extra: [
            { path: ".npmrc", content: "//registry/:_authToken=secret-token" },
            { path: ".env.example", content: "SECRET=1" },
          ],
        }),
      ),
    );
    if (!plan.ok) throw new Error(plan.errorMessage);
    const paths = plan.workspaceFiles.map((file) =>
      file.path.replace(/^\/workspace\//, ""),
    );
    expect(paths).not.toContain(".npmrc");
    expect(paths).not.toContain(".env.example");
    expect(plan.previewWarnings).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          path: ".npmrc",
          message: expect.stringContaining("ignores"),
        }),
        expect.objectContaining({
          path: ".env.example",
          message: expect.stringContaining("ignores"),
        }),
      ]),
    );
    expect(JSON.stringify(plan.previewWarnings)).not.toContain("secret-token");
  });

  it("leaves real .env*, .dev.vars* and package-manager configs out, naming only the path", () => {
    const plan = planAstroPreviewWorkspace(
      input(
        astroThemeFiles({
          extra: [
            { path: ".env", content: "VITE_SECRET=vite-secret-value" },
            { path: ".env.production", content: "OTHER=prod-secret-value" },
            { path: ".dev.vars", content: "TOKEN=dev-vars-secret" },
            { path: ".yarnrc.yml", content: "npmAuthToken: yarn-secret" },
          ],
        }),
      ),
    );
    if (!plan.ok) throw new Error(plan.errorMessage);
    const paths = plan.workspaceFiles.map((file) =>
      file.path.replace(/^\/workspace\//, ""),
    );
    for (const left of [".env", ".env.production", ".dev.vars", ".yarnrc.yml"]) {
      expect(paths).not.toContain(left);
      expect(plan.previewWarnings).toEqual(
        expect.arrayContaining([expect.objectContaining({ path: left })]),
      );
    }
    const everything = JSON.stringify(plan.workspaceFiles);
    for (const value of [
      "vite-secret-value",
      "prod-secret-value",
      "dev-vars-secret",
      "yarn-secret",
    ]) {
      expect(everything).not.toContain(value);
      expect(JSON.stringify(plan.previewWarnings)).not.toContain(value);
    }
  });

  it("changes its fingerprint with any byte of the project", () => {
    const one = planned(astroThemeFiles()).plan.workspaceFingerprint;
    const two = planned(
      astroThemeFiles({
        extra: [{ path: "src/pages/x.astro", content: "<p/>" }],
      }),
    ).plan.workspaceFingerprint;
    expect(one).not.toBe(two);
  });
});

describe("an Astro Live Preview workspace and Hide (D3)", () => {
  it("lays out Core's Hide plan, and without one every page unguarded", () => {
    const files = astroThemeFiles();
    const { file } = planned(files);
    const failClosed = JSON.parse(file(ASTRO_HIDE_PREVIEW_PLAN_PATH)!) as {
      version: string;
      pages: { path: string; sites: unknown[]; sha256: unknown }[];
    };
    expect(failClosed.version).toBe(ASTRO_HIDE_GUARD_VERSION);
    expect(failClosed.pages.length).toBeGreaterThan(0);
    for (const page of failClosed.pages) {
      expect(page).toMatchObject({ sites: [], sha256: null });
    }
    // Nothing covered either: every .astro file is checked (finding 7).
    expect((failClosed as unknown as { sources: unknown }).sources).toEqual({});
    const plan = {
      version: ASTRO_HIDE_GUARD_VERSION,
      pages: [
        {
          path: "src/pages/index.astro",
          routePath: "/",
          sha256: "a".repeat(64),
          frontmatterEnd: 3,
          sites: [{ start: 10, end: 20, slot: "hero" }],
        },
      ],
      sources: { "src/pages/index.astro": "a".repeat(64) },
    } as const;
    const given = planAstroPreviewWorkspace(input(files, { astroHidePlan: plan }));
    if (!given.ok) throw new Error(given.errorMessage);
    expect(
      (
        given.workspaceFiles.find(
          (entry) => entry.path === `/workspace/${ASTRO_HIDE_PREVIEW_PLAN_PATH}`,
        ) as { content: string }
      ).content,
    ).toBe(astroHidePreviewPlanText(plan));
  });

  it("never takes the plan from the Theme", () => {
    expect(
      planAstroPreviewWorkspace(
        input([
          ...astroThemeFiles(),
          { path: ASTRO_HIDE_PREVIEW_PLAN_PATH, content: "{}" },
        ]),
      ),
    ).toMatchObject({
      ok: false,
      errorMessage: expect.stringMatching(/^NATIVE_RESERVED_PATH: /),
    });
    expect(refuseThemeWorkspacePath(ASTRO_HIDE_PREVIEW_PLAN_PATH)).toMatch(
      /^RESERVED_THEME_BUILD_PATH: /,
    );
  });
});

describe("an Astro Live Preview workspace and @morph/sdk/astro", () => {
  it("carries the platform's SDK copy, and adds its middleware before the author's", () => {
    const { file } = planned(astroThemeFiles());
    for (const sdk of [
      ...themeMorphSdkFiles(),
      themeMorphSdkAstroMiddlewareFile(),
    ]) {
      expect(file(sdk.path), sdk.path).toBe(sdk.content);
    }
    const integration = file(ASTRO_PREVIEW_INTEGRATION_PATH)!;
    expect(integration).toContain(
      `addMiddleware({ order: "pre", entrypoint: path.join(workspaceRoot, ${JSON.stringify(THEME_MORPH_SDK_ASTRO_MIDDLEWARE)}) })`,
    );
    // The exact name, aliased to the platform's copy.
    expect(integration).toContain('".morph/sdk/astro/index.ts"');
  });

  it("hands the content config's morphLoader this preview's drafts, with a schema from the workspace declaration", () => {
    const { file } = planned(collectionThemeFiles());
    // The field types, from the workspace draft of src/morph/collections.ts.
    expect(JSON.parse(file(COLLECTIONS_SCHEMA_FILE)!)).toEqual({
      collections: {
        cases: { fields: { title: { type: "text" }, year: { type: "number" } } },
      },
    });
    const integration = file(ASTRO_PREVIEW_INTEGRATION_PATH)!;
    // Parses as the module it is written as.
    expect(() => parseThemeDeclarationAst(integration)).not.toThrow();
    expect(integration).toContain('Symbol.for("morph.sdk.collectionsSource")');
    expect(integration).toContain('refreshContent({ loaders: ["morph-loader"] })');
    // Fixed once set: Theme code cannot put another source in its place.
    expect(integration).toContain("writable: false");
    expect(integration).toContain("configurable: false");
    // A Theme without the declaration gets an empty schema file, no refusal.
    expect(
      JSON.parse(planned(astroThemeFiles()).file(COLLECTIONS_SCHEMA_FILE)!),
    ).toEqual({ collections: {} });
  });

  it("refuses a content config a build would refuse: a schema beside morphLoader, or a loader it cannot prove", () => {
    const withConfig = (content: string) =>
      planAstroPreviewWorkspace(
        input(
          collectionThemeFiles().map((entry) =>
            entry.path === "src/content.config.ts" ? { ...entry, content } : entry,
          ),
        ),
      );
    const duplicate = withConfig(`import { defineCollection } from "astro:content";
import { z } from "astro/zod";
import { morphLoader } from "@morph/sdk/astro";
export const collections = { cases: defineCollection({ loader: morphLoader("cases"), schema: z.object({}) }) };
`);
    expect(duplicate).toMatchObject({ ok: false, stage: "preview-workspace" });
    expect(duplicate.ok ? "" : duplicate.errorMessage).toContain(
      "COLLECTION_SCHEMA_DUPLICATE",
    );
    const unproven = withConfig(`import { defineCollection } from "astro:content";
import { morphLoader } from "@morph/sdk/astro";
const name = "cases";
export const collections = { cases: defineCollection({ loader: morphLoader(name) }) };
`);
    expect(unproven.ok ? "" : unproven.errorMessage).toContain(
      "COLLECTION_LOADER_UNPROVEN",
    );
  });

  it("never lets the Theme write the collections schema file", () => {
    const plan = planAstroPreviewWorkspace(
      input([
        ...astroThemeFiles(),
        { path: COLLECTIONS_SCHEMA_FILE, content: "{}" },
      ]),
    );
    expect(plan.ok).toBe(false);
  });
});


describe("the site's D1 migrations in an Astro Live Preview", () => {
  const astro75 = themeToolchainsForFramework("astro").find((toolchain) =>
    (toolchain.directDependencies.astro ?? "").startsWith("7.5."),
  )!;
  const onCloudflareConfig = () => [
    ...astroThemeFiles().filter((file) => file.path !== "wrangler.jsonc"),
    {
      path: "cloudflare.config.ts",
      content:
        'import { defineConfig } from "cf/config";\nexport default defineConfig({ worker: { name: "theme", compatibilityDate: "2026-11-01" }, env: { AUTH_DB: { type: "d1" } } });\n',
    },
    {
      path: "package-lock.json",
      content: JSON.stringify({
        packages: {
          "node_modules/astro": { version: astro75.directDependencies.astro },
        },
      }),
    },
  ];

  it("are applied to the local database by the preview Worker on the adapter that reads cloudflare.config.ts", () => {
    const { file } = planned(onCloudflareConfig());
    const integration = file(ASTRO_PREVIEW_INTEGRATION_PATH)!;
    expect(integration).toContain('name: "morph:site-d1-migrations"');
    expect(integration).toContain("siteD1MigrationsPlugin");
    const worker = file(THEME_PREVIEW_START_WORKER_PATH)!;
    expect(worker).toContain(`from "${SITE_D1_MIGRATIONS_VIRTUAL_ID}"`);
    expect(worker).toContain("await ensureSiteD1Migrations(env);");
  });

  it("are not looked for on the adapter that reads wrangler.jsonc", () => {
    const { file } = planned(astroThemeFiles());
    expect(file(ASTRO_PREVIEW_INTEGRATION_PATH)).not.toContain("morph:site-d1-migrations");
    expect(file(THEME_PREVIEW_START_WORKER_PATH)).not.toContain("ensureSiteD1Migrations");
  });

  it("give the dev server no value of Morph's or the site's", () => {
    // Only these two; Miniflare reads secrets from process.env, so a Morph
    // value here would reach the site's Worker (theme-owned-bindings-plan 3 f).
    expect(ASTRO_PREVIEW_DEV_SERVER.env).toEqual({
      CLOUDFLARE_VITE_WRANGLER_CONFIG_PATH: ASTRO_PREVIEW_WRANGLER_PATH,
      ASTRO_TELEMETRY_DISABLED: "1",
      // Its own version lookup would be listed as a host the site asked for.
      ASTRO_DISABLE_UPDATE_CHECK: "true",
    });
  });
});

it("uses local stand-ins and the declared migration directory for Astro Wrangler previews", () => {
  const { file } = planned(astroThemeFiles().map(f => f.path !== "wrangler.jsonc" ? f : {
    ...f, content: JSON.stringify({
      compatibility_date: "2026-09-01",
      kv_namespaces: [{ binding: "CACHE", id: "customer-id" }],
      d1_databases: [{ binding: "DB", database_name: "customer-db", migrations_dir: "sql" }],
      r2_buckets: [{ binding: "FILES", bucket_name: "customer-files" }],
      secrets: { required: ["API_TOKEN"] },
    }),
  }));
  const config = file(ASTRO_PREVIEW_WRANGLER_PATH)!;
  expect(config).not.toMatch(/customer-/);
  expect(JSON.parse(config)).toMatchObject({
    kv_namespaces: [{ binding: "CACHE" }], d1_databases: [{ binding: "DB" }],
    r2_buckets: [{ binding: "FILES" }],
    // Its name alone: what stands for it comes from the dev server's process.
    secrets: { required: ["API_TOKEN"] },
  });
  expect(file(ASTRO_PREVIEW_INTEGRATION_PATH)).toContain('"binding":"DB","directory":"sql"');
});

describe("adapterless all-static Astro Live Preview (Node prerender)", () => {
  const adapterlessFiles = (extra: readonly { path: string; content: string }[] = []) => [
    { path: "package.json", content: JSON.stringify({ name: "static-site", type: "module" }) },
    {
      path: "astro.config.mjs",
      content: `import { defineConfig } from "astro/config";
export default defineConfig({ site: "https://example.com" });
`,
    },
    { path: "src/pages/index.astro", content: "<html><head><title>Hi</title></head><body>Hi</body></html>" },
    ...extra,
  ];

  it("enables Node prerender, compile image service, targeted optimizeDeps, and Node middleware ordered before SDK middleware", async () => {
    const plan = planAstroPreviewWorkspace(
      input(adapterlessFiles(), { platformPackages: ["@astrojs/cloudflare"] }),
    );
    if (!plan.ok) throw new Error(plan.errorMessage);
    const get = (rel: string) =>
      (plan.workspaceFiles.find((f) => f.path === `/workspace/${rel}`) as { content: string } | undefined)?.content;

    const wrapper = get(ASTRO_PREVIEW_CONFIG_PATH)!;
    expect(wrapper).toContain('imageService: "compile", prerenderEnvironment: "node"');
    expect(wrapper).toContain("morphAstroPreview({ nodePrerender: adapterlessStatic })");

    const middleware = get(ASTRO_PREVIEW_NODE_MIDDLEWARE_PATH);
    expect(middleware).toBeTruthy();

    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "morph-node-preview-plan-"));
    try {
      const intFile = path.join(dir, ASTRO_PREVIEW_INTEGRATION_PATH);
      await fs.mkdir(path.dirname(intFile), { recursive: true });
      await fs.writeFile(intFile, get(ASTRO_PREVIEW_INTEGRATION_PATH)!);
      const { morphAstroPreview } = (await import(pathToFileURL(intFile).href)) as {
        morphAstroPreview: (options?: { nodePrerender?: boolean }) => {
          hooks: Record<string, (arg: never) => Promise<void> | void>;
        };
      };

      const orderStatic: string[] = [];
      let pluginsStatic: Array<{ name: string; configEnvironment?: (name: string) => unknown }> = [];
      await morphAstroPreview({ nodePrerender: true }).hooks["astro:config:setup"]!({
        command: "build",
        addMiddleware: (m: { entrypoint: string }) => orderStatic.push(path.basename(m.entrypoint)),
        updateConfig: (cfg: { vite: { plugins: typeof pluginsStatic } }) => {
          pluginsStatic = cfg.vite.plugins;
        },
      } as never);
      expect(orderStatic).toEqual([
        path.basename(ASTRO_PREVIEW_NODE_MIDDLEWARE_PATH),
        path.basename(THEME_MORPH_SDK_ASTRO_MIDDLEWARE),
      ]);
      const i18nStatic = pluginsStatic.find((p) => p.name === "morph:astro-i18n-prebundle")!;
      expect(i18nStatic.configEnvironment!("prerender")).toBeUndefined();
      expect(i18nStatic.configEnvironment!("ssr")).toEqual({
        optimizeDeps: { noDiscovery: true, include: ["astro/virtual-modules/i18n.js"] },
      });
      const probeStatic = pluginsStatic.find((p) => p.name === "morph:astro-preview-node-probe") as unknown as {
        configureServer: (server: { middlewares: { use: (fn: (req: unknown, res: unknown, next: () => void) => void) => void } }) => void;
      };
      let probeMw: ((req: unknown, res: unknown, next: () => void) => void) | null = null;
      probeStatic.configureServer({ middlewares: { use: (fn) => { probeMw = fn; } } });
      let probeStatus = 0;
      let probeHeaders: Record<string, string> = {};
      probeMw!(
        { url: "/_morph/preview-health", method: "GET" },
        { writeHead: (s: number, h: Record<string, string>) => { probeStatus = s; probeHeaders = h; }, end: () => {} },
        () => { throw new Error("should not call next()"); },
      );
      expect(probeStatus).toBe(200);
      expect(probeHeaders["x-morph-preview-id"]).toBe("preview-1");

      const orderDynamic: string[] = [];
      let pluginsDynamic: Array<{ name: string; configEnvironment?: (name: string) => unknown }> = [];
      await morphAstroPreview({ nodePrerender: false }).hooks["astro:config:setup"]!({
        command: "build",
        addMiddleware: (m: { entrypoint: string }) => orderDynamic.push(path.basename(m.entrypoint)),
        updateConfig: (cfg: { vite: { plugins: typeof pluginsDynamic } }) => {
          pluginsDynamic = cfg.vite.plugins;
        },
      } as never);
      expect(orderDynamic).toEqual([path.basename(THEME_MORPH_SDK_ASTRO_MIDDLEWARE)]);
      const i18nDynamic = pluginsDynamic.find((p) => p.name === "morph:astro-i18n-prebundle")!;
      expect(i18nDynamic.configEnvironment!("prerender")).toEqual({
        optimizeDeps: { include: ["astro/virtual-modules/i18n.js"] },
      });
      expect(i18nDynamic.configEnvironment!("ssr")).toEqual({
        optimizeDeps: { include: ["astro/virtual-modules/i18n.js"] },
      });

      await expect(
        morphAstroPreview({ nodePrerender: true }).hooks["astro:routes:resolved"]!({
          routes: [{ pattern: "/dynamic", isPrerendered: false, origin: "project" }],
        } as never),
      ).rejects.toThrow(/ASTRO_ADAPTER_REQUIRED/);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it("keeps explicit-adapter, SSR, hybrid, Server Islands, Actions, redirects, and Pages Functions on workerd preview", () => {
    const cases = [
      ["explicit adapter", astroThemeFiles()],
      ["prerender = false", adapterlessFiles([{ path: "src/pages/live.astro", content: "---\nexport const prerender = false;\n---\n<p>live</p>" }])],
      ["server:defer", adapterlessFiles([{ path: "src/pages/index.astro", content: "<Card server:defer />" }])],
      ["actions", adapterlessFiles([{ path: "src/actions/index.ts", content: "export const server = {};" }])],
      ["redirects", adapterlessFiles().map((f) => f.path === "astro.config.mjs" ? { ...f, content: 'export default { redirects: { "/a": "/b" } };' } : f)],
    ] as const;
    for (const [label, files] of cases) {
      const plan = planAstroPreviewWorkspace(input(files));
      if (!plan.ok) throw new Error(`${label}: ${plan.errorMessage}`);
      const wrapper = (plan.workspaceFiles.find((f) => f.path === `/workspace/${ASTRO_PREVIEW_CONFIG_PATH}`) as { content: string }).content;
      expect(wrapper, label).toContain("const adapterlessStatic =\n  false &&");
    }
  });

  it("pins snapshot, strips forged headers, injects HEAD_SCRIPTS once, preserves Set-Cookie and non-HTML, and avoids double injection", async () => {
    const plan = planAstroPreviewWorkspace(
      input(adapterlessFiles(), { platformPackages: ["@astrojs/cloudflare"] }),
    );
    if (!plan.ok) throw new Error(plan.errorMessage);
    const mwSource = (plan.workspaceFiles.find(
      (f) => f.path === `/workspace/${ASTRO_PREVIEW_NODE_MIDDLEWARE_PATH}`,
    ) as { content: string }).content;
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "morph-node-mw-"));
    const key = Symbol.for("morph.preview.nodeContent");
    const prev = (globalThis as Record<symbol, unknown>)[key];
    try {
      const mwFile = path.join(dir, "mw.mjs");
      await fs.writeFile(mwFile, mwSource);
      const { onRequest } = (await import(pathToFileURL(mwFile).href)) as {
        onRequest: (
          context: { request: Request },
          next: () => Promise<Response>,
        ) => Promise<Response>;
      };
      const released: string[] = [];
      (globalThis as Record<symbol, unknown>)[key] = {
        pins: new Map(),
        pinRequest: () => ({
          origin: "http://127.0.0.1:43210",
          token: "morph-preview-pin.test-token",
          timing: 'morph-content;desc="7.inst12345"',
        }),
        releasePin: (t: string | null) => {
          if (t) released.push(t);
        },
      };

      // 1. HTML request with forged browser headers and multiple Set-Cookie headers.
      const seenHeaders: Record<string, string | null> = {};
      const ctx1 = {
        request: new Request("http://localhost:4321/", {
          headers: {
            "x-morph-content-origin": "https://evil.example",
            "x-morph-render-context": "morph-preview-pin.forged",
          },
        }),
      };
      const res1 = await onRequest(ctx1, async () => {
        seenHeaders.origin = ctx1.request.headers.get("x-morph-content-origin");
        seenHeaders.pin = ctx1.request.headers.get("x-morph-render-context");
        const h = new Headers({
          "content-type": "text/html; charset=utf-8",
          "content-length": "5",
        });
        h.append("set-cookie", "a=1; Path=/");
        h.append("set-cookie", "b=2; Path=/");
        return new Response("<html><head><title>T</title></head><body>Hello</body></html>", {
          status: 200,
          headers: h,
        });
      });
      expect(seenHeaders).toEqual({
        origin: "http://127.0.0.1:43210",
        pin: "morph-preview-pin.test-token",
      });
      expect(res1.status).toBe(200);
      expect(res1.headers.get("content-length")).toBeNull();
      expect(res1.headers.get("server-timing")).toContain('morph-content;desc="7.inst12345"');
      expect(res1.headers.getSetCookie()).toEqual(["a=1; Path=/", "b=2; Path=/"]);
      const html1 = await res1.text();
      expect(html1.match(/__morph_preview_client\.ts/g)).toHaveLength(1);
      expect(released).toContain("morph-preview-pin.test-token");

      // 2. Worker-handled request (origin === morph-preview-content.invalid) is untouched.
      const ctx2 = {
        request: new Request("http://localhost:4321/", {
          headers: { "x-morph-content-origin": "http://morph-preview-content.invalid" },
        }),
      };
      const rawHtml = "<html><head></head><body>Worker</body></html>";
      const res2 = await onRequest(ctx2, async () => new Response(rawHtml, { headers: { "content-type": "text/html" } }));
      expect(await res2.text()).toBe(rawHtml);

      // 3. Already-injected HTML is not double-injected.
      const ctx3 = { request: new Request("http://localhost:4321/") };
      const preHtml = '<html><head><script type="module" src="/__morph_preview_client.ts"></script></head><body></body></html>';
      const res3 = await onRequest(ctx3, async () => new Response(preHtml, { headers: { "content-type": "text/html" } }));
      expect((await res3.text()).match(/__morph_preview_client\.ts/g)).toHaveLength(1);

      // 4. Non-HTML bytes (favicon) and redirect status/location stay intact.
      const bytes = new Uint8Array([0, 0, 1, 0, 2, 0]);
      const res4 = await onRequest(
        { request: new Request("http://localhost:4321/favicon.ico") },
        async () => new Response(bytes, { status: 200, headers: { "content-type": "image/x-icon" } }),
      );
      expect(new Uint8Array(await res4.arrayBuffer())).toEqual(bytes);
      const res5 = await onRequest(
        { request: new Request("http://localhost:4321/old") },
        async () => new Response(null, { status: 302, headers: { location: "/new" } }),
      );
      expect([res5.status, res5.headers.get("location")]).toEqual([302, "/new"]);
    } finally {
      if (prev === undefined) delete (globalThis as Record<symbol, unknown>)[key];
      else (globalThis as Record<symbol, unknown>)[key] = prev;
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});

it("previews an Astro 7.5 site with no adapter beside its wrangler.jsonc, as its own `astro dev` does", () => {
  const { file } = planned([
    { path: "package.json", content: '{ "type": "module", "dependencies": { "astro": "^7.5.4" } }' },
    { path: "astro.config.mjs", content: 'import { defineConfig } from "astro/config";\nexport default defineConfig({});\n' },
    { path: "src/pages/index.astro", content: "<h1>Home</h1>" },
    {
      path: "wrangler.jsonc",
      content: '{ "name": "site", "compatibility_date": "2026-09-01", "assets": { "directory": "./dist" } }',
    },
  ]);
  expect(file(ASTRO_PREVIEW_CONFIG_PATH)).not.toContain("@astrojs/cloudflare");
  expect(file(ASTRO_PREVIEW_INTEGRATION_PATH)).not.toContain("const previewWorkerEntryPlugin");
});
