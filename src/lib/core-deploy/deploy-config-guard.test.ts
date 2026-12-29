// @vitest-environment node
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  checkArtifactConfig,
  checkDeployRedirect,
  checkNormalizedConfig,
  checkSourceConfig,
} from "./deploy-config-guard";
import { parseDeployTarget, type DeployTarget } from "./deploy-target";
import { THEME_WORKER_SERVICES_VAR, themeWorkerServiceVars } from "../storefront/service/theme-worker-services";
import {
  deriveMorphSelfResources,
  MORPH_SELF_RESOURCES_VAR,
  serializeMorphSelfResources,
} from "../storefront/site-bindings/morph-self-resources";
import { ACCOUNT, D1_ID, WORKER, ZONE } from "./test-support/mock-cloudflare-api";

const TARGET: DeployTarget = {
  accountId: ACCOUNT,
  workerName: WORKER,
  environment: "production",
  d1Databases: { DATABASE: D1_ID },
  kvNamespaces: { KV: "kv-id" },
  r2Buckets: { R2_BUCKET: "bucket" },
};

function config(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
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
    ...overrides,
  };
}

const routeProblem = (problems: string[]) => problems.filter((p) => /route or routes/.test(p));

describe("the source config guard", () => {
  it("passes a config with no route keys, both flags false and the target identities", () => {
    expect(checkSourceConfig(config(), TARGET)).toEqual([]);
  });

  it.each([
    ["routes: []", { routes: [] }],
    ["a custom_domain list", { routes: [{ pattern: "admin.example.com", custom_domain: true }] }],
    ["a wildcard-only list", { routes: ["*.preview.example.com/*"] }],
    ["a singular route", { route: "admin.example.com/*" }],
    ["route: null", { route: null }],
  ])("refuses %s at the top level", (_label, overrides) => {
    expect(routeProblem(checkSourceConfig(config(overrides), TARGET))).toHaveLength(1);
  });

  it("refuses routes in an environment section, including [] that only blocks inheritance", () => {
    const problems = checkSourceConfig(
      config({ env: { staging: { routes: [] }, other: { route: "x.example.com/*" } } }),
      TARGET,
    );
    expect(routeProblem(problems).map((p) => p.split(" has ")[0])).toEqual([
      "wrangler.jsonc: env.staging",
      "wrangler.jsonc: env.other",
    ]);
  });

  it("refuses top-level routes an environment section would inherit", () => {
    const problems = checkSourceConfig(
      config({ routes: [{ pattern: "a.example.com", custom_domain: true }], env: { staging: {} } }),
      TARGET,
    );
    expect(routeProblem(problems)).toHaveLength(1);
  });

  it.each([
    ["absent workers_dev", { workers_dev: undefined }],
    ["workers_dev true", { workers_dev: true }],
    ["absent preview_urls", { preview_urls: undefined }],
    ["preview_urls true", { preview_urls: true }],
  ])("refuses %s", (_label, overrides) => {
    const problems = checkSourceConfig(config(overrides), TARGET);
    expect(problems.some((p) => /must be explicitly false/.test(p))).toBe(true);
  });

  it("refuses an environment section that turns an exposure flag on", () => {
    const problems = checkSourceConfig(config({ env: { e2e: { workers_dev: true } } }), TARGET);
    expect(problems).toEqual([expect.stringContaining("env.e2e sets workers_dev")]);
  });

  it.each([
    ["the Worker name", { name: "morph" }],
    ["the account", { account_id: "ffffffffffffffffffffffffffffffff" }],
    ["the D1 id", { d1_databases: [{ binding: "DATABASE", database_id: "other" }] }],
    ["an extra D1 binding", { d1_databases: [{ binding: "DATABASE", database_id: D1_ID }, { binding: "B", database_id: "x" }] }],
    ["the KV id", { kv_namespaces: [{ binding: "KV", id: "other" }] }],
    ["the R2 bucket", { r2_buckets: [{ binding: "R2_BUCKET", bucket_name: "morph-r2-global" }] }],
  ])("refuses a config whose %s is not the target's", (_label, overrides) => {
    expect(checkSourceConfig(config(overrides), TARGET)).toHaveLength(1);
  });

  it("refuses a provider service var that names another Worker", () => {
    const problems = checkSourceConfig(
      config({ vars: { ...(config().vars as object), CLOUDFLARE_WORKER_SERVICE: "morph" } }),
      TARGET,
    );
    expect(problems).toEqual([expect.stringContaining("CLOUDFLARE_WORKER_SERVICE")]);
  });

  it("refuses a workers.dev PUBLIC_URL and a missing zone", () => {
    const problems = checkSourceConfig(
      config({ vars: { PUBLIC_URL: "https://morph.example.workers.dev" } }),
      TARGET,
    );
    expect(problems.some((p) => /workers\.dev/.test(p))).toBe(true);
    expect(problems.some((p) => /CLOUDFLARE_ZONE_ID/.test(p))).toBe(true);
  });
});

