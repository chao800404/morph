// @vitest-environment node
import { execFile } from "node:child_process";
import { readFileSync, readdirSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { unstable_startWorker } from "wrangler";
import { describe, expect, it } from "vitest";
import type { CanonicalThemeBuildManifest } from "../compiler/theme-build-artifact-store.types";
import { calculateArtifactSha256 } from "../compiler/theme-build-artifact-file";
import {
  buildPreviewWorkerConfig,
  SITE_D1_MIGRATIONS_ARTIFACT_DIR,
} from "../site-bindings/site-binding-preview";
import { siteMigrationArtifactFiles } from "../site-bindings/site-migration-artifact";
import {
  deriveMorphSelfResources,
  serializeMorphSelfResources,
} from "../site-bindings/morph-self-resources";
import { resolveSiteBindings } from "../site-bindings/site-binding-resolver";
import { FakeSiteBindingStore } from "../site-bindings/site-binding.test-support";
import {
  buildDirectUploadWorkerMetadata,
  CloudflareDirectUploadThemeWorkerDeployer,
} from "../service/cloudflare-direct-upload-theme-worker-deployer";
import {
  SandboxWranglerThemeWorkerDeployer,
  wranglerDeployConfig,
} from "../service/sandbox-wrangler-theme-worker-deployer";
import { planThemeWorkerDeployment } from "../service/theme-worker-deployment-plan";
import {
  startLocalBuildPreviewWorker,
  type LocalBuildPreviewWorker,
} from "../service/build-preview/local-build-preview-worker";
import type { BuildPreviewArtifactFile } from "../service/build-preview/build-preview-artifact";
import { StorefrontProductionService } from "../service/storefront-production.service";
import { classify } from "../source-import";
import { NATIVE_ASTRO_COMPILER_ID } from "./astro-native-build";
import {
  collectPagesFunctionsArtifact,
  detectPagesFunctionsProject,
} from "./pages-functions";
import { composeStaticHeadersFile } from "./pages-routing-config";
import {
  derivePagesAccessHandoffKey,
  MORPH_ACCESS_HANDOFF_KEY_VAR,
  MORPH_ACCESS_PROOF_HEADER,
  signPagesAccessProof,
  type CloudflareAccessPolicy,
} from "../pages-access-guard";

const execFileAsync = promisify(execFile);

function resolveWranglerJs(): string {
  const req = createRequire(import.meta.url);
  return join(dirname(req.resolve("wrangler/package.json")), "bin/wrangler.js");
}

function collectFilesRecursive(root: string, relPrefix = ""): Array<{ path: string; absPath: string }> {
  const out: Array<{ path: string; absPath: string }> = [];
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
    const abs = join(root, entry.name);
    if (entry.isDirectory()) out.push(...collectFilesRecursive(abs, rel));
    else out.push({ path: rel, absPath: abs });
  }
  return out;
}

function toPreviewFile(path: string, content: string | Uint8Array): BuildPreviewArtifactFile {
  const bytes = typeof content === "string" ? Buffer.from(content, "utf8") : Buffer.from(content);
  return {
    path,
    sizeBytes: bytes.byteLength,
    sha256: calculateArtifactSha256(bytes),
    async open() {
      return bytes;
    },
  };
}

function contentTypeFor(path: string): string {
  if (path.endsWith(".html")) return "text/html; charset=utf-8";
  if (path.endsWith(".js") || path.endsWith(".mjs")) return "application/javascript";
  if (path.endsWith(".css")) return "text/css";
  if (path.endsWith(".svg")) return "image/svg+xml";
  if (path.endsWith(".json")) return "application/json";
  return "application/octet-stream";
}

function b64url(input: Uint8Array | string): string {
  const bytes = typeof input === "string" ? new TextEncoder().encode(input) : input;
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

async function signRs256Jwt(
  privateKey: CryptoKey,
  kid: string,
  payload: Record<string, unknown>,
): Promise<string> {
  const header = { alg: "RS256", kid, typ: "JWT" };
  const input = `${b64url(JSON.stringify(header))}.${b64url(JSON.stringify(payload))}`;
  const sig = new Uint8Array(
    await crypto.subtle.sign(
      { name: "RSASSA-PKCS1-v1_5" },
      privateKey,
      new TextEncoder().encode(input),
    ),
  );
  return `${input}.${b64url(sig)}`;
}

async function writeProjectFiles(root: string, files: Record<string, string>) {
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(root, rel);
    await mkdir(dirname(abs), { recursive: true });
    await writeFile(abs, content, "utf8");
  }
}

const TEST_MASTER_SECRET = "ci-parity-master-secret-value-0123456789";

