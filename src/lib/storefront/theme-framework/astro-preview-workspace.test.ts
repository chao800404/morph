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
  expect(config).not.toMatch(/customer-|API_TOKEN/);
  expect(JSON.parse(config)).toMatchObject({
    kv_namespaces: [{ binding: "CACHE" }], d1_databases: [{ binding: "DB" }],
    r2_buckets: [{ binding: "FILES" }],
  });
  expect(file(ASTRO_PREVIEW_INTEGRATION_PATH)).toContain('"binding":"DB","directory":"sql"');
});
