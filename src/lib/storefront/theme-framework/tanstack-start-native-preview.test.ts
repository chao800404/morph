// @vitest-environment node
import { execFile } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";

import { localThemeToolchainModules } from "../compiler/local-theme-toolchain";
import { DEFAULT_APPROVED_DEPENDENCIES } from "../compiler/sandbox-vite-theme-build-runner.types";
import {
  isBinaryWorkspaceFile,
  planThemeSandboxWorkspace,
  unplannedWorkspaceFiles,
  type PlanThemeWorkspaceInput,
} from "../compiler/theme-sandbox-workspace";
import { isThemePreviewRestartPath } from "../compiler/theme-start-toolchain";
import { isPreviewSyncSkippedPath } from "../service/preview-file-sync";
import { STARTER_THEME_FILES } from "../starter-theme-files";
import {
  AUTHOR_BADGE_ALIAS,
  nativeOfficialThemeFiles,
} from "../compat/native-official-theme";
import { THEME_MORPH_SDK_MODULES } from "../compiler/theme-morph-sdk";
import { ROUTE_MANIFEST_HOOKS_PATH } from "./route-manifest-container";
import { tanstackStartFramework } from "./tanstack-start.framework";
import {
  NATIVE_PREVIEW_CONFIG_PATH,
  NATIVE_PREVIEW_HOOKS_PATH,
  NATIVE_PREVIEW_LOADER_PATH,
  NATIVE_PREVIEW_STAGE,
  NATIVE_PREVIEW_WRANGLER_PATH,
  NATIVE_START_PREVIEW_DEV_SERVER,
  planStartThemeWorkspace,
} from "./tanstack-start-native-preview";

/**
 * Live Preview of a Start Theme that carries its own vite.config and
 * wrangler.jsonc (design section 2.5, items a-d).
 */

const cleanup: string[] = [];
afterEach(() => {
  for (const path of cleanup.splice(0)) {
    rmSync(path, { recursive: true, force: true });
  }
});

const OFFICIAL = nativeOfficialThemeFiles();

const input = (
  files: PlanThemeWorkspaceInput["files"],
  overrides: Partial<PlanThemeWorkspaceInput> = {},
): PlanThemeWorkspaceInput => ({
  files,
  entry: "src/routes/index.tsx",
  buildId: "native-preview-test",
  approvedDependencies: new Set(DEFAULT_APPROVED_DEPENDENCIES),
  mode: "preview-server",
  previewRuntime: "start",
  previewContent: { templates: {}, pages: {} } as never,
  ...overrides,
});

const text = (
  plan: ReturnType<typeof planStartThemeWorkspace>,
  path: string,
): string | undefined => {
  if (!plan.ok) return undefined;
  const file = plan.workspaceFiles.find((entry) => entry.path === path);
  return file && !isBinaryWorkspaceFile(file) ? file.content : undefined;
};

describe("an own-config Start Theme while the native build is off (a)", () => {
  it("is refused, naming its files, and nothing is planned", () => {
    const plan = planStartThemeWorkspace(input(OFFICIAL));
    expect(plan.ok).toBe(false);
    if (plan.ok) return;
    expect(plan.stage).toBe(NATIVE_PREVIEW_STAGE);
    expect(plan.errorMessage).toMatch(
      /^NATIVE_START_BUILD_UNAVAILABLE: This Theme carries its own build configuration \(vite\.config\.ts, wrangler\.jsonc\)/,
    );
    expect("workspaceFiles" in plan).toBe(false);
  });

  it("is what the Start adapter plans with", () => {
    expect(tanstackStartFramework.planWorkspace(input(OFFICIAL)).ok).toBe(false);
  });

  it("is refused for one config file alone, too", () => {
    const plan = planStartThemeWorkspace(
      input([
        ...STARTER_THEME_FILES,
        { path: "wrangler.jsonc", content: '{ "name": "x" }' },
      ]),
    );
    expect(plan.ok).toBe(false);
    if (!plan.ok) expect(plan.errorMessage).toContain("(wrangler.jsonc)");
  });
});

