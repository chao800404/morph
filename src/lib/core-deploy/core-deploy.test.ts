// @vitest-environment node
import { createHash } from "node:crypto";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
// The repo's own JSONC reader for wrangler.jsonc; a plain .mjs with no types.
// @ts-expect-error TS7016
import { parseJsonc } from "../../../scripts/theme-runtime-wiring-scan.mjs";
import { createBootstrapApi, createInventoryApi } from "./cloudflare-api";
import { EXIT, runCoreDeploy, type CoreDeployDeps } from "./core-deploy";
import { PINNED_VITE_PLUGIN_VERSION, PINNED_WRANGLER_VERSION } from "./deploy-invocation";
import { themeWorkerServiceVars } from "../storefront/service/theme-worker-services";
import {
  deriveMorphSelfResources,
  MORPH_SELF_RESOURCES_VAR,
  serializeMorphSelfResources,
} from "../storefront/site-bindings/morph-self-resources";
import {
  ACCOUNT,
  D1_ID,
  WORKER,
  ZONE,
  baseState,
  domain,
  row,
  startMockCloudflareApi,
  type MockApi,
} from "./test-support/mock-cloudflare-api";

const ROOT = "/repo";
const at = (file: string) => path.join(ROOT, file);

const SOURCE = {
  name: WORKER,
  main: "src/server.ts",
  workers_dev: false,
  preview_urls: false,
  d1_databases: [{ binding: "DATABASE", database_name: "db", database_id: D1_ID, migrations_dir: "drizzle" }],
  kv_namespaces: [{ binding: "KV", id: "kv-id" }],
  r2_buckets: [{ binding: "R2_BUCKET", bucket_name: "bucket" }],
  vars: {
    PUBLIC_URL: "https://admin.example.com",
    MORPH_CMS_HOSTNAME: "admin.example.com",
    CLOUDFLARE_ZONE_ID: ZONE,
    CLOUDFLARE_WORKER_SERVICE: WORKER,
    THEME_PREVIEW_HOSTNAME: "preview.localhost",
  },
};

const TARGET = {
  accountId: ACCOUNT,
  workerName: WORKER,
  d1Databases: { DATABASE: D1_ID },
  kvNamespaces: { KV: "kv-id" },
  r2Buckets: { R2_BUCKET: "bucket" },
};

const ENV = {
  CLOUDFLARE_API_TOKEN: "deploy-token",
  CLOUDFLARE_ACCOUNT_ID: ACCOUNT,
  MORPH_INVENTORY_API_TOKEN: "inventory-token",
  MORPH_BOOTSTRAP_API_TOKEN: "bootstrap-token",
  MORPH_DEPLOY_TARGET: "target.json",
};

const apis: MockApi[] = [];
afterEach(async () => {
  for (const api of apis.splice(0)) await api.close();
});

type Harness = {
  deps: CoreDeployDeps;
  steps: string[];
  logs: string[];
  reports: Record<string, unknown>;
  files: Map<string, string>;
  api: MockApi;
  childEnvs: Record<string, Record<string, string>>;
  cwds: Record<string, string | undefined>;
  snapshots: string[];
};