describe("the deploy redirect", () => {
  const root = "/repo";

  it("accepts the build's own artifact", () => {
    expect(checkDeployRedirect({ configPath: "../../dist/server/wrangler.json", auxiliaryWorkers: [] }, root)).toEqual({
      ok: true,
      artifactPath: path.resolve(root, "dist/server/wrangler.json"),
    });
  });

  it.each([
    ["another file", { configPath: "../../wrangler.stg.json", auxiliaryWorkers: [] }],
    ["an absolute path elsewhere", { configPath: "/tmp/wrangler.json" }],
    ["auxiliary Workers", { configPath: "../../dist/server/wrangler.json", auxiliaryWorkers: [{ configPath: "x" }] }],
    ["no configPath", { auxiliaryWorkers: [] }],
    ["an unknown field", { configPath: "../../dist/server/wrangler.json", env: "staging" }],
  ])("refuses a redirect to %s", (_label, redirect) => {
    expect(checkDeployRedirect(redirect, root).ok).toBe(false);
  });
});

/** The source as the build emits it: vite.config.ts adds the derived vars. */
function built(source: Record<string, unknown>): Record<string, unknown> {
  return {
    ...source,
    vars: {
      ...(source.vars as object),
      [MORPH_SELF_RESOURCES_VAR]: serializeMorphSelfResources(deriveMorphSelfResources(source)),
      ...themeWorkerServiceVars(source),
    },
  };
}

describe("the artifact guard", () => {
  const source = config();
  const sourcePath = "/repo/wrangler.jsonc";
  const artifact = (overrides: Record<string, unknown> = {}) => ({
    ...built(config()),
    main: "index.js",
    configPath: sourcePath,
    userConfigPath: sourcePath,
    topLevelName: WORKER,
    definedEnvironments: [],
    ...overrides,
  });

  it("passes the artifact built from the checked source", () => {
    expect(checkArtifactConfig(artifact(), source, TARGET, sourcePath)).toEqual([]);
  });

  it("refuses an artifact whose routes the Vite plugin kept, [] included", () => {
    expect(routeProblem(checkArtifactConfig(artifact({ routes: [] }), source, TARGET, sourcePath))).toHaveLength(1);
  });

  it("refuses an artifact built from another config", () => {
    const problems = checkArtifactConfig(artifact({ userConfigPath: "/repo/wrangler.stg.jsonc" }), source, TARGET, sourcePath);
    expect(problems).toEqual([expect.stringContaining("built from")]);
  });

  it("refuses an artifact whose vars differ from the source (another environment)", () => {
    const problems = checkArtifactConfig(
      artifact({ vars: { ...(source.vars as object), PUBLIC_URL: "http://localhost:3000" } }),
      source,
      TARGET,
      sourcePath,
    );
    expect(problems).toEqual([expect.stringContaining("vars differ")]);
  });

  it("refuses an artifact without the self-resources var the build adds", () => {
    const problems = checkArtifactConfig(artifact({ vars: source.vars }), source, TARGET, sourcePath);
    expect(problems).toEqual([expect.stringContaining("vars differ")]);
  });

  it("holds the artifact to the Theme Workers the source binds", () => {
    const services = [{ binding: "THEME_WORKER", service: "morph-theme-sf-1" }];
    const bound = { ...source, services: [...((source.services as unknown[]) ?? []), ...services] };
    const good: Record<string, unknown> = { ...artifact(), ...built(bound) };
    expect(checkArtifactConfig(good, bound, TARGET, sourcePath)).toEqual([]);
    const { [THEME_WORKER_SERVICES_VAR]: _dropped, ...vars } = good.vars as Record<string, unknown>;
    expect(_dropped).toBeTypeOf("string");
    expect(checkArtifactConfig({ ...good, vars }, bound, TARGET, sourcePath)).toEqual([
      expect.stringContaining("vars differ"),
    ]);
  });

  it("refuses a self-resources var that is not what the source derives", () => {
    const problems = checkArtifactConfig(
      artifact({
        vars: {
          ...(source.vars as object),
          [MORPH_SELF_RESOURCES_VAR]: serializeMorphSelfResources(deriveMorphSelfResources({})),
        },
      }),
      source,
      TARGET,
      sourcePath,
    );
    expect(problems).toEqual([expect.stringContaining("vars differ")]);
  });

  it("refuses an artifact whose flags are missing", () => {
    const problems = checkArtifactConfig(artifact({ workers_dev: undefined }), source, TARGET, sourcePath);
    expect(problems).toEqual([expect.stringContaining("workers_dev must be explicitly false")]);
  });
});