describe("an own-config Start Theme while the native build is on (b)", () => {
  const plan = planStartThemeWorkspace(
    input(OFFICIAL, { nativeStartBuild: true }),
  );

  it("is served by vite-dev with Morph's wrapper around the author's config", () => {
    expect(plan.ok, !plan.ok ? plan.errorMessage : "").toBe(true);
    if (!plan.ok) return;
    expect(plan.devServer).toEqual(NATIVE_START_PREVIEW_DEV_SERVER);
    expect(plan.devServer?.kind).toBe("vite-dev");
    // The author's files, byte for byte.
    for (const path of ["vite.config.ts", "wrangler.jsonc", "package.json"]) {
      expect(text(plan, `/workspace/${path}`), path).toBe(
        OFFICIAL.find((file) => file.path === path)!.content,
      );
    }
    // No managed configuration beside them.
    expect(text(plan, "/workspace/wrangler.json")).toBeUndefined();
    const wrapper = text(plan, `/workspace/${NATIVE_PREVIEW_CONFIG_PATH}`)!;
    expect(wrapper).toContain('import themeConfig from "../vite.config.ts";');
    expect(wrapper).not.toMatch(/tanstackStart\(|cloudflare\(\{/);
    for (const path of [
      NATIVE_PREVIEW_WRANGLER_PATH,
      NATIVE_PREVIEW_HOOKS_PATH,
      NATIVE_PREVIEW_LOADER_PATH,
      ROUTE_MANIFEST_HOOKS_PATH,
    ]) {
      expect(text(plan, `/workspace/${path}`), path).toBeDefined();
    }
    // The editor's part of the preview is there: the bridge and the content.
    expect(plan.previewBridge).not.toBeNull();
    expect(plan.routeRegistry?.routes.map((route) => route.fullPath)).toContain(
      "/",
    );
  });

  it("gives the preview Worker the author's main and vars under the preview's name", () => {
    const wrangler = JSON.parse(
      text(plan, `/workspace/${NATIVE_PREVIEW_WRANGLER_PATH}`)!,
    ) as Record<string, unknown>;
    expect(wrangler.name).toBe("morph-preview-native-preview-test");
    expect(wrangler.main).toBe("../__morph_preview_worker.ts");
    expect(wrangler.vars).toEqual({ MY_VAR: "Hello from Cloudflare" });
    expect(text(plan, "/workspace/__morph_preview_worker.ts")).toContain(
      'import startEntry from "@tanstack/react-start/server-entry";',
    );
  });

  it("keeps a PostCSS config the managed pipeline would refuse, as written", () => {
    const withPostcss = planStartThemeWorkspace(
      input(
        [
          ...OFFICIAL,
          { path: "postcss.config.mjs", content: "export default { plugins: {} };\n" },
        ],
        { nativeStartBuild: true },
      ),
    );
    expect(withPostcss.ok, !withPostcss.ok ? withPostcss.errorMessage : "").toBe(
      true,
    );
    expect(text(withPostcss, "/workspace/postcss.config.mjs")).toBe(
      "export default { plugins: {} };\n",
    );
  });

  it("changes its workspace when the config changes, so a save replaces the dev server", () => {
    const changed = planStartThemeWorkspace(
      input(
        OFFICIAL.map((file) =>
          file.path === "vite.config.ts"
            ? { ...file, content: `${file.content}// edited\n` }
            : file,
        ),
        { nativeStartBuild: true },
      ),
    );
    expect(plan.ok && changed.ok).toBe(true);
    if (plan.ok && changed.ok) {
      expect(changed.workspaceFingerprint).not.toBe(plan.workspaceFingerprint);
    }
  });

  it("merges without overriding the author: SDK aliases first, then the author's; define, tsconfigPaths and proxy kept; the dev server's host settings Morph's", async () => {
    const own = planStartThemeWorkspace(
      input(
        nativeOfficialThemeFiles({
          viteConfig: `export default {
  resolve: { tsconfigPaths: true, alias: { "${AUTHOR_BADGE_ALIAS}": "/author/badge.tsx" } },
  define: { __AUTHOR_BUILD_TAG__: JSON.stringify("author-config:ok") },
  server: { port: 3000, host: "0.0.0.0", proxy: { "/api": "http://127.0.0.1:9" }, fs: { allow: ["/"] }, hmr: { clientPort: 1 } },
};
`,
        }),
        { nativeStartBuild: true },
      ),
    );
    expect(own.ok, !own.ok ? own.errorMessage : "").toBe(true);
    if (!own.ok) return;
    const root = mkdtempSync(join(tmpdir(), "native-preview-merge-"));
    cleanup.push(root);
    for (const file of own.workspaceFiles) {
      if (isBinaryWorkspaceFile(file)) continue;
      const full = join(root, file.path.slice("/workspace/".length));
      mkdirSync(dirname(full), { recursive: true });
      writeFileSync(full, file.content);
    }
    symlinkSync(
      localThemeToolchainModules("tanstack-start"),
      join(root, "node_modules"),
    );
    // The toolchain's own Vite loads the wrapper as a dev server would.
    writeFileSync(
      join(root, "load-config.mjs"),
      `import { loadConfigFromFile } from "vite";
const loaded = await loadConfigFromFile({ command: "serve", mode: "development" }, ${JSON.stringify(NATIVE_PREVIEW_CONFIG_PATH)}, process.cwd());
const config = loaded.config;
console.log(JSON.stringify({
  root: config.root,
  base: config.base,
  cacheDir: config.cacheDir,
  aliases: config.resolve.alias.map((entry) => String(entry.find)),
  tsconfigPaths: config.resolve.tsconfigPaths,
  define: config.define,
  server: config.server,
  firstPlugin: config.plugins[0].name,
}));
`,
    );
    const { stdout } = await promisify(execFile)(
      process.execPath,
      [join(root, "load-config.mjs")],
      { cwd: root, env: { PATH: process.env.PATH ?? "" }, timeout: 60_000 },
    );
    const loaded = JSON.parse(stdout.trim().split("\n").at(-1)!) as {
      root: string;
      base: string;
      cacheDir: string;
      aliases: string[];
      tsconfigPaths: boolean;
      define: Record<string, string>;
      server: Record<string, unknown>;
      firstPlugin: string;
    };
    const sdkNames = Object.keys(THEME_MORPH_SDK_MODULES);
    expect(loaded.aliases.slice(0, sdkNames.length).sort()).toEqual(
      sdkNames.map((name) => `/^${name.replace(/\//g, "\\/")}$/`).sort(),
    );
    expect(loaded.aliases.slice(sdkNames.length)).toEqual([AUTHOR_BADGE_ALIAS]);
    expect(loaded.tsconfigPaths).toBe(true);
    expect(loaded.define).toEqual({
      __AUTHOR_BUILD_TAG__: '"author-config:ok"',
      __MORPH_START_LIVE_PREVIEW__: "true",
    });
    expect(loaded.server.proxy).toEqual({ "/api": "http://127.0.0.1:9" });
    expect(loaded.server.port).toBeUndefined();
    expect(loaded.server.host).toBeUndefined();
    expect(loaded.server.strictPort).toBe(true);
    expect(loaded.server.fs).toEqual({
      strict: true,
      allow: expect.not.arrayContaining(["/"]),
    });
    expect(loaded.server.hmr).toEqual({ path: "hmr" });
    expect(loaded.base).toBe("/");
    expect(loaded.firstPlugin).toBe("morph:native-preview-import-guard");
    expect(loaded.cacheDir).toContain("/.morph/vite-cache/node_modules/.vite");
    expect(loaded.root).toBe(realpathSync(root));
  }, 90_000);
});

describe("refusals the native build makes, made by the preview too (c)", () => {
  it.each([
    [
      // routes are ignored with a notice since the theme-owned bindings
      // plan (2026-12-17); a cron trigger is still refused.
      "a triggers key",
      '{ "name": "x", "compatibility_date": "2025-09-02", "triggers": { "crons": ["0 * * * *"] } }',
      /^NATIVE_WRANGLER_SETTING_UNSUPPORTED: /,
    ],
    [
      "wrangler.toml beside wrangler.jsonc",
      null,
      /^NATIVE_/,
    ],
  ])("refuses %s with the build's message", (_name, wrangler, message) => {
    const files = OFFICIAL.map((file) =>
      file.path === "wrangler.jsonc" && wrangler !== null
        ? { ...file, content: wrangler }
        : file,
    );
    const plan = planStartThemeWorkspace(
      input(
        wrangler === null
          ? [...files, { path: "wrangler.toml", content: 'name = "x"\n' }]
          : files,
        { nativeStartBuild: true },
      ),
    );
    expect(plan.ok).toBe(false);
    if (plan.ok) return;
    expect(plan.stage).toBe(NATIVE_PREVIEW_STAGE);
    expect(plan.errorMessage).toMatch(message);
  });

  const PLUGIN_FILES = {
    "package.json": JSON.stringify({
      name: "@cloudflare/vite-plugin",
      type: "module",
      exports: { ".": { import: "./dist/index.mjs" } },
    }),
    "dist/index.mjs": `export function cloudflare(options) { return { options: options ?? null }; }\n`,
  };
  const callWith = (options: string) => `import { cloudflare } from "@cloudflare/vite-plugin";
let result;
try {
  result = { options: cloudflare(${options}).options };
} catch (error) {
  result = { refused: error.message };
}
console.log(JSON.stringify(result));
`;

  it.each([
    ["configPath", '{ configPath: "./other.jsonc" }', /^NATIVE_ADAPTER_OPTION: vite\.config\.ts passes configPath to cloudflare\(\)/],
    ["remote bindings", "{ remoteBindings: true }", /^NATIVE_REMOTE_BINDING: vite\.config\.ts passes remoteBindings to cloudflare\(\)/],
  ])(
    "refuses %s where the author's config calls the plugin",
    async (_name, options, message) => {
      const plan = planStartThemeWorkspace(
        input(OFFICIAL, { nativeStartBuild: true }),
      );
      if (!plan.ok) throw new Error(plan.errorMessage);
      const root = mkdtempSync(join(tmpdir(), "native-preview-hooks-"));
      cleanup.push(root);
      for (const file of plan.workspaceFiles) {
        if (isBinaryWorkspaceFile(file) || !file.path.includes("/.morph/")) continue;
        const full = join(root, file.path.slice("/workspace/".length));
        mkdirSync(dirname(full), { recursive: true });
        writeFileSync(full, file.content);
      }
      for (const [path, content] of Object.entries(PLUGIN_FILES)) {
        const full = join(root, "node_modules/@cloudflare/vite-plugin", path);
        mkdirSync(dirname(full), { recursive: true });
        writeFileSync(full, content);
      }
      const run = async (script: string) =>
        JSON.parse(
          (
            await promisify(execFile)(process.execPath, [script], {
              cwd: root,
              env: {
                PATH: process.env.PATH ?? "",
                ...NATIVE_START_PREVIEW_DEV_SERVER.env,
              },
              timeout: 30_000,
            })
          ).stdout,
        );
      writeFileSync(join(root, "refused.mjs"), callWith(options));
      expect((await run("refused.mjs")).refused).toMatch(message);
      // The options it accepts reach the plugin with the preview's own.
      writeFileSync(
        join(root, "accepted.mjs"),
        callWith('{ viteEnvironment: { name: "ssr" }, persistState: true }'),
      );
      expect(await run("accepted.mjs")).toEqual({
        options: {
          viteEnvironment: { name: "ssr" },
          persistState: false,
          inspectorPort: false,
          remoteBindings: false,
        },
      });
    },
    30_000,
  );
});

describe("a Theme without its own configuration (d)", () => {
  const STARTER = STARTER_THEME_FILES;
  it.each([
    ["the full Start preview", { previewRuntime: "start" as const }],
    ["the client-only preview", { previewRuntime: "client" as const }],
    ["a build", { mode: "build" as const }],
    [
      "the full Start preview, native build on",
      { previewRuntime: "start" as const, nativeStartBuild: true },
    ],
  ])("is planned exactly as before in %s", (_name, overrides) => {
    const given = input(STARTER, overrides);
    expect(planStartThemeWorkspace(given)).toEqual(
      planThemeSandboxWorkspace(given),
    );
    const plan = planStartThemeWorkspace(given);
    if (plan.ok) expect(plan.devServer).toBeUndefined();
  });

  it("an own-config build is the native build's to plan, not the preview's", () => {
    const given = input(OFFICIAL, { mode: "build" });
    expect(planStartThemeWorkspace(given)).toEqual(
      planThemeSandboxWorkspace(given),
    );
  });
});

describe("leaving the own-config path", () => {
  it("removes the Theme-only config names an earlier own-config preview left behind", () => {
    const starter = planThemeSandboxWorkspace(input(STARTER_THEME_FILES));
    if (!starter.ok) throw new Error(starter.errorMessage);
    const listed = [
      "/workspace/wrangler.jsonc",
      "/workspace/vite.config.mjs",
      "/workspace/vite.config.js",
      // The platform's own names stay the platform's to write.
      "/workspace/vite.config.ts",
      "/workspace/wrangler.json",
    ].map((absolutePath) => ({ absolutePath, type: "file" }));
    expect(unplannedWorkspaceFiles(listed, starter.workspaceFiles).sort()).toEqual(
      [
        "/workspace/vite.config.js",
        "/workspace/vite.config.mjs",
        "/workspace/wrangler.jsonc",
      ],
    );
  });

  it("keeps them while an own-config plan holds them", () => {
    const own = planStartThemeWorkspace(
      input(OFFICIAL, { nativeStartBuild: true }),
    );
    if (!own.ok) throw new Error(own.errorMessage);
    expect(
      unplannedWorkspaceFiles(
        [{ absolutePath: "/workspace/wrangler.jsonc", type: "file" }],
        own.workspaceFiles,
      ),
    ).toEqual([]);
  });
});

describe("saving a config file (g)", () => {
  it.each([
    "vite.config.ts",
    "vite.config.js",
    "vite.config.mjs",
    "wrangler.json",
    "wrangler.jsonc",
    "wrangler.toml",
  ])("%s restarts the preview, and a sync never writes it", (path) => {
    expect(isThemePreviewRestartPath(path)).toBe(true);
    if (path !== "wrangler.toml") expect(isPreviewSyncSkippedPath(path)).toBe(true);
  });

  it.each(["src/vite.config.ts", "src/routes/index.tsx", "package.json"])(
    "%s does not",
    (path) => {
      expect(isThemePreviewRestartPath(path)).toBe(false);
    },
  );
});

describe("an own-config Start Theme that declares the site's own resources", () => {
  const official = OFFICIAL.find((file) => file.path === "wrangler.jsonc")!;
  const authored = JSON.parse(
    official.content.replace(/^\s*\/\/.*$/gm, "").replace(/,(\s*[}\]])/g, "$1"),
  ) as Record<string, unknown>;
  const withSite = (extra: Record<string, unknown>, files: PlanThemeWorkspaceInput["files"] = []) =>
    planStartThemeWorkspace(
      input(
        [
          ...OFFICIAL.filter((file) => file.path !== "wrangler.jsonc"),
          { path: "wrangler.jsonc", content: JSON.stringify({ ...authored, ...extra }, null, 2) },
          ...files,
        ],
        { nativeStartBuild: true },
      ),
    );
  const SITE = {
    d1_databases: [
      {
        binding: "AUTH_DB",
        database_name: "owner-db",
        database_id: "770e9aea-5b9d-4bc0-9641-5273cfe04ab8",
        migrations_dir: "db/migrations",
      },
    ],
    kv_namespaces: [{ binding: "USAGE", id: "f27b3d13da664bde96e2a9b15e2dd0c5" }],
    r2_buckets: [{ binding: "UPLOADS", bucket_name: "owner-bucket" }],
    send_email: [{ name: "EMAIL", allowed_sender_addresses: ["noreply@mail.example.com"] }],
    ratelimits: [{ name: "AI_RATE_LIMIT", namespace_id: "1001", simple: { limit: 30, period: 60 } }],
    secrets: { required: ["ANTHROPIC_API_KEY"] },
  };

  it("gives the preview Worker a local stand-in for each, never the author's ids or a secret", () => {
    const plan = withSite(SITE, [
      { path: "db/migrations/0001_auth.sql", content: "CREATE TABLE users (id TEXT);\n" },
    ]);
    expect(plan.ok, !plan.ok ? plan.errorMessage : "").toBe(true);
    const source = text(plan, `/workspace/${NATIVE_PREVIEW_WRANGLER_PATH}`)!;
    const wrangler = JSON.parse(source) as Record<string, unknown>;
    expect(wrangler.d1_databases).toEqual([
      expect.objectContaining({ binding: "AUTH_DB", database_id: "morph-preview-local-auth-db" }),
    ]);
    expect(wrangler.kv_namespaces).toEqual([{ binding: "USAGE", id: "morph-preview-local-usage" }]);
    expect(wrangler.r2_buckets).toEqual([{ binding: "UPLOADS", bucket_name: "morph-preview-local-uploads" }]);
    expect(wrangler.send_email).toEqual([
      { name: "EMAIL", allowed_sender_addresses: ["noreply@mail.example.com"] },
    ]);
    expect(wrangler.ratelimits).toEqual([
      expect.objectContaining({ name: "AI_RATE_LIMIT", simple: { limit: 30, period: 60 } }),
    ]);
    for (const authorValue of ["770e9aea", "owner-db", "f27b3d13", "owner-bucket", '"1001"']) {
      expect(source).not.toContain(authorValue);
    }
    expect(wrangler).not.toHaveProperty("secrets");
    expect(wrangler).not.toHaveProperty("account_id");
    // The D1 target's migrations are applied at the first request from the
    // directory the author's file names.
    const config = text(plan, `/workspace/${NATIVE_PREVIEW_CONFIG_PATH}`)!;
    expect(config).toContain("siteD1MigrationsPlugin");
    expect(config).toContain('"directory":"db/migrations"');
    expect(text(plan, "/workspace/__morph_preview_worker.ts")).toContain(
      "await ensureSiteD1Migrations(env);",
    );
  });

  it("adds nothing for a Theme that declares none", () => {
    const plan = planStartThemeWorkspace(input(OFFICIAL, { nativeStartBuild: true }));
    expect(text(plan, `/workspace/${NATIVE_PREVIEW_CONFIG_PATH}`)).not.toContain(
      "siteD1MigrationsPlugin",
    );
    expect(text(plan, "/workspace/__morph_preview_worker.ts")).not.toContain(
      "ensureSiteD1Migrations",
    );
    const wrangler = JSON.parse(text(plan, `/workspace/${NATIVE_PREVIEW_WRANGLER_PATH}`)!);
    expect(wrangler).not.toHaveProperty("d1_databases");
  });
});

describe("Start client optimizeDeps in the native preview wrapper", () => {
  it("keeps importGuard first, places morph-preview-start-optimize-deps after user plugins, and respects author exclude/noDiscovery", async () => {
    const loadWith = async (viteConfig: string) => {
      const own = planStartThemeWorkspace(
        input(nativeOfficialThemeFiles({ viteConfig }), {
          nativeStartBuild: true,
        }),
      );
      if (!own.ok) throw new Error(own.errorMessage);
      const root = mkdtempSync(join(tmpdir(), "native-preview-optdeps-"));
      cleanup.push(root);
      for (const file of own.workspaceFiles) {
        if (isBinaryWorkspaceFile(file)) continue;
        const full = join(root, file.path.slice("/workspace/".length));
        mkdirSync(dirname(full), { recursive: true });
        writeFileSync(full, file.content);
      }
      const toolchainModules = localThemeToolchainModules("tanstack-start");
      symlinkSync(toolchainModules, join(root, "node_modules"));
      writeFileSync(
        join(root, "load-config.mjs"),
        `import { loadConfigFromFile, resolveConfig } from "vite";
const loaded = await loadConfigFromFile({ command: "serve", mode: "development" }, ${JSON.stringify(NATIVE_PREVIEW_CONFIG_PATH)}, process.cwd());
const resolved = await resolveConfig(
  { configFile: ${JSON.stringify(NATIVE_PREVIEW_CONFIG_PATH)}, mode: "development" },
  "serve",
);
const opt = resolved.environments?.client?.optimizeDeps ?? resolved.optimizeDeps ?? {};
console.log(JSON.stringify({
  rawPlugins: loaded.config.plugins.map((p) => p?.name).filter(Boolean),
  plugins: resolved.plugins.map((p) => p.name),
  include: opt.include ?? [],
  exclude: opt.exclude ?? [],
  entries: opt.entries ?? [],
  noDiscovery: opt.noDiscovery ?? false,
}));
`,
      );
      const { stdout } = await promisify(execFile)(
        process.execPath,
        [join(root, "load-config.mjs")],
        { cwd: root, env: { PATH: process.env.PATH ?? "" }, timeout: 60_000 },
      );
      return JSON.parse(stdout.trim().split("\n").at(-1)!) as {
        rawPlugins: string[];
        plugins: string[];
        include: string[];
        exclude: string[];
        entries: string[] | string;
        noDiscovery: boolean;
      };
    };

    const defaultLoaded = await loadWith(
      `import { tanstackStart } from "@tanstack/react-start/plugin/vite";
export default { plugins: [tanstackStart()] };
`,
    );
    expect(defaultLoaded.rawPlugins[0]).toBe("morph:native-preview-import-guard");
    expect(defaultLoaded.rawPlugins.at(-1)).toBe("morph-preview-start-optimize-deps");
    expect(defaultLoaded.plugins).toContain("morph-preview-start-optimize-deps");
    expect(defaultLoaded.include).toContain("@tanstack/router-core");
    expect(defaultLoaded.include).toContain("@tanstack/react-router");
    expect(defaultLoaded.exclude).not.toContain("@tanstack/react-router");
    expect(defaultLoaded.exclude).toContain("@tanstack/react-start");
    expect(defaultLoaded.entries).toContain("src/routes/**/*.{ts,tsx}");

    const excludedLoaded = await loadWith(
      `import { tanstackStart } from "@tanstack/react-start/plugin/vite";
export default {
  plugins: [tanstackStart()],
  optimizeDeps: { exclude: ["@tanstack/react-router"] },
};
`,
    );
    expect(excludedLoaded.exclude).toContain("@tanstack/react-router");
    expect(excludedLoaded.include).not.toContain("@tanstack/react-router");
    expect(excludedLoaded.include).not.toContain(
      "@tanstack/react-router/ssr/client",
    );
    expect(excludedLoaded.include).toContain("@tanstack/router-core");

    const noDiscoveryLoaded = await loadWith(
      `import { tanstackStart } from "@tanstack/react-start/plugin/vite";
export default {
  plugins: [tanstackStart()],
  optimizeDeps: { noDiscovery: true },
};
`,
    );
    expect(noDiscoveryLoaded.noDiscovery).toBe(true);
    expect(noDiscoveryLoaded.include).not.toContain("@tanstack/router-core");
  }, 120_000);
});
