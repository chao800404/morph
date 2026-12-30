import { describe, expect, it } from "vitest";
import {
  PREVIEW_LOCAL_RESOURCE_PREFIX,
  buildPreviewD1MigrationsArgs,
  buildPreviewWorkerConfig,
  isPreviewLocalSettingsPath,
  parseSiteBindingDeclaration,
  previewD1MigrationsTarget,
  previewLocalBindingsWranglerConfig,
} from "./site-binding-preview";
import type { SiteBindingDeclaration } from "./site-binding-types";

/** 守拙's declaration, as a build reduces it (no ids, bucket names or namespace). */
const SHOUZHUO_DECLARATION: SiteBindingDeclaration = {
  bindings: [
    { name: "UPLOADS", type: "r2" },
    { name: "USAGE", type: "kv" },
    { name: "AUTH_DB", type: "d1", migrationsDir: null },
    {
      name: "EMAIL",
      type: "send_email",
      allowedSenderAddresses: ["noreply@mail.showtrue.com.tw"],
      destinationAddress: null,
    },
    { name: "AI_RATE_LIMIT", type: "ratelimit", limit: 30, period: 60 },
  ],
  secrets: [
    { name: "ANTHROPIC_API_KEY" },
    { name: "BETTER_AUTH_SECRET" },
    { name: "ALLOWED_EMAILS" },
    { name: "CONTACT_TO" },
  ],
  ignoredRoutingKeys: ["domains", "workersDev", "previewUrls"],
};

describe("parseSiteBindingDeclaration", () => {
  it("reads 守拙's declaration as it was written", () => {
    expect(parseSiteBindingDeclaration(JSON.parse(JSON.stringify(SHOUZHUO_DECLARATION)))).toEqual({
      ok: true,
      declaration: SHOUZHUO_DECLARATION,
    });
  });

  it("reads none as an empty declaration (a build from before bindings)", () => {
    expect(parseSiteBindingDeclaration(undefined)).toEqual({
      ok: true,
      declaration: { bindings: [], secrets: [], ignoredRoutingKeys: [] },
    });
  });

  it.each([
    ["not an object", "x"],
    ["an unknown type", { bindings: [{ name: "Q", type: "queues" }], secrets: [] }],
    ["a MORPH_ name", { bindings: [{ name: "MORPH_DB", type: "kv" }], secrets: [] }],
    ["a duplicate name", { bindings: [{ name: "A", type: "kv" }, { name: "A", type: "r2" }], secrets: [] }],
    ["a secret named like a binding", { bindings: [{ name: "A", type: "kv" }], secrets: [{ name: "A" }] }],
    ["a sixth KV", { bindings: ["A", "B", "C", "D", "E", "F"].map((name) => ({ name, type: "kv" })), secrets: [] }],
    ["a rate limit period of 30", { bindings: [{ name: "R", type: "ratelimit", limit: 1, period: 30 }], secrets: [] }],
    ["a rate limit of 0", { bindings: [{ name: "R", type: "ratelimit", limit: 0, period: 10 }], secrets: [] }],
    ["an unrestricted sender", { bindings: [{ name: "E", type: "send_email", allowedSenderAddresses: [] }], secrets: [] }],
    ["a migrations dir outside the Theme", { bindings: [{ name: "D", type: "d1", migrationsDir: "../x" }], secrets: [] }],
    ["a binding name with a dash", { bindings: [{ name: "A-B", type: "kv" }], secrets: [] }],
  ])("refuses %s", (_label, value) => {
    const result = parseSiteBindingDeclaration(value);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.message).toMatch(/^SITE_BINDINGS_INVALID: /);
  });
});

