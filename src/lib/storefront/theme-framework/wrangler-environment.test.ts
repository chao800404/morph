import { describe, expect, it } from "vitest";
import {
  selectWranglerEnvironment,
  wranglerEnvironmentOfScripts,
} from "./wrangler-environment";

const scripts = (entries: Record<string, string>) =>
  JSON.stringify({ scripts: entries });

describe("wranglerEnvironmentOfScripts", () => {
  it.each([
    [{ build: "CLOUDFLARE_ENV=production astro build" }, "production"],
    [{ build: "cross-env CLOUDFLARE_ENV=live vite build" }, "live"],
    [{ deploy: "astro build && wrangler deploy --env production" }, "production"],
    [{ deploy: "wrangler deploy -e=prod-eu" }, "prod-eu"],
    [{ deploy: "CLOUDFLARE_ENV=production npm run build && wrangler deploy" }, "production"],
    [{ "deploy:production": "wrangler deploy --env production", "deploy:staging": "wrangler deploy --env staging" }, "production"],
    // A plain deploy is the top level, whatever another script deploys.
    [{ deploy: "wrangler deploy", "deploy:production": "wrangler deploy --env production" }, ""],
    // An option of another command is not the deploy's.
    [{ deploy: "wrangler d1 migrations apply DB --env staging && wrangler deploy" }, ""],
    [{ "deploy:staging": "wrangler deploy --env staging" }, null],
    [{ build: "astro build" }, null],
  ])("reads %j as %j", (entries, expected) => {
    expect(wranglerEnvironmentOfScripts(scripts(entries))).toBe(expected);
  });

  it("says nothing without a readable package.json", () => {
    expect(wranglerEnvironmentOfScripts(undefined)).toBeNull();
    expect(wranglerEnvironmentOfScripts("{")).toBeNull();
  });
});

describe("selectWranglerEnvironment", () => {
  const config = {
    name: "site",
    compatibility_date: "2026-05-25",
    assets: { binding: "ASSETS" },
    vars: { MODE: "dev", ONLY_TOP: "1" },
    kv_namespaces: [{ binding: "CACHE", id: "top" }],
    env: {
      staging: { vars: { MODE: "staging" } },
      production: {
        name: "site-live",
        routes: ["example.org/*"],
        compatibility_date: "2026-06-01",
        vars: { MODE: "live" },
      },
    },
  };
  const packageJson = scripts({ deploy: "wrangler deploy --env production" });

  it("gives what Wrangler deploys: inherited settings, never inherited bindings or variables", () => {
    const result = selectWranglerEnvironment(config, { file: "wrangler.jsonc", packageJson });
    expect(result).toMatchObject({ ok: true, notice: { code: "NATIVE_WRANGLER_ENVIRONMENT" } });
    expect(result.ok && result.config).toEqual({
      name: "site",
      compatibility_date: "2026-06-01",
      assets: { binding: "ASSETS" },
      vars: { MODE: "live" },
    });
  });

  it("uses the top level when the deploy script does", () => {
    const result = selectWranglerEnvironment(config, {
      file: "wrangler.jsonc",
      packageJson: scripts({ deploy: "wrangler deploy" }),
    });
    const { env: _env, ...top } = config;
    expect(result.ok && result.config).toEqual(top);
  });

  it("uses env.production of a Pages project, as Cloudflare Pages does", () => {
    const result = selectWranglerEnvironment(config, { file: "wrangler.toml", pages: true });
    expect(result.ok && result.config.vars).toEqual({ MODE: "live" });
  });

  it("leaves the config as written when the project names no environment", () => {
    const result = selectWranglerEnvironment(config, { file: "wrangler.jsonc" });
    expect(result).toEqual({ ok: true, config });
  });

  it("refuses an environment the config does not declare", () => {
    expect(
      selectWranglerEnvironment(config, {
        file: "wrangler.jsonc",
        packageJson: scripts({ deploy: "wrangler deploy --env live" }),
      }),
    ).toMatchObject({ ok: false, code: "NATIVE_WRANGLER_ENVIRONMENTS" });
  });
});