describe("the deploy target", () => {
  it("parses a complete target and defaults the environment", () => {
    const parsed = parseDeployTarget({ ...TARGET, environment: undefined });
    expect(parsed).toEqual({ ok: true, value: TARGET });
  });

  it.each([
    ["a short account id", { accountId: "abc" }],
    ["no D1 database", { d1Databases: {} }],
    ["an unknown field", { routes: [] }],
    ["a non-production environment", { environment: "staging" }],
  ])("refuses %s", (_label, overrides) => {
    expect(parseDeployTarget({ ...TARGET, ...overrides }).ok).toBe(false);
  });

  it("says why a non-production environment is refused", () => {
    const parsed = parseDeployTarget({ ...TARGET, environment: "staging" });
    expect(parsed.ok).toBe(false);
    if (!parsed.ok) expect(parsed.problems.join("\n")).toMatch(/only "production"/);
  });
});

describe("parser parity with the pinned Wrangler (round 5)", () => {
  const sourcePath = "/repo/wrangler.jsonc";
  // JSON.parse keeps "__proto__" as an own key; Wrangler's parser assigns it,
  // so these routes become inherited and Wrangler deploys them.
  const protoText = JSON.stringify(config()).replace(/}$/, ',"__proto__":{"routes":[{"pattern":"a.example.com","custom_domain":true}]}}');

  it.each(["__proto__", "constructor", "prototype"])("refuses a %s key anywhere, source or artifact", (key) => {
    const nested = { ...config(), observability: JSON.parse(`{"${key}": {"enabled": true}}`) };
    expect(checkSourceConfig(nested, TARGET).some((p) => p.includes(key))).toBe(true);
    expect(checkArtifactConfig(nested, config(), TARGET, sourcePath).some((p) => p.includes(key))).toBe(true);
  });

  it("refuses the artifact Wrangler would read with inherited routes", () => {
    const parsed = JSON.parse(protoText);
    expect(Object.prototype.hasOwnProperty.call(parsed, "routes")).toBe(false);
    expect(checkArtifactConfig(parsed, config(), TARGET, sourcePath).some((p) => p.includes("__proto__"))).toBe(true);
  });

  it("refuses route keys a section inherits rather than owns", () => {
    const inherited = Object.assign(Object.create({ routes: [] }), config());
    expect(checkSourceConfig(inherited, TARGET).some((p) => /route or routes/.test(p))).toBe(true);
  });

  it.each([
    ["unsafe at the top level", { unsafe: {} }],
    ["unsafe.metadata", { unsafe: { metadata: { bindings: [] } } }],
    ["unsafe in an environment", { env: { e2e: { unsafe: { bindings: [] } } } }],
  ])("refuses %s, which can rewrite the uploaded bindings", (_label, overrides) => {
    expect(checkSourceConfig(config(overrides), TARGET).some((p) => p.includes("unsafe"))).toBe(true);
    expect(checkArtifactConfig(config(overrides), config(), TARGET, sourcePath).some((p) => p.includes("unsafe"))).toBe(true);
  });

  it("refuses an artifact whose uploaded D1 binding is not the migration-check target", () => {
    const other = config({ d1_databases: [{ binding: "DATABASE", database_id: "ffffffff-0000-0000-0000-000000000000" }] });
    expect(checkArtifactConfig(other, config(), TARGET, sourcePath).some((p) => p.includes("d1_databases"))).toBe(true);
  });

  describe("Wrangler's normalized config", () => {
    const normalized = (overrides: Record<string, unknown> = {}) => ({
      name: WORKER,
      routes: undefined,
      route: undefined,
      workers_dev: false,
      preview_urls: false,
      unsafe: {},
      d1_databases: [{ binding: "DATABASE", database_id: D1_ID }],
      ...overrides,
    });
    it("passes a route-free normalized config", () => {
      expect(checkNormalizedConfig(normalized(), TARGET)).toEqual([]);
    });
    it.each([
      ["inherited routes", { routes: [{ pattern: "a.example.com", custom_domain: true }] }],
      ["routes: []", { routes: [] }],
      ["a route", { route: "a.example.com/*" }],
      ["workers_dev on", { workers_dev: true }],
      ["preview_urls undefined", { preview_urls: undefined }],
      ["another name", { name: "morph" }],
      ["unsafe metadata", { unsafe: { metadata: { x: 1 } } }],
      ["another database", { d1_databases: [{ binding: "DATABASE", database_id: "other" }] }],
    ])("refuses %s", (_label, overrides) => {
      expect(checkNormalizedConfig(normalized(overrides), TARGET).length).toBeGreaterThan(0);
    });
  });
});