describe("Pages Functions CI-safe native Wrangler parity", () => {
  it(
    "runs Cocktail-equivalent Pages Functions end-to-end with native 404-page, clean SVG headers, and HMAC Access handoff",
    { timeout: 120_000 },
    async () => {
      const workDir = await mkdtemp(join(tmpdir(), "morph-pf-ci-cocktail-"));
      let previewWorker: LocalBuildPreviewWorker | null = null;
      let prodWorker: Awaited<ReturnType<typeof unstable_startWorker>> | null = null;
      const prodLogs: string[] = [];
      const origStderrWrite = process.stderr.write.bind(process.stderr);
      const origConsoleWarn = console.warn.bind(console);
      process.stderr.write = ((chunk: unknown, ...rest: unknown[]) => {
        prodLogs.push(String(chunk));
        return (origStderrWrite as (...args: unknown[]) => boolean)(chunk, ...rest);
      }) as typeof process.stderr.write;
      console.warn = (...args: unknown[]) => {
        prodLogs.push(args.map(String).join(" "));
        origConsoleWarn(...args);
      };
      try {
        const sourceMap: Record<string, string> = {
          "wrangler.toml": `name = "ci-cocktail"
compatibility_date = "2026-03-27"
pages_build_output_dir = "./dist"

[[r2_buckets]]
binding = "PHOTOS"
bucket_name = "owner-cocktail-photos"

[[analytics_engine_datasets]]
binding = "AGENT_LOG"
dataset = "owner_agent_log"
`,
          "public/_routes.json": JSON.stringify({
            version: 1,
            include: ["/*"],
            exclude: ["/_astro/*", "/favicon.svg"],
          }),
          "public/_headers": `/_astro/*
  Cache-Control: public, max-age=31536000, immutable

/*
  X-Frame-Options: DENY
  X-Content-Type-Options: nosniff
  Content-Security-Policy: default-src 'self'
`,
          "public/_redirects": `/old-slug/ /new-slug/ 301
/* /404.html 404
`,
          "functions/_middleware.js": `export async function onRequest(context) {
  if (context.env.AGENT_LOG) {
    context.env.AGENT_LOG.writeDataPoint({ blobs: [new URL(context.request.url).pathname] });
  }
  const accept = (context.request.headers.get("accept") || "").toLowerCase();
  if (new URL(context.request.url).pathname === "/" && accept.includes("text/markdown")) {
    return new Response("# CI Cocktail Markdown", {
      headers: { "content-type": "text/markdown; charset=utf-8", vary: "Accept" },
    });
  }
  const res = await context.next();
  const out = new Response(res.body, res);
  out.headers.set("x-middleware-ran", "1");
  return out;
}
`,
          "functions/health.js": `export const onRequestGet = () => new Response("ok", { status: 200 });\n`,
          "functions/api/webmcp-usage.js": `export const onRequestPost = () => new Response(null, { status: 204 });\n`,
          "functions/admin/stats.js": `export async function onRequest({ request, env }) {
  return Response.json({
    reachedAdmin: true,
    sawHandoffKey: env.MORPH_ACCESS_HANDOFF_KEY !== undefined,
    handoffKeyInEnv: "MORPH_ACCESS_HANDOFF_KEY" in env,
    sawProofHeader: request.headers.get("x-morph-access-proof") !== null,
    hasAnalyticsSecret: Boolean(env.CF_ANALYTICS_TOKEN),
  });
}
`,
        };
        const distMap: Record<string, string> = {
          "dist/index.html": "<!doctype html><h1>CI_HOME_HTML</h1>",
          "dist/new-slug/index.html": "<!doctype html><h1>NEW_SLUG</h1>",
          "dist/404.html": "<!doctype html><h1>CUSTOM_404_PAGE_SENTINEL</h1>",
          "dist/_astro/app.js": "export const ok = true;",
          "dist/favicon.svg": '<svg xmlns="http://www.w3.org/2000/svg"><rect width="1" height="1"/></svg>',
          "dist/_routes.json": sourceMap["public/_routes.json"]!,
          "dist/_headers": sourceMap["public/_headers"]!,
          "dist/_redirects": sourceMap["public/_redirects"]!,
        };
        await writeProjectFiles(workDir, { ...sourceMap, ...distMap });

        // source-import classification checks
        expect(classify("public/_routes.json")).toBe("text");
        expect(classify("public/_headers")).toBe("text");
        expect(classify("public/_redirects")).toBe("text");
        expect(classify("public/_worker.js")).toBeNull();
        expect(classify("public/index.html")).toBeNull();
        expect(classify("public/404.html")).toBeNull();

        const textFiles = Object.entries(sourceMap).map(([path, content]) => ({ path, content }));
        const detected = detectPagesFunctionsProject(textFiles);
        expect(detected.kind).toBe("pages-functions");
        if (detected.kind !== "pages-functions") return;
        expect(detected.metadata.siteBindings.bindings).toEqual([
          { name: "PHOTOS", type: "r2" },
          { name: "AGENT_LOG", type: "analytics_engine" },
        ]);
        expect(detected.metadata.protectedRoutes).toEqual([
          {
            path: "/admin/stats",
            sourceFile: "functions/admin/stats.js",
            reason: "unprotected-admin-function",
          },
        ]);
        expect(detected.metadata.detectedRuntimeSecrets).toEqual(["CF_ANALYTICS_TOKEN"]);

        await mkdir(join(workDir, ".morph"), { recursive: true });
        await execFileAsync(process.execPath, [resolveWranglerJs(), ...detected.compileArgs], {
          cwd: workDir,
          env: {
            PATH: process.env.PATH,
            HOME: workDir,
            CI: "true",
            WRANGLER_SEND_METRICS: "false",
            WRANGLER_HIDE_BANNER: "true",
          },
          timeout: 60_000,
          maxBuffer: 16 * 1024 * 1024,
        });

        const outputs = new Map<string, Uint8Array>();
        for (const f of collectFilesRecursive(join(workDir, ".morph"))) {
          outputs.set(`.morph/${f.path}`, readFileSync(f.absPath));
        }
        for (const f of collectFilesRecursive(join(workDir, "dist"))) {
          outputs.set(`dist/${f.path}`, readFileSync(f.absPath));
        }

        const artifact = await collectPagesFunctionsArtifact(outputs, detected.metadata, textFiles);
        expect(artifact.metadata?.notFoundHandling).toBe("404-page");
        expect(artifact.metadata?.staticRedirects).toBe("/old-slug/ /new-slug/ 301\n");

        const emittedWrangler = JSON.parse(
          Buffer.from(await artifact.files.get("runtime/server/wrangler.json")!.read()).toString("utf8"),
        ) as Record<string, unknown>;
        expect((emittedWrangler.assets as Record<string, unknown>)?.not_found_handling).toBe("404-page");

        const manifestFiles = [...artifact.files.entries()].map(([path, file]) => ({
          path,
          contentType: contentTypeFor(path),
          sizeBytes: file.size,
          sha256: file.sha256,
        }));
        const manifest: CanonicalThemeBuildManifest = {
          buildId: "bld-ci-cocktail",
          storefrontId: "sf-ci-cocktail",
          themeId: "thm-ci-cocktail",
          sourceRevisionId: "rev-1",
          revisionNumber: 1,
          inputHash: "sha256:ci-cocktail",
          compilerId: NATIVE_ASTRO_COMPILER_ID,
          compilerVersion: "7.4.4",
          sourceEntry: "src/pages/index.astro",
          artifactEntry: "runtime/server/entry.mjs",
          runtime: {
            kind: "cloudflare-worker",
            workerEntry: "runtime/server/entry.mjs",
            clientAssetsDirectory: "runtime/client",
            runWorkerFirst: artifact.metadata!.runWorkerFirst as string[],
            staticHeaders: artifact.metadata!.staticHeaders as string,
            staticRedirects: artifact.metadata!.staticRedirects as string,
            notFoundHandling: "404-page",
            protectedRoutes: artifact.metadata!.protectedRoutes as any,
          },
          siteBindings: detected.metadata.siteBindings,
          filesCount: manifestFiles.length,
          totalSizeBytes: manifestFiles.reduce((s, f) => s + f.sizeBytes, 0),
          files: manifestFiles,
          cssChunks: [],
          jsChunks: [],
          createdAt: "2026-12-28T00:00:00.000Z",
        };

        // 1. Build Preview (NO handoff secret injected!)
        const previewPlan = planThemeWorkerDeployment({
          target: "build-preview",
          storefrontId: "sf-ci-cocktail",
          manifest,
          workerConfig: emittedWrangler,
        });
        expect(previewPlan.success, previewPlan.success ? "" : previewPlan.message).toBe(true);
        if (!previewPlan.success) return;
        expect(previewPlan.plan.accessGatedByCore).toBeUndefined();

        const modules = await Promise.all(
          previewPlan.plan.modules.map(async (m) =>
            toPreviewFile(m.modulePath, await artifact.files.get(m.artifactPath)!.read()),
          ),
        );
        const assets = await Promise.all(
          previewPlan.plan.assets.map(async (a) =>
            toPreviewFile(a.servedPath, await artifact.files.get(a.artifactPath)!.read()),
          ),
        );

        previewWorker = await startLocalBuildPreviewWorker({
          buildId: "bld-ci-cocktail",
          storefrontId: "sf-ci-cocktail",
          themeId: "thm-ci-cocktail",
          artifactPrefix: "builds/ci-cocktail",
          plan: previewPlan.plan,
          workerConfig: buildPreviewWorkerConfig(
            wranglerDeployConfig(previewPlan.plan),
            detected.metadata.siteBindings,
          ),
          modules,
          assets,
          headersFile: composeStaticHeadersFile(previewPlan.plan.staticHeaders),
          redirectsFile: previewPlan.plan.staticRedirects,
          siteBindings: detected.metadata.siteBindings,
          siteD1Migrations: null,
        });

        const pb = previewWorker.origin;
        const md = await fetch(`${pb}/`, { headers: { Accept: "text/markdown" } });
        expect(md.status).toBe(200);
        expect(await md.text()).toBe("# CI Cocktail Markdown");
        expect(md.headers.get("x-frame-options")).toBeNull();

        const html = await fetch(`${pb}/`, { headers: { Accept: "text/html" } });
        expect(html.status).toBe(200);
        expect(await html.text()).toContain("CI_HOME_HTML");
        expect(html.headers.get("x-frame-options")).toBe("DENY");

        const svg = await fetch(`${pb}/favicon.svg`, { headers: { Accept: "text/markdown" } });
        expect(svg.status).toBe(200);
        expect(svg.headers.get("x-middleware-ran")).toBeNull();
        expect(svg.headers.get("content-security-policy")).toContain("sandbox");
        expect(svg.headers.get("x-content-type-options")).toBe("nosniff");
        expect(svg.headers.get("x-frame-options")).toBe("DENY");

        const js = await fetch(`${pb}/_astro/app.js`, { headers: { Accept: "text/markdown" } });
        expect(js.status).toBe(200);
        expect(js.headers.get("cache-control")).toContain("immutable");

        const redir = await fetch(`${pb}/old-slug/`, { redirect: "manual" });
        expect(redir.status).toBe(301);
        expect(redir.headers.get("location")).toBe("/new-slug/");

        // Custom 404.html served via native not_found_handling: "404-page" with status 404!
        const missing = await fetch(`${pb}/missing-page/`, { redirect: "manual" });
        expect(missing.status).toBe(404);
        expect(await missing.text()).toContain("CUSTOM_404_PAGE_SENTINEL");

        const postUsage = await fetch(`${pb}/api/webmcp-usage`, { method: "POST" });
        expect(postUsage.status).toBe(204);
        const getUsage = await fetch(`${pb}/api/webmcp-usage`, { redirect: "manual" });
        expect(getUsage.status).toBe(404);
        expect(await getUsage.text()).toContain("CUSTOM_404_PAGE_SENTINEL");

        // Build Preview rejects /admin/stats unconditionally (even with spoofed headers)
        expect((await fetch(`${pb}/admin/stats`)).status).toBe(403);
        expect(
          (await fetch(`${pb}/admin/stats`, { headers: { "x-morph-access-verified": "1" } })).status,
        ).toBe(403);

        // 2. Production plan & deployer secret-handoff contract checks
        const prodPlan = planThemeWorkerDeployment({
          target: "production",
          storefrontId: "sf-ci-cocktail",
          manifest,
          workerConfig: emittedWrangler,
          siteBindings: [
            { name: "PHOTOS", type: "r2", bucketName: "morph-site-ci-photos" },
            { name: "AGENT_LOG", type: "analytics_engine", dataset: "morph-site-ci-agent" },
          ],
          selfResources: serializeMorphSelfResources(
            deriveMorphSelfResources({
              name: "morph",
              d1_databases: [{ database_id: "43d5c881-bd19-4020-92cc-3945d8b5cb39", database_name: "morph-d1-global" }],
            }),
          ),
        });
        expect(prodPlan.success, prodPlan.success ? "" : prodPlan.message).toBe(true);
        if (!prodPlan.success) return;
        expect(prodPlan.plan.accessGatedByCore).toBe(true);
        expect(prodPlan.plan.notFoundHandling).toBe("404-page");

        // Plain-text deploy vars MUST NOT carry MORPH_ACCESS_HANDOFF_KEY!
        const deployCfg = wranglerDeployConfig(prodPlan.plan);
        expect((deployCfg.vars as Record<string, unknown> | undefined)?.[MORPH_ACCESS_HANDOFF_KEY_VAR]).toBeUndefined();
        expect(deployCfg.workers_dev).toBe(false);
        expect(deployCfg.preview_urls).toBe(false);
        expect((deployCfg.assets as Record<string, unknown>).not_found_handling).toBe("404-page");

        const derivedSubkey = await derivePagesAccessHandoffKey(
          TEST_MASTER_SECRET,
          "sf-ci-cocktail",
          "bld-ci-cocktail",
        );
        const directMeta = buildDirectUploadWorkerMetadata(prodPlan.plan, {
          secretValues: new Map([[MORPH_ACCESS_HANDOFF_KEY_VAR, derivedSubkey]]),
        });
        expect(directMeta.metadata.bindings).toEqual(
          expect.arrayContaining([
            { type: "secret_text", name: MORPH_ACCESS_HANDOFF_KEY_VAR, text: derivedSubkey },
          ]),
        );
        expect(directMeta.metadata.assets?.config.not_found_handling).toBe("404-page");
        expect(directMeta.metadata.assets?.config._redirects).toBe("/old-slug/ /new-slug/ 301\n");

        // Both deployers refuse deployment if accessHandoffSecret is missing!
        const stubBucket: NonNullable<
          NonNullable<ConstructorParameters<typeof SandboxWranglerThemeWorkerDeployer>[0]>["r2Bucket"]
        > = {
          get: async () => null,
          head: async () => null,
          put: async (key) => ({ key, size: 0 }),
          delete: async () => {},
        };
        const missingWranglerDeploy = await new SandboxWranglerThemeWorkerDeployer({
          r2Bucket: stubBucket,
          credentials: { apiToken: "tok", accountId: "acc" },
        }).deploy({
          plan: prodPlan.plan,
          artifactPrefix: "builds/ci-cocktail",
          storefrontId: "sf-ci-cocktail",
          releaseId: "rel-1",
          themeBuildId: "bld-ci-cocktail",
        });
        expect(missingWranglerDeploy).toMatchObject({
          success: false,
          reason: "MISSING_ACCESS_HANDOFF_SECRET",
        });
        const missingDirectDeploy = await new CloudflareDirectUploadThemeWorkerDeployer({
          r2Bucket: stubBucket,
          credentials: { apiToken: "tok", accountId: "acc" },
        }).deploy({
          plan: prodPlan.plan,
          artifactPrefix: "builds/ci-cocktail",
          storefrontId: "sf-ci-cocktail",
          releaseId: "rel-1",
          themeBuildId: "bld-ci-cocktail",
        });
        expect(missingDirectDeploy).toMatchObject({
          success: false,
          reason: "MISSING_ACCESS_HANDOFF_SECRET",
        });

        // 3. Real production-equivalent Worker with MORPH_ACCESS_HANDOFF_KEY secret injected via .dev.vars
        const prodDir = await mkdtemp(join(tmpdir(), "morph-pf-ci-prod-"));
        try {
          const sDir = join(prodDir, "server");
          const cDir = join(prodDir, "client");
          await mkdir(sDir, { recursive: true });
          await mkdir(cDir, { recursive: true });
          for (const mod of modules) {
            const p = join(sDir, mod.path);
            await mkdir(dirname(p), { recursive: true });
            await writeFile(p, (await mod.open()) as Uint8Array);
          }
          for (const asset of assets) {
            const p = join(cDir, asset.path.replace(/^\/+/, ""));
            await mkdir(dirname(p), { recursive: true });
            await writeFile(p, (await asset.open()) as Uint8Array);
          }
          await writeFile(join(cDir, "_headers"), composeStaticHeadersFile(prodPlan.plan.staticHeaders));
          if (prodPlan.plan.staticRedirects) {
            await writeFile(join(cDir, "_redirects"), prodPlan.plan.staticRedirects);
          }
          await writeFile(
            join(sDir, "wrangler.json"),
            JSON.stringify(
              buildPreviewWorkerConfig(wranglerDeployConfig(prodPlan.plan), detected.metadata.siteBindings),
              null,
              2,
            ),
          );
          await writeFile(join(sDir, ".dev.vars"), `${MORPH_ACCESS_HANDOFF_KEY_VAR}=${derivedSubkey}\n`);

          prodWorker = await unstable_startWorker({
            config: join(sDir, "wrangler.json"),
            dev: { server: { hostname: "127.0.0.1", port: 0 }, inspector: false, logLevel: "warn" },
          } as Parameters<typeof unstable_startWorker>[0]);
          await prodWorker.ready;
          const prodUrl = new URL(await prodWorker.url).origin;

          // Direct adversarial requests to prod Worker MUST all fail closed 403 WITHOUT running middleware!
          const nowMs = Date.now();
          const expiredProof = await signPagesAccessProof(derivedSubkey, {
            method: "GET",
            pathname: "/admin/stats",
            nowMs: nowMs - 120_000,
          });
          const wrongPathProof = await signPagesAccessProof(derivedSubkey, {
            method: "GET",
            pathname: "/admin/other",
            nowMs,
          });
          const wrongMethodProof = await signPagesAccessProof(derivedSubkey, {
            method: "POST",
            pathname: "/admin/stats",
            nowMs,
          });
          for (const [label, path, headers] of [
            ["no-proof", "/admin/stats", {}],
            ["spoofed-static", "/admin/stats", { "x-morph-access-verified": "1" }],
            ["forged-proof", "/admin/stats", { [MORPH_ACCESS_PROOF_HEADER]: "v1.9999999999999.bad" }],
            ["expired-proof", "/admin/stats", { [MORPH_ACCESS_PROOF_HEADER]: expiredProof }],
            ["wrong-path-proof", "/admin/stats", { [MORPH_ACCESS_PROOF_HEADER]: wrongPathProof }],
            ["wrong-method-proof", "/admin/stats", { [MORPH_ACCESS_PROOF_HEADER]: wrongMethodProof }],
            ["encoded-admin", "/%61dmin/stats", {}],
            ["double-encoded-admin", "/%2561dmin/stats", {}],
            ["traversal-admin", "/a/../admin/stats", {}],
          ] as const) {
            const res = await fetch(`${prodUrl}${path}`, { headers, redirect: "manual" });
            expect(res.status, label).toBe(403);
            expect(res.headers.get("x-middleware-ran"), `${label} middleware`).toBeNull();
          }

          // StorefrontProductionService Access JWT verification -> HMAC handoff -> hides key & strips header!
          const pair = await crypto.subtle.generateKey(
            {
              name: "RSASSA-PKCS1-v1_5",
              modulusLength: 2048,
              publicExponent: new Uint8Array([1, 0, 1]),
              hash: "SHA-256",
            },
            true,
            ["sign", "verify"],
          );
          const policy: CloudflareAccessPolicy = {
            teamDomain: "ci.cloudflareaccess.com",
            aud: "ci-aud",
            paths: ["/admin"],
            jwks: {
              keys: [
                {
                  ...(await crypto.subtle.exportKey("jwk", pair.publicKey)),
                  kid: "ci-k1",
                  alg: "RS256",
                },
              ],
            },
          };
          const service = new StorefrontProductionService({
            renderContextSecret: TEST_MASTER_SECRET,
            accessPolicyResolver: () => policy,
            runtime: {
              kind: "local-direct",
              async handle({ request }) {
                const u = new URL(request.url);
                const res = await fetch(`${prodUrl}${u.pathname}${u.search}`, {
                  method: request.method,
                  headers: request.headers,
                  redirect: "manual",
                });
                return { success: true, response: res };
              },
            },
            resolverDeps: {
              domainDal: {
                findServingHost: async () => ({
                  domain: {
                    id: "dom-ci",
                    storefrontId: "sf-ci-cocktail",
                    hostname: "ci-cocktail.example",
                    status: "active",
                  },
                  storefront: {
                    id: "sf-ci-cocktail",
                    status: "published",
                    domain: "ci-cocktail.example",
                  },
                  release: {
                    id: "rel-ci",
                    themeId: "thm-ci-cocktail",
                    sourceRevisionId: "rev-1",
                    themeBuildId: "bld-ci-cocktail",
                    contentPublicationId: "pub-1",
                  },
                  build: {
                    id: "bld-ci-cocktail",
                    storefrontId: "sf-ci-cocktail",
                    themeId: "thm-ci-cocktail",
                    status: "succeeded",
                    artifactPrefix: "builds/ci-cocktail",
                    manifestJson: manifest,
                    compilerId: NATIVE_ASTRO_COMPILER_ID,
                    sourceRevisionId: "rev-1",
                    contentPublicationId: "pub-1",
                    routeManifestJson: null,
                  },
                  routeMappings: [],
                }),
              },
            },
          });

          const nowSec = Math.floor(Date.now() / 1000);
          const goodJwt = await signRs256Jwt(pair.privateKey, "ci-k1", {
            iss: "https://ci.cloudflareaccess.com",
            aud: ["ci-aud"],
            exp: nowSec + 300,
            nbf: nowSec - 10,
          });
          // Invalid header MUST NOT fall back to a valid CF_Authorization cookie!
          const badHeaderWithGoodCookie = await service.handleRequest(
            new Request("https://ci-cocktail.example/admin/stats", {
              headers: {
                "Cf-Access-Jwt-Assertion": "invalid.jwt.value",
                Cookie: `CF_Authorization=${goodJwt}`,
              },
            }),
          );
          expect(badHeaderWithGoodCookie.status).toBe(403);

          const ok = await service.handleRequest(
            new Request("https://ci-cocktail.example/admin/stats", {
              headers: { "Cf-Access-Jwt-Assertion": goodJwt },
            }),
          );
          expect(ok.status).toBe(200);
          expect(await ok.json()).toEqual({
            reachedAdmin: true,
            sawHandoffKey: false,
            handoffKeyInEnv: false,
            sawProofHeader: false,
            hasAnalyticsSecret: false,
          });
          expect(prodLogs.join("\n").toLowerCase()).not.toContain("invalid redirect");
        } finally {
          await prodWorker?.dispose().catch(() => undefined);
          await rm(prodDir, { recursive: true, force: true });
        }
      } finally {
        process.stderr.write = origStderrWrite;
        console.warn = origConsoleWarn;
        await previewWorker?.dispose().catch(() => undefined);
        await rm(workDir, { recursive: true, force: true });
      }
    },
  );

  it(
    "runs Atlas-equivalent D1 Pages Functions across all 3 phases + cross-storefront isolation",
    { timeout: 120_000 },
    async () => {
      const workDir = await mkdtemp(join(tmpdir(), "morph-pf-ci-atlas-"));
      let phaseA: LocalBuildPreviewWorker | null = null;
      let phaseBC: LocalBuildPreviewWorker | null = null;
      try {
        const sourceMap: Record<string, string> = {
          "wrangler.jsonc": JSON.stringify({
            name: "ci-atlas",
            pages_build_output_dir: "./dist",
            compatibility_date: "2026-09-06",
            d1_databases: [
              {
                binding: "PLAYBACK_DB",
                database_name: "owner-preview",
                database_id: "11111111-1111-4111-8111-111111111111",
              },
            ],
            env: {
              preview: {
                d1_databases: [
                  {
                    binding: "PLAYBACK_DB",
                    database_name: "owner-preview",
                    database_id: "11111111-1111-4111-8111-111111111111",
                  },
                ],
              },
              production: {
                d1_databases: [
                  {
                    binding: "PLAYBACK_DB",
                    database_name: "owner-prod",
                    database_id: "22222222-2222-4222-8222-222222222222",
                  },
                ],
              },
            },
          }),
          "public/_routes.json": JSON.stringify({
            version: 1,
            include: ["/api/plays", "/api/popular"],
            exclude: [],
          }),
          "migrations/0001_play_events.sql":
            "CREATE TABLE play_events (event_id TEXT PRIMARY KEY, video_id TEXT NOT NULL);\n",
          "functions/api/popular.ts": `export async function onRequestGet({ env }) {
  try {
    const res = await env.PLAYBACK_DB.prepare("SELECT video_id, COUNT(*) AS plays FROM play_events GROUP BY video_id").all();
    return Response.json({ items: res.results }, { headers: { "referrer-policy": "no-referrer" } });
  } catch {
    return Response.json({ error: "unavailable" }, { status: 503 });
  }
}
`,
          "functions/api/plays.ts": `export async function onRequestPost({ request, env }) {
  const body = await request.json();
  try {
    const existing = await env.PLAYBACK_DB.prepare("SELECT 1 FROM play_events WHERE event_id = ?").bind(body.eventId).first();
    if (existing) return Response.json({ accepted: false, reason: "duplicate" });
    await env.PLAYBACK_DB.prepare("INSERT INTO play_events (event_id, video_id) VALUES (?, ?)").bind(body.eventId, body.videoId).run();
    return Response.json({ accepted: true });
  } catch {
    return Response.json({ error: "unavailable" }, { status: 503 });
  }
}
`,
        };
        const distMap: Record<string, string> = {
          "dist/index.html": "<!doctype html><h1>CI_ATLAS</h1>",
          "dist/removed-video/index.html": "<!doctype html><h1>REMOVED</h1>",
          "dist/_routes.json": sourceMap["public/_routes.json"]!,
          "dist/_headers": `/*\n  Content-Security-Policy: default-src 'self'; script-src 'self'\n`,
          "dist/_redirects": `/videos/removed/ /removed-video/ 302\n`,
        };
        await writeProjectFiles(workDir, { ...sourceMap, ...distMap });

        const textFiles = Object.entries(sourceMap).map(([path, content]) => ({ path, content }));
        const detected = detectPagesFunctionsProject(textFiles);
        expect(detected.kind).toBe("pages-functions");
        if (detected.kind !== "pages-functions") return;
        expect(detected.metadata.siteBindings.bindings).toEqual([
          { name: "PLAYBACK_DB", type: "d1", migrationsDir: null },
        ]);

        await mkdir(join(workDir, ".morph"), { recursive: true });
        await execFileAsync(process.execPath, [resolveWranglerJs(), ...detected.compileArgs], {
          cwd: workDir,
          env: {
            PATH: process.env.PATH,
            HOME: workDir,
            CI: "true",
            WRANGLER_SEND_METRICS: "false",
            WRANGLER_HIDE_BANNER: "true",
          },
          timeout: 60_000,
          maxBuffer: 16 * 1024 * 1024,
        });

        const outputs = new Map<string, Uint8Array>();
        for (const f of collectFilesRecursive(join(workDir, ".morph"))) {
          outputs.set(`.morph/${f.path}`, readFileSync(f.absPath));
        }
        for (const f of collectFilesRecursive(join(workDir, "dist"))) {
          outputs.set(`dist/${f.path}`, readFileSync(f.absPath));
        }
        const artifact = await collectPagesFunctionsArtifact(outputs, detected.metadata, textFiles);
        const emittedWrangler = JSON.parse(
          Buffer.from(await artifact.files.get("runtime/server/wrangler.json")!.read()).toString("utf8"),
        ) as Record<string, unknown>;
        const migrations = await siteMigrationArtifactFiles(detected.metadata.siteBindings, textFiles);
        expect(migrations).toHaveLength(1);

        const manifestFiles = [...artifact.files.entries()].map(([path, file]) => ({
          path,
          contentType: contentTypeFor(path),
          sizeBytes: file.size,
          sha256: file.sha256,
        }));
        const manifest: CanonicalThemeBuildManifest = {
          buildId: "bld-ci-atlas",
          storefrontId: "sf-ci-atlas",
          themeId: "thm-ci-atlas",
          sourceRevisionId: "rev-1",
          revisionNumber: 1,
          inputHash: "sha256:ci-atlas",
          compilerId: NATIVE_ASTRO_COMPILER_ID,
          compilerVersion: "7.4.4",
          sourceEntry: "src/pages/index.astro",
          artifactEntry: "runtime/server/entry.mjs",
          runtime: {
            kind: "cloudflare-worker",
            workerEntry: "runtime/server/entry.mjs",
            clientAssetsDirectory: "runtime/client",
            runWorkerFirst: artifact.metadata!.runWorkerFirst as string[],
            staticHeaders: artifact.metadata!.staticHeaders as string,
            staticRedirects: artifact.metadata!.staticRedirects as string,
          },
          siteBindings: detected.metadata.siteBindings,
          filesCount: manifestFiles.length,
          totalSizeBytes: manifestFiles.reduce((s, f) => s + f.sizeBytes, 0),
          files: manifestFiles,
          cssChunks: [],
          jsChunks: [],
          createdAt: "2026-12-28T00:00:00.000Z",
        };
        const planned = planThemeWorkerDeployment({
          target: "build-preview",
          storefrontId: "sf-ci-atlas",
          manifest,
          workerConfig: emittedWrangler,
        });
        expect(planned.success, planned.success ? "" : planned.message).toBe(true);
        if (!planned.success) return;

        const modules = await Promise.all(
          planned.plan.modules.map(async (m) =>
            toPreviewFile(m.modulePath, await artifact.files.get(m.artifactPath)!.read()),
          ),
        );
        const assets = await Promise.all(
          planned.plan.assets.map(async (a) =>
            toPreviewFile(a.servedPath, await artifact.files.get(a.artifactPath)!.read()),
          ),
        );

        // Phase A: empty D1 -> 503
        phaseA = await startLocalBuildPreviewWorker({
          buildId: "bld-ci-atlas-a",
          storefrontId: "sf-ci-atlas",
          themeId: "thm-ci-atlas",
          artifactPrefix: "builds/ci-atlas",
          plan: planned.plan,
          workerConfig: buildPreviewWorkerConfig(wranglerDeployConfig(planned.plan), detected.metadata.siteBindings),
          modules,
          assets,
          headersFile: composeStaticHeadersFile(planned.plan.staticHeaders),
          redirectsFile: planned.plan.staticRedirects,
          siteBindings: detected.metadata.siteBindings,
          siteD1Migrations: null,
        });
        expect((await fetch(`${phaseA.origin}/api/popular`)).status).toBe(503);
        await phaseA.dispose();
        phaseA = null;

        // Phase B + C: auto migrations -> write/dedup + strict CSP + 302
        phaseBC = await startLocalBuildPreviewWorker({
          buildId: "bld-ci-atlas-bc",
          storefrontId: "sf-ci-atlas",
          themeId: "thm-ci-atlas",
          artifactPrefix: "builds/ci-atlas",
          plan: planned.plan,
          workerConfig: buildPreviewWorkerConfig(wranglerDeployConfig(planned.plan), detected.metadata.siteBindings, {
            migrationsDir: SITE_D1_MIGRATIONS_ARTIFACT_DIR,
          }),
          modules,
          assets,
          headersFile: composeStaticHeadersFile(planned.plan.staticHeaders),
          redirectsFile: planned.plan.staticRedirects,
          siteBindings: detected.metadata.siteBindings,
          siteD1Migrations: {
            binding: "PLAYBACK_DB",
            files: migrations.map((m) => toPreviewFile(m.path, m.content)),
          },
        });
        const home = await fetch(`${phaseBC.origin}/`);
        expect(home.headers.get("content-security-policy")).toBe("default-src 'self'; script-src 'self'");
        const r = await fetch(`${phaseBC.origin}/videos/removed/`, { redirect: "manual" });
        expect(r.status).toBe(302);
        expect(r.headers.get("location")).toBe("/removed-video/");

        const payload = JSON.stringify({ eventId: "evt-1", videoId: "clip-1" });
        expect(
          await (
            await fetch(`${phaseBC.origin}/api/plays`, {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: payload,
            })
          ).json(),
        ).toEqual({ accepted: true });
        expect(
          await (
            await fetch(`${phaseBC.origin}/api/plays`, {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: payload,
            })
          ).json(),
        ).toEqual({ accepted: false, reason: "duplicate" });

        // Cross-storefront binding isolation for Analytics Engine
        const store = new FakeSiteBindingStore();
        const selfRaw = serializeMorphSelfResources(
          deriveMorphSelfResources({
            name: "morph",
            d1_databases: [{ database_id: "43d5c881-bd19-4020-92cc-3945d8b5cb39", database_name: "morph-d1-global" }],
            analytics_engine_datasets: [{ binding: "INTERNAL", dataset: "morph-ae-self" }],
          }),
        );
        const deps = {
          store,
          cloudflare: null,
          selfResources: selfRaw,
          now: () => "2026-12-28T00:00:00.000Z",
          newId: (() => {
            let n = 0;
            return () => `ae-${++n}`;
          })(),
        };
        const a = await resolveSiteBindings(
          { storefrontId: "site-one", environment: "publish", declaration: { bindings: [{ name: "LOG", type: "analytics_engine" }] }, provision: true },
          deps,
        );
        const b = await resolveSiteBindings(
          { storefrontId: "site-two", environment: "publish", declaration: { bindings: [{ name: "LOG", type: "analytics_engine" }] }, provision: true },
          deps,
        );
        expect(a.ok && b.ok).toBe(true);
        if (!a.ok || !b.ok) return;
        expect((a.bindings[0] as { dataset: string }).dataset).not.toBe(
          (b.bindings[0] as { dataset: string }).dataset,
        );
      } finally {
        await phaseA?.dispose().catch(() => undefined);
        await phaseBC?.dispose().catch(() => undefined);
        await rm(workDir, { recursive: true, force: true });
      }
    },
  );
});