describe("the preview's local stand-ins", () => {
  const config = previewLocalBindingsWranglerConfig(SHOUZHUO_DECLARATION, {
    migrationsDir: "site-migrations",
  });

  it("gives every declared binding a local stand-in of its own type", () => {
    expect(config).toEqual({
      d1_databases: [
        {
          binding: "AUTH_DB",
          database_name: `${PREVIEW_LOCAL_RESOURCE_PREFIX}-auth-db`,
          database_id: `${PREVIEW_LOCAL_RESOURCE_PREFIX}-auth-db`,
          migrations_dir: "site-migrations",
        },
      ],
      kv_namespaces: [{ binding: "USAGE", id: `${PREVIEW_LOCAL_RESOURCE_PREFIX}-usage` }],
      r2_buckets: [{ binding: "UPLOADS", bucket_name: `${PREVIEW_LOCAL_RESOURCE_PREFIX}-uploads` }],
      analytics_engine_datasets: [],
      send_email: [{ name: "EMAIL", allowed_sender_addresses: ["noreply@mail.showtrue.com.tw"] }],
      ratelimits: [{ name: "AI_RATE_LIMIT", namespace_id: "5", simple: { limit: 30, period: 60 } }],
    });
  });

  it("gives analytics_engine a local stand-in without leaking owner dataset names", () => {
    const aeConfig = previewLocalBindingsWranglerConfig({
      bindings: [{ name: "AGENT_LOG", type: "analytics_engine" }],
      secrets: [],
      ignoredRoutingKeys: [],
    });
    expect(aeConfig.analytics_engine_datasets).toEqual([
      { binding: "AGENT_LOG", dataset: `${PREVIEW_LOCAL_RESOURCE_PREFIX}-agent-log` },
    ]);
  });

  it("never names a remote resource, an account or a secret", () => {
    const text = JSON.stringify(config);
    expect(text).not.toMatch(/"remote"|account|preview_id|preview_database_id|ANTHROPIC|BETTER_AUTH|1001/);
  });

  it("applies migrations to the one D1 database, or to none of two", () => {
    expect(previewD1MigrationsTarget(SHOUZHUO_DECLARATION)).toEqual({
      binding: "AUTH_DB",
      sourceDir: "migrations",
    });
    expect(
      previewD1MigrationsTarget({
        ...SHOUZHUO_DECLARATION,
        bindings: [
          { name: "A", type: "d1", migrationsDir: null },
          { name: "B", type: "d1", migrationsDir: null },
        ],
      }),
    ).toBeNull();
  });
});

describe("buildPreviewWorkerConfig", () => {
  it("replaces whatever a deployment would bind with local stand-ins, and drops the account", () => {
    const deployConfig = {
      name: "morph-theme-sf-1",
      main: "index.js",
      account_id: "0123456789abcdef0123456789abcdef",
      d1_databases: [{ binding: "AUTH_DB", database_id: "770e9aea-5b9d-4bc0-9641-5273cfe04ab8", database_name: "morph-site-sf-publish-auth-db" }],
      kv_namespaces: [{ binding: "USAGE", id: "f27b3d13da664bde96e2a9b15e2dd0c5" }],
      r2_buckets: [{ binding: "UPLOADS", bucket_name: "morph-site-sf-publish-uploads" }],
      ratelimits: [{ name: "AI_RATE_LIMIT", namespace_id: "1001", simple: { limit: 30, period: 60 } }],
      secrets: { required: ["ANTHROPIC_API_KEY"] },
      vars: {},
    };
    const preview = buildPreviewWorkerConfig(deployConfig, SHOUZHUO_DECLARATION);
    const text = JSON.stringify(preview);
    for (const resolved of ["770e9aea", "f27b3d13", "morph-site-", "1001", "0123456789abcdef"]) {
      expect(text).not.toContain(resolved);
    }
    expect(preview).not.toHaveProperty("account_id");
    // Names alone: the values, or what stands for them, come from the process.
    expect(preview.secrets).toEqual({
      required: SHOUZHUO_DECLARATION.secrets.map(({ name }) => name),
    });
    expect(preview.name).toBe("morph-theme-sf-1");
    expect(preview.d1_databases).toEqual([
      expect.not.objectContaining({ migrations_dir: expect.anything() }),
    ]);
  });

  it("carries no binding key at all for a site that declares none", () => {
    const preview = buildPreviewWorkerConfig({ name: "w", main: "index.js" }, {
      bindings: [],
      secrets: [],
      ignoredRoutingKeys: [],
    });
    expect(preview).toEqual({ name: "w", main: "index.js" });
  });
});

describe("the migration command and local settings files", () => {
  it("is Wrangler's local apply, never remote", () => {
    expect(buildPreviewD1MigrationsArgs("/w/server/wrangler.json", "AUTH_DB")).toEqual([
      "d1", "migrations", "apply", "AUTH_DB", "--local", "--config", "/w/server/wrangler.json",
    ]);
    expect(() => buildPreviewD1MigrationsArgs("/w", "A; rm -rf /")).toThrow(/SITE_BINDINGS_INVALID/);
  });

  it.each([
    [".dev.vars", true],
    ["sub/.dev.vars.production", true],
    [".env", true],
    [".env.local", true],
    ["index.js", false],
    [".vite/manifest.json", false],
    ["env.js", false],
  ])("%s is a local settings file: %s", (path, expected) => {
    expect(isPreviewLocalSettingsPath(path)).toBe(expected);
  });
});