describe("the staging-only vars (Astro staging gate)", () => {
  const sourcePath = "/repo/wrangler.jsonc";
  const STAGING: DeployTarget = { ...TARGET, stage: "staging" };
  // Every registered .astro parser bound, as a config that turns Astro on
  // must (astro-parser-workers.ts); harmless where Astro stays off.
  const PARSERS = [
    { binding: "ASTRO_PARSER_0_5_1", service: "morph-astro-parser-0-5-1" },
    { binding: "ASTRO_PARSER_0_6_0", service: "morph-astro-parser-0-6-0" },
  ];
  const withVars = (vars: Record<string, unknown>, extra: Record<string, unknown> = {}) =>
    config({ vars: { ...(config().vars as object), ...vars }, services: PARSERS, ...extra });
  const stageProblems = (problems: string[]) =>
    problems.filter((p) => /MORPH_DEPLOY_STAGE|MORPH_ASTRO_THEMES|MORPH_NATIVE_START_BUILD/.test(p));

  it.each([
    ["MORPH_DEPLOY_STAGE", { MORPH_DEPLOY_STAGE: "staging" }],
    ["MORPH_ASTRO_THEMES", { MORPH_ASTRO_THEMES: "1" }],
    ["MORPH_ASTRO_THEMES switched off", { MORPH_ASTRO_THEMES: "0" }],
    ["MORPH_NATIVE_START_BUILD", { MORPH_NATIVE_START_BUILD: "1" }],
    ["an empty MORPH_DEPLOY_STAGE", { MORPH_DEPLOY_STAGE: "" }],
    ["both", { MORPH_DEPLOY_STAGE: "staging", MORPH_ASTRO_THEMES: "1" }],
  ])("refuses %s in vars for a target that is not staging", (_label, vars) => {
    const source = withVars(vars);
    expect(stageProblems(checkSourceConfig(source, TARGET))).toHaveLength(Object.keys(vars).length);
    expect(stageProblems(checkArtifactConfig(source, source, TARGET, sourcePath))).toHaveLength(
      Object.keys(vars).length,
    );
  });

  it("says the target must be marked staging", () => {
    const problems = checkSourceConfig(withVars({ MORPH_ASTRO_THEMES: "1" }), TARGET);
    expect(problems).toEqual([expect.stringMatching(/vars\.MORPH_ASTRO_THEMES.*"stage": "staging"/)]);
  });

  it("accepts both vars for a target marked staging", () => {
    const source = withVars({ MORPH_DEPLOY_STAGE: "staging", MORPH_ASTRO_THEMES: "1" });
    expect(checkSourceConfig(source, STAGING)).toEqual([]);
    expect(checkArtifactConfig(built(source), source, STAGING, sourcePath)).toEqual([]);
  });

  it("refuses Astro on for a staging target whose config, or build, binds not every .astro parser", () => {
    const source = withVars({ MORPH_ASTRO_THEMES: "1" }, { services: [PARSERS[1]] });
    expect(checkSourceConfig(source, STAGING)).toEqual([
      expect.stringMatching(/^wrangler\.jsonc: MORPH_ASTRO_THEMES is "1" and the top level does not bind ASTRO_PARSER_0_5_1;/),
    ]);
    const complete = withVars({ MORPH_ASTRO_THEMES: "1" });
    expect(checkArtifactConfig(built({ ...complete, services: [PARSERS[1]] }), complete, STAGING, sourcePath)).toEqual([
      expect.stringMatching(/^dist\/server\/wrangler\.json: MORPH_ASTRO_THEMES is "1" and the top level does not bind ASTRO_PARSER_0_5_1;/),
    ]);
  });

  it("accepts a staging target whose config holds neither var", () => {
    expect(checkSourceConfig(config(), STAGING)).toEqual([]);
  });

  it.each([["production"], ["Staging"], ["stg"], [""], [" staging"], [true], [null]])(
    "refuses MORPH_DEPLOY_STAGE %j even for a staging target",
    (value) => {
      const source = withVars({ MORPH_DEPLOY_STAGE: value });
      expect(checkSourceConfig(source, STAGING)).toEqual([
        expect.stringContaining('vars.MORPH_DEPLOY_STAGE'),
      ]);
      expect(checkArtifactConfig(built(source), source, STAGING, sourcePath)).toEqual([
        expect.stringContaining('vars.MORPH_DEPLOY_STAGE'),
      ]);
    },
  );

  it("refuses the vars in an environment section too", () => {
    const problems = checkSourceConfig(
      config({ env: { other: { vars: { MORPH_DEPLOY_STAGE: "staging", MORPH_ASTRO_THEMES: "1" } } } }),
      TARGET,
    );
    expect(stageProblems(problems)).toEqual([
      expect.stringContaining("env.other vars.MORPH_DEPLOY_STAGE"),
      expect.stringContaining("env.other vars.MORPH_ASTRO_THEMES"),
    ]);
  });

  it("refuses vars a section inherits rather than owns", () => {
    const inherited = withVars({});
    inherited.vars = Object.assign(Object.create({ MORPH_DEPLOY_STAGE: "staging" }), inherited.vars);
    expect(stageProblems(checkSourceConfig(inherited, TARGET))).toHaveLength(1);
  });

  it("refuses them in what Wrangler's reader normalized, for a target that is not staging", () => {
    const normalized = {
      name: WORKER,
      workers_dev: false,
      preview_urls: false,
      unsafe: {},
      d1_databases: [{ binding: "DATABASE", database_id: D1_ID }],
      vars: { MORPH_DEPLOY_STAGE: "staging", MORPH_ASTRO_THEMES: "1" },
    };
    expect(stageProblems(checkNormalizedConfig(normalized, TARGET))).toHaveLength(2);
    expect(checkNormalizedConfig(normalized, STAGING)).toEqual([]);
  });

  it("the repository's wrangler.jsonc holds neither var, in any section or comment", () => {
    const text = readFileSync(path.resolve(__dirname, "../../../wrangler.jsonc"), "utf8");
    expect(text).not.toMatch(/MORPH_DEPLOY_STAGE|MORPH_ASTRO_THEMES/);
  });

  it("the one-click deploy manifest holds neither var", () => {
    const text = readFileSync(path.resolve(__dirname, "../../../.cloudflare/deploy.json"), "utf8");
    expect(text).not.toMatch(/MORPH_DEPLOY_STAGE|MORPH_ASTRO_THEMES/);
  });
});

describe("the deploy target's stage", () => {
  it("has no stage unless the file says so", () => {
    const parsed = parseDeployTarget({ ...TARGET });
    expect(parsed.ok).toBe(true);
    if (parsed.ok) expect("stage" in parsed.value).toBe(false);
  });

  it('accepts "stage": "staging"', () => {
    expect(parseDeployTarget({ ...TARGET, stage: "staging" })).toEqual({
      ok: true,
      value: { ...TARGET, stage: "staging" },
    });
  });

  it.each([["production"], ["Staging"], ["stg"], [""], [true], [null], [["staging"]]])(
    "refuses stage %j",
    (stage) => {
      const parsed = parseDeployTarget({ ...TARGET, stage });
      expect(parsed.ok).toBe(false);
      if (!parsed.ok) expect(parsed.problems.join("\n")).toMatch(/target\.stage/);
    },
  );
});
