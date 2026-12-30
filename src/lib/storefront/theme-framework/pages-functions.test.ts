import { describe, expect, it } from "vitest";
import {
  auditPagesFunctionsSecurity,
  collectPagesFunctionsArtifact,
  detectPagesFunctionsProject,
  PAGES_GENERATED_ROUTES_PATH,
  PAGES_WORKER_BUNDLE_PATH,
  pagesFunctionPathToRoute,
} from "./pages-functions";

describe("pages-functions", () => {
  it("maps Pages Function paths to URL route prefixes and ignores _middleware/_shared", () => {
    expect(pagesFunctionPathToRoute("functions/admin/stats.js")).toBe("/admin/stats");
    expect(pagesFunctionPathToRoute("functions/api/plays.ts")).toBe("/api/plays");
    expect(pagesFunctionPathToRoute("functions/api/index.ts")).toBe("/api");
    expect(pagesFunctionPathToRoute("functions/api/[[catchall]].ts")).toBe("/api");
    expect(pagesFunctionPathToRoute("functions/_middleware.js")).toBeNull();
    expect(pagesFunctionPathToRoute("functions/_shared/bot-detect.js")).toBeNull();
  });

  it("detects Cocktail.glass-style wrangler.toml with r2_buckets, analytics_engine, unprotected /admin/stats, and undeclared secrets", () => {
    const files = [
      {
        path: "wrangler.toml",
        content: `name = "cocktail-glass"
compatibility_date = "2026-03-27"
pages_build_output_dir = "./dist"

[[r2_buckets]]
binding = "PHOTOS"
bucket_name = "cocktail-photos"

[[analytics_engine_datasets]]
binding = "AGENT_LOG"
dataset = "cg_agent_log"

[[analytics_engine_datasets]]
binding = "MCP_LOG"
dataset = "cg_mcp_log"
`,
      },
      {
        path: "functions/admin/stats.js",
        content: `export async function onRequest({ env }) {
          if (!env.CF_ACCOUNT_ID || !env.CF_ANALYTICS_TOKEN) return new Response("missing", { status: 500 });
          return new Response("secret dashboard");
        }`,
      },
      {
        path: "functions/api/photos.js",
        content: `export async function onRequestPost({ env }) {
          const ok = env.TURNSTILE_SECRET_KEY && env.PHOTOS;
          return new Response(ok ? "ok" : "no");
        }`,
      },
    ];
    const detected = detectPagesFunctionsProject(files);
    expect(detected.kind).toBe("pages-functions");
    if (detected.kind !== "pages-functions") return;

    expect(detected.metadata.outputDir).toBe("dist");
    // All owner resource identifiers stripped!
    expect(detected.metadata.siteBindings.bindings).toEqual([
      { name: "PHOTOS", type: "r2" },
      { name: "AGENT_LOG", type: "analytics_engine" },
      { name: "MCP_LOG", type: "analytics_engine" },
    ]);
    expect(detected.metadata.protectedRoutes).toEqual([
      {
        path: "/admin/stats",
        sourceFile: "functions/admin/stats.js",
        reason: "unprotected-admin-function",
      },
    ]);
    expect(detected.metadata.detectedRuntimeSecrets).toEqual([
      "CF_ACCOUNT_ID",
      "CF_ANALYTICS_TOKEN",
      "TURNSTILE_SECRET_KEY",
    ]);
    expect(detected.compileArgs).toContain("pages");
    expect(detected.compileArgs).toContain("functions");
    expect(detected.compileArgs).toContain("build");
  });

  it("builds env.production, as Cloudflare Pages deploys it", () => {
    const baseFiles = [
      { path: "functions/api/plays.ts", content: "export const onRequestPost = () => new Response('ok');" },
    ];
    const parity = detectPagesFunctionsProject([
      ...baseFiles,
      {
        path: "wrangler.jsonc",
        content: JSON.stringify({
          name: "atlas",
          pages_build_output_dir: "./dist",
          compatibility_date: "2026-09-06",
          d1_databases: [{ binding: "PLAYBACK_DB", database_name: "p", database_id: "11111111-1111-1111-1111-111111111111" }],
          env: {
            preview: {
              d1_databases: [{ binding: "PLAYBACK_DB", database_name: "p", database_id: "11111111-1111-1111-1111-111111111111" }],
            },
            production: {
              d1_databases: [{ binding: "PLAYBACK_DB", database_name: "prod", database_id: "22222222-2222-2222-2222-222222222222" }],
            },
          },
        }),
      },
    ]);
    expect(parity.kind).toBe("pages-functions");

    const divergent = detectPagesFunctionsProject([
      ...baseFiles,
      {
        path: "wrangler.jsonc",
        content: JSON.stringify({
          name: "atlas",
          pages_build_output_dir: "./dist",
          compatibility_date: "2026-09-06",
          env: {
            preview: {
              d1_databases: [{ binding: "PLAYBACK_DB", database_id: "11111111-1111-1111-1111-111111111111" }],
            },
            production: {
              d1_databases: [{ binding: "OTHER_DB", database_id: "22222222-2222-2222-2222-222222222222" }],
            },
          },
        }),
      },
    ]);
    expect(
      divergent.kind === "pages-functions" &&
        divergent.metadata.siteBindings?.bindings.map((binding) => binding.name),
    ).toEqual(["OTHER_DB"]);

    const withEnvVars = detectPagesFunctionsProject([
      ...baseFiles,
      {
        path: "wrangler.jsonc",
        content: JSON.stringify({
          name: "atlas",
          pages_build_output_dir: "./dist",
          compatibility_date: "2026-09-06",
          env: { production: { vars: { FOO: "bar" } } },
        }),
      },
    ]);
    expect(withEnvVars.kind).toBe("pages-functions");
  });

  it("deploys the project's own vars, observability and placement", async () => {
    const project = (config: Record<string, unknown>) =>
      detectPagesFunctionsProject([
        { path: "functions/_middleware.js", content: "export const onRequest = ({ next }) => next();" },
        {
          path: "wrangler.jsonc",
          content: JSON.stringify({
            name: "site",
            pages_build_output_dir: "./dist",
            compatibility_date: "2026-09-06",
            ...config,
          }),
        },
      ]);
    const detected = project({
      vars: { GREETING: "top" },
      observability: { enabled: true },
      placement: { mode: "smart" },
      env: { production: { vars: { GREETING: "production" } } },
    });
    if (detected.kind !== "pages-functions") throw new Error(JSON.stringify(detected));
    const artifact = await collectPagesFunctionsArtifact(
      new Map([
        [PAGES_WORKER_BUNDLE_PATH, "export default {};"],
        ["dist/index.html", "<h1>Home</h1>"],
      ]) as never,
      detected.metadata,
      [],
    );
    const config = JSON.parse(
      new TextDecoder().decode(
        await artifact.files.get("runtime/server/wrangler.json")!.read(),
      ),
    );
    expect(config).toMatchObject({
      vars: { GREETING: "production" },
      observability: { enabled: true },
      placement: { mode: "smart" },
    });
    expect(config).not.toHaveProperty("env");

    expect(project({ vars: "GREETING" }).kind).toBe("refused");
  });

  it("recognizes explicit Access JWT verification as authenticated and honors src/morph.access.json", () => {
    const audit = auditPagesFunctionsSecurity(
      [
        {
          path: "functions/admin/verified.ts",
          content: `export async function onRequest({ request }) {
            const jwt = request.headers.get("Cf-Access-Jwt-Assertion");
            const ok = await crypto.subtle.verify({}, {}, new Uint8Array(), new Uint8Array());
            return ok && jwt ? new Response("ok") : new Response("no", { status: 403 });
          }`,
        },
        {
          path: "functions/admin/open.ts",
          content: `export const onRequest = () => new Response("leaked");`,
        },
      ],
      new Set(),
      ["/private"],
    );
    expect(audit.protectedRoutes.map((r) => r.path)).toEqual(["/private", "/admin/open"]);
  });

  it("assembles canonical Pages Functions artifact with fail-closed wrapper and stripped raw bindings", async () => {
    const files = [
      {
        path: "public/_routes.json",
        content: JSON.stringify({ version: 1, include: ["/*"], exclude: ["/_astro/*"] }),
      },
      {
        path: "public/_headers",
        content: "/*\n  X-Frame-Options: DENY\n",
      },
      {
        path: "public/_redirects",
        content: "/old/ /new/ 301\n/* /404.html 404\n",
      },
    ];
    const outputs = new Map<string, string>([
      [
        PAGES_WORKER_BUNDLE_PATH,
        "export default { fetch: () => new Response('ok') };",
      ],
      [
        PAGES_GENERATED_ROUTES_PATH,
        '{"version":1,"include":["/*"],"exclude":[]}',
      ],
      ["dist/index.html", "<h1>Hi</h1>"],
      ["dist/404.html", "<h1>404</h1>"],
      ["dist/_headers", "/*\n  X-Frame-Options: DENY\n"],
      ["dist/_redirects", "/old/ /new/ 301\n/* /404.html 404\n"],
    ]);
    const artifact = await collectPagesFunctionsArtifact(
      outputs,
      {
        outputDir: "dist",
        compatibilityDate: "2026-03-27",
        compatibilityFlags: [],
        siteBindings: { bindings: [{ name: "PHOTOS", type: "r2" }], secrets: [], ignoredRoutingKeys: [] },
        protectedRoutes: [{ path: "/admin/stats", sourceFile: "functions/admin/stats.js", reason: "unprotected-admin-function" }],
        detectedRuntimeSecrets: ["CF_ACCOUNT_ID"],
      },
      files,
    );
    expect(artifact.workerEntry).toBe("runtime/server/entry.mjs");
    expect(artifact.files.has("runtime/server/pages-functions-entry.mjs")).toBe(true);
    expect(artifact.files.has("runtime/client/_headers")).toBe(false);
    expect(artifact.files.has("runtime/client/_redirects")).toBe(false);
    expect(artifact.metadata?.runWorkerFirst).toEqual(["/*", "!/_astro/*"]);
    expect(artifact.metadata?.staticHeaders).toContain("X-Frame-Options: DENY");
    expect(artifact.metadata?.staticRedirects).toBe("/old/ /new/ 301\n");
    expect(artifact.metadata?.notFoundHandling).toBe("404-page");
  });
});