async function harness(
  options: {
    source?: unknown;
    sourceText?: string;
    env?: Record<string, string | undefined>;
    onWrangler?: (api: MockApi) => number;
    artifact?: (source: Record<string, unknown>) => Record<string, unknown>;
    /** The migrations directory's entries; the mock D1 has applied 0001_init.sql. */
    migrationFiles?: string[];
    /** What Wrangler's own config reader returns for the snapshot's config (default: JSON.parse). */
    normalize?: (parsed: Record<string, unknown>) => Record<string, unknown>;
    /** Runs just before the snapshot is copied (a concurrent build). */
    beforeSnapshot?: (files: Map<string, string>) => void;
  } = {},
): Promise<Harness> {
  const admin = domain("admin.example.com");
  const shop = domain("shop.example.com");
  const api = await startMockCloudflareApi(
    baseState({ domains: [admin, shop], d1: { [D1_ID]: [row("shop.example.com", shop.id)] } }),
    {
      handlers: [
        (request) =>
          request.path.endsWith(`/d1/database/${D1_ID}/query`) && JSON.parse(request.body).sql.includes("d1_migrations")
            ? {
                status: 200,
                body: { success: true, errors: [], result: [{ success: true, results: [{ name: "0001_init.sql" }], meta: {} }] },
              }
            : undefined,
      ],
    },
  );
  apis.push(api);
  const files = new Map<string, string>([
    [at("package.json"), JSON.stringify({ dependencies: { "@cloudflare/vite-plugin": PINNED_VITE_PLUGIN_VERSION }, devDependencies: { wrangler: PINNED_WRANGLER_VERSION } })],
    [at("node_modules/wrangler/package.json"), JSON.stringify({ version: PINNED_WRANGLER_VERSION })],
    [at("node_modules/@cloudflare/vite-plugin/package.json"), JSON.stringify({ version: PINNED_VITE_PLUGIN_VERSION })],
    [at("target.json"), JSON.stringify(TARGET)],
    [at("wrangler.jsonc"), options.sourceText ?? `// Core\n${JSON.stringify(options.source ?? SOURCE, null, 2)}\n`],
    // Left by an earlier build: must be removed before anything reads it.
    [at(".wrangler/deploy/config.json"), JSON.stringify({ configPath: "../../stale/wrangler.json" })],
    [at("dist/server/wrangler.json"), JSON.stringify({ name: "stale" })],
  ]);
  const mtimes = new Map<string, number>();
  let clock = 1_000_000;
  const steps: string[] = [];
  const logs: string[] = [];
  const reports: Record<string, unknown> = {};
  const childEnvs: Record<string, Record<string, string>> = {};
  const cwds: Record<string, string | undefined> = {};
  const snapshots: string[] = [];
  const deps: CoreDeployDeps = {
    rootDir: ROOT,
    env: { ...ENV, ...options.env },
    readText: (file) => {
      const text = files.get(file);
      if (text === undefined) throw new Error(`ENOENT ${file}`);
      return text;
    },
    exists: (file) => files.has(file),
    mtimeMs: (file) => mtimes.get(file) ?? 0,
    listDir: (dir) => {
      steps.push(`ls ${path.relative(ROOT, dir)}`);
      return options.migrationFiles ?? ["0001_init.sql"];
    },
    lock: (dir) => {
      if (files.has(`${dir}/pid`)) return false;
      files.set(`${dir}/pid`, "1");
      steps.push("lock");
      return true;
    },
    unlock: (dir) => {
      files.delete(`${dir}/pid`);
      steps.push("unlock");
    },
    removeDir: (dir) => {
      steps.push(`rm ${path.relative(ROOT, dir)}`);
      for (const key of [...files.keys()]) if (key.startsWith(`${dir}/`)) files.delete(key);
    },
    parseJsonc: (text) => parseJsonc(text),
    snapshot: ({ root, artifactPath }) => {
      options.beforeSnapshot?.(files);
      const dir = `/snap-${snapshots.length + 1}`;
      snapshots.push(dir);
      const dirs = ["dist", "drizzle"];
      steps.push(`snapshot ${dirs.join(",")}`);
      for (const rel of dirs) {
        for (const [key, value] of [...files]) {
          if (key.startsWith(`${path.join(root, rel)}/`)) files.set(`${dir}/${path.relative(root, key)}`, value);
        }
      }
      const configPath = `${dir}/${path.relative(root, artifactPath)}`;
      return { dir, configPath, configText: files.get(configPath)!, copied: dirs };
    },
    hashTree: (dir) => {
      const hash = createHash("sha256");
      for (const key of [...files.keys()].filter((k) => k.startsWith(`${dir}/`)).sort()) {
        hash.update(key).update(deps.readText(key));
      }
      return hash.digest("hex");
    },
    readWranglerConfig: (configPath) => {
      const parsed = JSON.parse(deps.readText(configPath));
      return options.normalize ? options.normalize(parsed) : parsed;
    },
    run: async (step, argv, env, cwd) => {
      steps.push(`${step}: ${argv.slice(1).map((a) => (a.startsWith(ROOT) ? path.relative(ROOT, a) : a)).join(" ")}`);
      childEnvs[step] = env;
      cwds[step] = cwd;
      if (step === "build") {
        clock += 10_000;
        const source = JSON.parse(files.get(at("wrangler.jsonc"))!.replace(/^\/\/.*\n/, ""));
        const artifact = options.artifact?.(source) ?? {
          ...source,
          // As vite.config.ts adds it: Morph's own resources, from this config.
          vars: {
            ...source.vars,
            [MORPH_SELF_RESOURCES_VAR]: serializeMorphSelfResources(deriveMorphSelfResources(source)),
            ...themeWorkerServiceVars(source),
          },
          main: "index.js",
          // As the Vite plugin writes it: relative to dist/server.
          d1_databases: source.d1_databases.map((entry: Record<string, unknown>) => ({ ...entry, migrations_dir: "../../drizzle" })),
          configPath: at("wrangler.jsonc"),
          userConfigPath: at("wrangler.jsonc"),
          topLevelName: source.name,
        };
        files.set(at(".wrangler/deploy/config.json"), JSON.stringify({ configPath: "../../dist/server/wrangler.json", auxiliaryWorkers: [] }));
        files.set(at("dist/server/wrangler.json"), JSON.stringify(artifact));
        mtimes.set(at(".wrangler/deploy/config.json"), clock);
        mtimes.set(at("dist/server/wrangler.json"), clock);
        return 0;
      }
      return options.onWrangler?.(api) ?? 0;
    },
    inventoryApi: (accountId) => createInventoryApi({ baseUrl: api.baseUrl, token: ENV.MORPH_INVENTORY_API_TOKEN, accountId }),
    bootstrapApi: (accountId) => createBootstrapApi({ baseUrl: api.baseUrl, token: ENV.MORPH_BOOTSTRAP_API_TOKEN, accountId }),
    writeReport: (name, data) => {
      reports[name] = data;
    },
    log: (line) => logs.push(line),
    now: () => new Date(clock),
    sleep: async () => {},
    reconcileDelayMs: 0,
  };
  return { deps, steps, logs, reports, files, api, childEnvs, cwds, snapshots };
}

const deploy = (h: Harness, args: { bootstrap?: boolean } = {}) =>
  runCoreDeploy("deploy", { targetPath: null, bootstrap: args.bootstrap ?? false }, h.deps);

describe("pnpm run deploy", () => {
  it("runs guard, clean, migration check, pre-check, build, artifact guard, Wrangler and post-check in that order", async () => {
    const h = await harness();
    const result = await deploy(h);
    expect(result).toEqual({ exitCode: EXIT.ok, problems: [] });
    expect(h.steps).toEqual([
      "lock",
      "rm dist",
      "rm .wrangler/deploy",
      "ls drizzle",
      "build: run build",
      "snapshot dist,drizzle",
      "wrangler: node_modules/wrangler/bin/wrangler.js deploy --config /snap-1/dist/server/wrangler.json --no-autoconfig --env-file /dev/null",
      "rm ../snap-1",
      "unlock",
    ]);
    // Wrangler runs inside the private snapshot, never from the checkout.
    expect(h.cwds.wrangler).toBe("/snap-1");
    // The migration check read the target's database by id, before the build.
    const queries = h.api.requests.filter((r) => r.path.endsWith(`/d1/database/${D1_ID}/query`)).map((r) => JSON.parse(r.body).sql);
    expect(queries[0]).toBe("SELECT name FROM d1_migrations ORDER BY id");
    expect(Object.keys(h.reports)).toEqual(["pre", "post"]);
    // Wrangler never sees the inventory or bootstrap credentials.
    expect(h.childEnvs.wrangler!.MORPH_INVENTORY_API_TOKEN).toBeUndefined();
    expect(h.childEnvs.wrangler!.MORPH_BOOTSTRAP_API_TOKEN).toBeUndefined();
    expect(h.api.writes()).toEqual([]);
  });

  it.each([
    ["routes: []", { ...SOURCE, routes: [] }],
    ["a custom_domain list", { ...SOURCE, routes: [{ pattern: "admin.example.com", custom_domain: true }] }],
    ["an inherited env route", { ...SOURCE, route: "admin.example.com/*", env: { staging: {} } }],
  ])("refuses %s before any remote read, build or deploy", async (_label, source) => {
    const h = await harness({ source });
    const result = await deploy(h);
    expect(result.exitCode).toBe(EXIT.refused);
    expect(h.steps).toEqual([]);
    expect(h.api.requests).toEqual([]);
  });

  it("refuses a JSONC source with routes hidden after a comment", async () => {
    const h = await harness({
      sourceText: `{\n  // binds the CMS\n  "routes": [],\n${JSON.stringify(SOURCE).slice(1)}\n`,
    });
    expect((await deploy(h)).exitCode).toBe(EXIT.refused);
    expect(h.steps).toEqual([]);
  });

  it.each([
    ["WRANGLER_CI_OVERRIDE_NAME", { WRANGLER_CI_OVERRIDE_NAME: "morph" }],
    ["CLOUDFLARE_ENV", { CLOUDFLARE_ENV: "local_preview_e2e" }],
    ["a missing inventory credential", { MORPH_INVENTORY_API_TOKEN: undefined }],
  ])("refuses %s before anything runs", async (_label, env) => {
    const h = await harness({ env });
    expect((await deploy(h)).exitCode).toBe(EXIT.refused);
    expect(h.steps).toEqual([]);
  });

  it("refuses the deploy when the inventory cannot be read, and never runs Wrangler", async () => {
    const h = await harness();
    h.api.faults.push({ method: "GET", path: `/accounts/${ACCOUNT}/workers/domains`, times: 99, status: 500 });
    const result = await deploy(h);
    expect(result.exitCode).toBe(EXIT.refused);
    expect(h.steps.some((s) => s.startsWith("build") || s.startsWith("wrangler"))).toBe(false);
    expect(h.reports.pre).toMatchObject({ status: "unavailable" });
  });

  it("refuses the deploy when the inventory has drift before it starts", async () => {
    const h = await harness();
    h.api.state.domains = h.api.state.domains.filter((d) => d.hostname !== "shop.example.com");
    expect((await deploy(h)).exitCode).toBe(EXIT.refused);
    expect(h.steps.some((s) => s.startsWith("wrangler"))).toBe(false);
  });

  it.each([
    ["a migration file the database has not applied", ["0001_init.sql", "0002_next.sql"]],
    ["a database migration this checkout lacks", []],
  ])("refuses %s, before building", async (_label, migrationFiles) => {
    const h = await harness({ migrationFiles });
    expect((await deploy(h)).exitCode).toBe(EXIT.refused);
    expect(h.steps.some((s) => s.startsWith("build"))).toBe(false);
    expect(h.logs.some((l) => l.includes("migrations:"))).toBe(true);
  });

  it("refuses when the migration list cannot be read", async () => {
    const h = await harness();
    h.api.faults.push({ method: "POST", path: `/accounts/${ACCOUNT}/d1/database/`, times: 1, status: 403 });
    expect((await deploy(h)).exitCode).toBe(EXIT.refused);
    expect(h.steps.some((s) => s.startsWith("build"))).toBe(false);
  });

  describe("with the .astro parser Workers bound", () => {
    const PARSERS = [
      { binding: "ASTRO_PARSER_0_5_1", service: "morph-astro-parser-0-5-1" },
      { binding: "ASTRO_PARSER_0_6_0", service: "morph-astro-parser-0-6-0" },
    ];
    const source = { ...SOURCE, services: PARSERS };
    const parserReads = (h: Harness) =>
      h.api.requests.filter((r) => r.path.endsWith("/script-settings")).map((r) => r.path.split("/")[5]);

    it("deploys once every bound parser Worker is in the account, checked before the inventory and the build", async () => {
      const h = await harness({ source });
      h.api.state.scripts = PARSERS.map((parser) => parser.service);
      expect(await deploy(h)).toEqual({ exitCode: EXIT.ok, problems: [] });
      expect(parserReads(h)).toEqual(["morph-astro-parser-0-5-1", "morph-astro-parser-0-6-0"]);
      const firstParserRead = h.api.requests.findIndex((r) => r.path.endsWith("/script-settings"));
      const firstInventoryRead = h.api.requests.findIndex((r) => r.path.endsWith("/workers/domains"));
      expect(firstParserRead).toBeLessThan(firstInventoryRead);
      expect(h.logs).toContain("[core-deploy] astro parsers: morph-astro-parser-0-6-0: present.");
      expect(h.api.writes()).toEqual([]);
    });

    it("refuses, before building, when a bound parser Worker is not in the account", async () => {
      const h = await harness({ source });
      h.api.state.scripts = ["morph-astro-parser-0-6-0"];
      const result = await deploy(h);
      expect(result.exitCode).toBe(EXIT.refused);
      expect(h.steps.some((s) => s.startsWith("build") || s.startsWith("wrangler"))).toBe(false);
      expect(h.logs.some((l) => l.includes("morph-astro-parser-0-5-1: not in this account"))).toBe(true);
    });

    it("refuses, before building, when the parser Workers cannot be read", async () => {
      const h = await harness({ source });
      h.api.state.scripts = PARSERS.map((parser) => parser.service);
      h.api.faults.push({ method: "GET", path: /\/script-settings$/, times: 99, status: 403 });
      expect((await deploy(h)).exitCode).toBe(EXIT.refused);
      expect(h.steps.some((s) => s.startsWith("build"))).toBe(false);
    });

    it("refuses the unversioned ASTRO_PARSER before any remote read", async () => {
      const h = await harness({ source: { ...SOURCE, services: [{ binding: "ASTRO_PARSER", service: "morph-astro-parser" }] } });
      expect((await deploy(h)).exitCode).toBe(EXIT.refused);
      expect(h.api.requests).toEqual([]);
    });

    it("reads no Worker when none is bound", async () => {
      const h = await harness();
      expect((await deploy(h)).exitCode).toBe(EXIT.ok);
      expect(parserReads(h)).toEqual([]);
    });
  });

  it("refuses a second run in the same checkout", async () => {
    const h = await harness();
    h.files.set(at(".wrangler/core-deploy.lock/pid"), "999");
    const result = await deploy(h);
    expect(result.exitCode).toBe(EXIT.refused);
    expect(h.steps).toEqual([]);
  });

  it("is not affected by a build replacing the checkout's artifact while Wrangler runs", async () => {
    const h = await harness({
      onWrangler: () => {
        h.files.set(at("dist/server/wrangler.json"), JSON.stringify({ name: "swapped", routes: [{ pattern: "a.example.com", custom_domain: true }] }));
        return 0;
      },
    });
    expect(await deploy(h)).toEqual({ exitCode: EXIT.ok, problems: [] });
  });

  it("reports the snapshot changing while Wrangler ran", async () => {
    const h = await harness({
      onWrangler: () => {
        h.files.set("/snap-1/dist/server/wrangler.json", JSON.stringify({ name: "swapped" }));
        return 0;
      },
    });
    const result = await deploy(h);
    expect(result).toEqual({ exitCode: EXIT.deployFailed, problems: ["the verified snapshot changed while Wrangler ran"] });
    expect(h.steps.at(-1)).toBe("unlock");
  });

  it("refuses a stray wrangler.json or wrangler.toml at the checkout root", async () => {
    for (const name of ["wrangler.json", "wrangler.toml"]) {
      const h = await harness();
      h.files.set(at(name), "{}");
      expect((await deploy(h)).exitCode).toBe(EXIT.refused);
      expect(h.steps.some((step) => step.startsWith("wrangler"))).toBe(false);
    }
  });

  it("refuses when Wrangler's reader resolves a container image outside the snapshot", async () => {
    const h = await harness({
      normalize: (parsed) => ({
        ...parsed,
        containers: [{ class_name: "Sandbox", image: at("Dockerfile.sandbox"), image_build_context: ROOT }],
      }),
    });
    const result = await deploy(h);
    expect(result.exitCode).toBe(EXIT.refused);
    expect(result.problems.join("\n")).toMatch(/outside the snapshot/);
    expect(h.steps.some((step) => step.startsWith("wrangler"))).toBe(false);
  });

  it("refuses when Wrangler's own reader sees routes the JSON guard does not (parser parity)", async () => {
    const h = await harness({
      normalize: (parsed) => ({ ...parsed, routes: [{ pattern: "admin.example.com", custom_domain: true }] }),
    });
    const result = await deploy(h);
    expect(result.exitCode).toBe(EXIT.refused);
    expect(result.problems.join("\n")).toMatch(/Wrangler's reader/);
    expect(h.steps.some((step) => step.startsWith("wrangler"))).toBe(false);
  });

  it("refuses an artifact that differs from the checked source", async () => {
    const h = await harness({
      artifact: (source) => ({ ...source, userConfigPath: at("wrangler.jsonc"), routes: [{ pattern: "admin.example.com", custom_domain: true }] }),
    });
    expect((await deploy(h)).exitCode).toBe(EXIT.refused);
    expect(h.steps.some((s) => s.startsWith("wrangler"))).toBe(false);
  });

  it("detects a storefront domain that is gone after the deploy", async () => {
    const h = await harness({
      onWrangler: (api) => {
        api.state.domains = api.state.domains.filter((d) => d.hostname !== "shop.example.com");
        return 0;
      },
    });
    const result = await deploy(h);
    expect(result.exitCode).toBe(EXIT.drift);
    expect(h.reports.post).toMatchObject({
      status: "drift",
      drift: [expect.objectContaining({ kind: "storefront-domain-missing" })],
    });
  });

  it("runs the post-check when Wrangler fails after the upload, and keeps both results", async () => {
    const h = await harness({
      onWrangler: (api) => {
        api.state.domains = api.state.domains.filter((d) => d.hostname !== "admin.example.com");
        return 1;
      },
    });
    const result = await deploy(h);
    expect(result.exitCode).toBe(EXIT.drift);
    expect(result.problems).toEqual(["post-deploy check: drift", "wrangler deploy exited 1"]);
    expect(h.reports.post).toBeDefined();
  });

  it("reports a failed deploy with bindings unchanged as a deploy failure", async () => {
    const h = await harness({ onWrangler: () => 1 });
    expect(await deploy(h)).toEqual({ exitCode: EXIT.deployFailed, problems: ["wrangler deploy exited 1"] });
  });

  it("reports verification unavailable after the deploy apart from drift", async () => {
    const h = await harness({
      onWrangler: (api) => {
        api.faults.push({ method: "POST", path: `/accounts/${ACCOUNT}/d1/database/`, times: 99, status: 503 });
        return 0;
      },
    });
    expect((await deploy(h)).exitCode).toBe(EXIT.unavailable);
  });

  it("lets a bootstrap deploy run with the platform bindings still missing, and nothing else", async () => {
    const h = await harness();
    h.api.state.domains = h.api.state.domains.filter((d) => d.hostname !== "admin.example.com");
    expect((await deploy(h)).exitCode).toBe(EXIT.refused);
    const bootstrap = await harness();
    bootstrap.api.state.domains = bootstrap.api.state.domains.filter((d) => d.hostname !== "admin.example.com");
    expect((await deploy(bootstrap, { bootstrap: true })).exitCode).toBe(EXIT.ok);
    expect(bootstrap.api.writes()).toEqual([]);
  });
});

describe("pnpm run platform:ensure and deploy:verify", () => {
  it("binds the missing platform hostname, then verifies strictly", async () => {
    const h = await harness();
    h.api.state.domains = h.api.state.domains.filter((d) => d.hostname !== "admin.example.com");
    const result = await runCoreDeploy("ensure-platform-bindings", { targetPath: null, bootstrap: false }, h.deps);
    expect(result.exitCode).toBe(EXIT.ok);
    expect(h.api.writes().map((w) => w.method)).toEqual(["PUT"]);
    expect(h.steps).toEqual(["lock", "unlock"]);
    expect(h.reports["ensure-pre"]).toMatchObject({ status: "ok" });
    expect(h.reports["ensure-verify"]).toMatchObject({ status: "ok" });
  });

  it("refuses to bootstrap over a storefront domain inside the preview namespace, writing nothing", async () => {
    const h = await harness();
    h.api.state.domains = h.api.state.domains.filter((d) => d.hostname !== "admin.example.com");
    // A preview host's label under the configured namespace. (Was
    // `shop.preview.localhost`: only pv-/bp-/SDK labels are the preview's
    // now, and `preview.localhost` is no longer reserved on its own account.)
    const hidden = domain("pv-shop.preview.localhost");
    h.api.state.domains.push(hidden);
    h.api.state.d1[D1_ID]!.push(row("pv-shop.preview.localhost", hidden.id));
    const result = await runCoreDeploy("ensure-platform-bindings", { targetPath: null, bootstrap: false }, h.deps);
    expect(result.exitCode).toBe(EXIT.refused);
    expect(h.api.writes()).toEqual([]);
    expect(h.reports["ensure-pre"]).toMatchObject({
      status: "drift",
      drift: [expect.objectContaining({ kind: "storefront-domain-in-preview-namespace" })],
    });
  });

  it("refuses platform:ensure while another run holds the checkout", async () => {
    const h = await harness();
    h.files.set(at(".wrangler/core-deploy.lock/pid"), "999");
    expect((await runCoreDeploy("ensure-platform-bindings", { targetPath: null, bootstrap: false }, h.deps)).exitCode).toBe(EXIT.refused);
    expect(h.api.requests).toEqual([]);
  });

  it("refuses, without running Wrangler, an artifact replaced between its check and the snapshot", async () => {
    const h = await harness({
      beforeSnapshot: (files) => {
        // A plain build in the same checkout, between the guard and the copy.
        files.set(at("dist/server/wrangler.json"), JSON.stringify({ name: "swapped", routes: [{ pattern: "a.example.com", custom_domain: true }] }));
      },
    });
    const result = await deploy(h);
    expect(result.exitCode).toBe(EXIT.refused);
    expect(h.steps.some((s) => s.startsWith("wrangler"))).toBe(false);
  });

  it("refuses, without running Wrangler, when the snapshot cannot be read before it starts", async () => {
    const h = await harness();
    const readText = h.deps.readText;
    (h.deps as { readText: (file: string) => string }).readText = (file) => {
      if (file.startsWith("/snap-1/")) throw new Error("EIO");
      return readText(file);
    };
    expect((await deploy(h)).exitCode).toBe(EXIT.refused);
    expect(h.steps.some((s) => s.startsWith("wrangler"))).toBe(false);
  });

  it("still runs the post-check when the snapshot cannot be read after Wrangler", async () => {
    const h = await harness({
      onWrangler: () => {
        const readText = h.deps.readText;
        (h.deps as { readText: (file: string) => string }).readText = (file) => {
          if (file.startsWith("/snap-1/")) throw new Error("EIO");
          return readText(file);
        };
        return 0;
      },
    });
    const result = await deploy(h);
    expect(result).toEqual({ exitCode: EXIT.deployFailed, problems: ["the verified snapshot changed while Wrangler ran"] });
    expect(h.reports.post).toMatchObject({ status: "ok" });
  });

  it("verify only reads", async () => {
    const h = await harness();
    expect((await runCoreDeploy("verify", { targetPath: null, bootstrap: false }, h.deps)).exitCode).toBe(EXIT.ok);
    expect(h.api.writes()).toEqual([]);
    expect(h.steps).toEqual([]);
  });

  it.each([
    ["unset", undefined, EXIT.unavailable],
    ["empty", "", EXIT.unavailable],
    ["1", "1", EXIT.ok],
    ["any other value", "yes", EXIT.refused],
  ])("follows a CNAME chain out of the zone only with MORPH_INVENTORY_TOKEN_ALL_ZONES=1 (%s)", async (_label, flag, exitCode) => {
    // The preview namespace at the zone apex, with staging's _domainconnect
    // CNAME to GoDaddy under it.
    const h = await harness({
      source: { ...SOURCE, vars: { ...SOURCE.vars, THEME_PREVIEW_HOSTNAME: "example.com" } },
      env: { MORPH_INVENTORY_TOKEN_ALL_ZONES: flag },
    });
    h.api.state.routes[ZONE] = [{ id: "route-preview", pattern: "*.example.com/*", script: WORKER }];
    h.api.state.dns = {
      [ZONE]: [
        { id: "dns-wildcard", type: "AAAA", name: "*.example.com", content: "100::", proxied: true },
        { id: "dns-dc", type: "CNAME", name: "_domainconnect.example.com", content: "_domainconnect.gd.domaincontrol.com", proxied: false },
      ],
    };
    const result = await runCoreDeploy("verify", { targetPath: null, bootstrap: false }, h.deps);
    expect(result.exitCode).toBe(exitCode);
    expect(h.api.requests.some((r) => r.path === "/zones")).toBe(flag === "1");
    if (exitCode === EXIT.unavailable) expect(h.logs.join("\n")).toMatch(/MORPH_INVENTORY_TOKEN_ALL_ZONES is not 1/);
    expect(h.api.writes()).toEqual([]);
  });
});
