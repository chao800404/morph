// @vitest-environment node
import { execFile } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { cp, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { homedir, tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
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
  readMorphSelfResources,
  serializeMorphSelfResources,
} from "../site-bindings/morph-self-resources";
import { resolveSiteBindings } from "../site-bindings/site-binding-resolver";
import { FakeSiteBindingStore } from "../site-bindings/site-binding.test-support";
import {
  planThemeWorkerDeployment,
} from "../service/theme-worker-deployment-plan";
import { wranglerDeployConfig } from "../service/sandbox-wrangler-theme-worker-deployer";
import {
  startLocalBuildPreviewWorker,
  type LocalBuildPreviewWorker,
} from "../service/build-preview/local-build-preview-worker";
import type { BuildPreviewArtifactFile } from "../service/build-preview/build-preview-artifact";
import { StorefrontProductionService } from "../service/storefront-production.service";
import { NATIVE_ASTRO_COMPILER_ID } from "./astro-native-build";
import {
  collectPagesFunctionsArtifact,
  detectPagesFunctionsProject,
} from "./pages-functions";
import { composeStaticHeadersFile } from "./pages-routing-config";
import { classify } from "../source-import";
import {
  derivePagesAccessHandoffKey,
  MORPH_ACCESS_HANDOFF_KEY_VAR,
  MORPH_ACCESS_PROOF_HEADER,
  type CloudflareAccessPolicy,
} from "../pages-access-guard";
import { astroWranglerSiteBindings } from "./astro-native-build";
import { themeTextFilePathSchema } from "@/lib/validations/storefront-theme-file";

const execFileAsync = promisify(execFile);

const COCKTAIL_SRC = join(
  homedir(),
  "morph-local-audit-705/four713/author/cocktail.glass/work",
);
const ATLAS_SRC = join(
  homedir(),
  "morph-local-audit-705/four713/author/professional-sports-injury-atlas/work",
);

const HAS_BOTH_SITES = existsSync(COCKTAIL_SRC) && existsSync(ATLAS_SRC);

function resolveWranglerJs(): string {
  const req = createRequire(import.meta.url);
  return join(dirname(req.resolve("wrangler/package.json")), "bin/wrangler.js");
}

function collectFilesRecursive(
  root: string,
  relPrefix = "",
  filter: (relPath: string) => boolean = () => true,
): Array<{ path: string; absPath: string }> {
  const out: Array<{ path: string; absPath: string }> = [];
  if (!existsSync(root)) return out;
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
    const abs = join(root, entry.name);
    if (entry.isDirectory()) {
      out.push(...collectFilesRecursive(abs, rel, filter));
    } else if (filter(rel)) {
      out.push({ path: rel, absPath: abs });
    }
  }
  return out;
}

function findFirstAsset(dir: string, ext: string): string | null {
  for (const item of collectFilesRecursive(dir)) {
    if (item.path.endsWith(ext)) return `/${item.path}`;
  }
  return null;
}

function toPreviewFile(
  path: string,
  content: string | Uint8Array,
): BuildPreviewArtifactFile {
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
  const lower = path.toLowerCase();
  if (lower.endsWith(".html")) return "text/html; charset=utf-8";
  if (lower.endsWith(".js") || lower.endsWith(".mjs")) return "application/javascript";
  if (lower.endsWith(".css")) return "text/css";
  if (lower.endsWith(".svg")) return "image/svg+xml";
  if (lower.endsWith(".json")) return "application/json";
  if (lower.endsWith(".woff2")) return "font/woff2";
  if (lower.endsWith(".png")) return "image/png";
  if (lower.endsWith(".jpg") || lower.endsWith(".jpeg")) return "image/jpeg";
  if (lower.endsWith(".webp")) return "image/webp";
  if (lower.endsWith(".ico")) return "image/x-icon";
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

function extractAtlasPublicHeaders(workDir: string): string {
  const src = readFileSync(join(workDir, "src/lib/ui/public-security-policy.ts"), "utf8");
  const cspMatch = src.match(/export const PUBLIC_CSP = \[([\s\S]*?)\]\.join\("; "\);/);
  const headersMatch = src.match(/export const PUBLIC_HEADERS = `([\s\S]*?)`;/);
  if (!cspMatch || !headersMatch) throw new Error("Could not parse Atlas PUBLIC_HEADERS");
  const cspParts = [...cspMatch[1]!.matchAll(/"([^"]+)"/g)].map((m) => m[1]!);
  return headersMatch[1]!.replace("${PUBLIC_CSP}", cspParts.join("; "));
}

function extractAtlasRedirects(workDir: string): {
  removedSlugs: string[];
  astroRetired: string[];
  content: string;
} {
  const curation = JSON.parse(
    readFileSync(join(workDir, "src/data/videos/curation.v1.json"), "utf8"),
  ) as { removedSlugs: string[] };
  const checkArtifactSrc = readFileSync(
    join(workDir, "scripts/public-launch/check-artifact.ts"),
    "utf8",
  );
  const astroRetired = [
    ...checkArtifactSrc.matchAll(/"(\/_astro\/[^"]+\s+\/removed-video\/\s+302)"/g),
  ].map((m) => m[1]!);
  const lines = [
    ...curation.removedSlugs.flatMap((slug) =>
      ["", "/", "/index.html"].map((suffix) => `/videos/${slug}${suffix} /removed-video/ 302`),
    ),
    ...astroRetired,
  ];
  return { removedSlugs: curation.removedSlugs, astroRetired, content: `${lines.join("\n")}\n` };
}

describe.skipIf(!HAS_BOTH_SITES)("Pages Functions native Wrangler parity (Cocktail.glass & Atlas)", () => {
  it(
    "matches native Wrangler across all 8 dimensions on unmodified Cocktail.glass",
    { timeout: 120_000 },
    async () => {
      const workDir = await mkdtemp(join(tmpdir(), "morph-pf-cocktail-"));
      let worker: LocalBuildPreviewWorker | null = null;
      try {
        await cp(COCKTAIL_SRC, workDir, {
          recursive: true,
          filter: (src) => {
            const rel = relative(COCKTAIL_SRC, src);
            if (!rel) return true;
            const top = rel.split("/")[0];
            return top !== ".wrangler" && top !== "node_modules";
          },
        });

        const textFiles = collectFilesRecursive(workDir, "", (rel) => {
          if (rel.startsWith("dist/") || rel.startsWith(".wrangler/") || rel.startsWith("node_modules/")) {
            return false;
          }
          return (
            rel === "wrangler.toml" ||
            rel === "public/_routes.json" ||
            rel === "public/_headers" ||
            rel === "public/_redirects" ||
            rel.startsWith("functions/")
          );
        }).map((entry) => ({
          path: entry.path,
          content: readFileSync(entry.absPath, "utf8"),
        }));

        const detected = detectPagesFunctionsProject(textFiles);
        expect(detected.kind).toBe("pages-functions");
        if (detected.kind !== "pages-functions") return;

        // Owner IDs & dataset names are stripped; secrets detected via AST.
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
        expect(detected.metadata.detectedRuntimeSecrets).toEqual(
          expect.arrayContaining(["CF_ACCOUNT_ID", "CF_ANALYTICS_TOKEN", "TURNSTILE_SECRET_KEY"]),
        );

        // Compile unmodified functions/ with official Wrangler.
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
        // Include a representative subset of real built dist/ files (keeping test fast while testing real assets, SVG, HTML, 404).
        const distRoot = join(workDir, "dist");
        const astroSub = findFirstAsset(join(distRoot, "_astro"), ".js");
        const firstAstroJs = astroSub ? `/_astro${astroSub}` : findFirstAsset(distRoot, ".js");
        const includeDist = new Set<string>([
          "index.html",
          "404.html",
          "negroni/index.html",
          "favicon.svg",
          "_routes.json",
          "_headers",
          "_redirects",
          ...(firstAstroJs ? [firstAstroJs.slice(1)] : []),
        ]);
        for (const rel of includeDist) {
          const abs = join(distRoot, rel);
          if (existsSync(abs) && statSync(abs).isFile()) {
            outputs.set(`dist/${rel}`, readFileSync(abs));
          }
        }

        const artifact = await collectPagesFunctionsArtifact(outputs, detected.metadata, textFiles);
        expect(artifact.metadata?.notFoundHandling).toBe("404-page");
        expect(artifact.metadata?.staticRedirects).not.toContain("/* /404.html 404");
        // Live Preview binding resolution works directly from unmodified wrangler.toml
        expect(astroWranglerSiteBindings(textFiles)?.bindings).toEqual([
          { name: "PHOTOS", type: "r2" },
          { name: "AGENT_LOG", type: "analytics_engine" },
          { name: "MCP_LOG", type: "analytics_engine" },
        ]);
        // Code Mode / editor schema accepts the 3 Pages public text config paths
        for (const p of ["public/_routes.json", "public/_headers", "public/_redirects"]) {
          expect(themeTextFilePathSchema.safeParse(p).success, p).toBe(true);
        }
        const emittedWrangler = JSON.parse(
          Buffer.from(
            await (artifact.files.get("runtime/server/wrangler.json")!.read()),
          ).toString("utf8"),
        ) as Record<string, unknown>;
        expect(emittedWrangler.r2_buckets).toBeUndefined();
        expect(emittedWrangler.analytics_engine_datasets).toBeUndefined();

        const manifestFiles = [];
        for (const [relPath, file] of artifact.files) {
          manifestFiles.push({
            path: relPath,
            contentType: contentTypeFor(relPath),
            sizeBytes: file.size,
            sha256: file.sha256,
          });
        }
        const manifest: CanonicalThemeBuildManifest = {
          buildId: "bld-cocktail-parity",
          storefrontId: "sf-cocktail-0001",
          themeId: "thm-cocktail-0001",
          sourceRevisionId: "rev-1",
          revisionNumber: 1,
          inputHash: "sha256:cocktail",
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
            notFoundHandling: artifact.metadata!.notFoundHandling as "404-page",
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

        const planned = planThemeWorkerDeployment({
          target: "build-preview",
          storefrontId: "sf-cocktail-0001",
          manifest,
          workerConfig: emittedWrangler,
        });
        expect(planned.success, planned.success ? "" : planned.message).toBe(true);
        if (!planned.success) return;

        const modules: BuildPreviewArtifactFile[] = [];
        for (const mod of planned.plan.modules) {
          const file = artifact.files.get(mod.artifactPath)!;
          modules.push(toPreviewFile(mod.modulePath, await file.read()));
        }
        const assets: BuildPreviewArtifactFile[] = [];
        for (const asset of planned.plan.assets) {
          const file = artifact.files.get(asset.artifactPath)!;
          assets.push(toPreviewFile(asset.servedPath, await file.read()));
        }

        const previewConfig = buildPreviewWorkerConfig(
          wranglerDeployConfig(planned.plan),
          detected.metadata.siteBindings,
        );
        // Verify local stand-in names only (never owner's bucket or datasets).
        expect(JSON.stringify(previewConfig)).not.toContain("cocktail-photos");
        expect(JSON.stringify(previewConfig)).not.toContain("cg_agent_log");
        expect(JSON.stringify(previewConfig)).not.toContain("cg_mcp_log");

        worker = await startLocalBuildPreviewWorker({
          buildId: "bld-cocktail-parity",
          storefrontId: "sf-cocktail-0001",
          themeId: "thm-cocktail-0001",
          artifactPrefix: "builds/cocktail",
          plan: planned.plan,
          workerConfig: previewConfig,
          modules,
          assets,
          headersFile: composeStaticHeadersFile(planned.plan.staticHeaders),
          redirectsFile: planned.plan.staticRedirects,
          siteBindings: detected.metadata.siteBindings,
          siteD1Migrations: null,
        });

        const base = worker.origin;

        // 1. Middleware Accept: text/markdown negotiation (GPTBot hits AGENT_LOG writeDataPoint)
        const mdHome = await fetch(`${base}/`, {
          headers: { Accept: "text/markdown", "User-Agent": "GPTBot/1.0" },
        });
        expect(mdHome.status).toBe(200);
        expect(mdHome.headers.get("content-type")).toContain("text/markdown");
        expect(mdHome.headers.get("vary")).toContain("Accept");
        expect(mdHome.headers.get("x-frame-options")).toBeNull(); // _headers does NOT apply to Functions
        const mdText = await mdHome.text();
        expect(mdText).toContain("# Cocktail Glass");

        const mdNegroni = await fetch(`${base}/negroni/`, {
          headers: { Accept: "text/markdown" },
        });
        expect(mdNegroni.status).toBe(200);
        expect(await mdNegroni.text()).toContain("# Negroni");

        // HTML passthrough
        const htmlHome = await fetch(`${base}/`, {
          headers: { Accept: "text/html" },
        });
        expect(htmlHome.status).toBe(200);
        expect(htmlHome.headers.get("content-type")).toContain("text/html");
        expect(htmlHome.headers.get("x-frame-options")).toBe("DENY");

        // 2. _routes.json exclusions + SVG isolation invariant preserved last
        const svgRes = await fetch(`${base}/favicon.svg`, {
          headers: { Accept: "text/markdown" },
        });
        expect(svgRes.status).toBe(200);
        expect(svgRes.headers.get("content-type")).toContain("image/svg+xml");
        expect(svgRes.headers.get("content-security-policy")).toContain("sandbox");
        expect(svgRes.headers.get("x-content-type-options")).toBe("nosniff");
        expect(svgRes.headers.get("x-frame-options")).toBe("DENY");

        if (firstAstroJs) {
          const astroAsset = await fetch(`${base}${firstAstroJs}`, {
            headers: { Accept: "text/markdown" },
          });
          expect(astroAsset.status).toBe(200);
          expect(astroAsset.headers.get("cache-control")).toContain("immutable");
        }

        // 3. _redirects (301 slug redirects + /* /404.html 404)
        for (const [from, to] of [
          ["/greenpoint-cocktail/", "/greenpoint/"],
          ["/airmail/", "/air-mail/"],
          ["/chrysanthemum-classic/", "/chrysanthemum/"],
        ]) {
          const redir = await fetch(`${base}${from}`, { redirect: "manual" });
          expect(redir.status, `${from} status`).toBe(301);
          expect(redir.headers.get("location"), `${from} location`).toBe(to);
        }
        const real404Text = readFileSync(join(distRoot, "404.html"), "utf8");
        const real404Title = /<title>([^<]+)<\/title>/i.exec(real404Text)?.[1] ?? "404";
        const missing = await fetch(`${base}/does-not-exist-xyz/`, { redirect: "manual" });
        expect(missing.status).toBe(404);
        expect(await missing.text()).toContain(real404Title);

        // 4. Function endpoints (health, webmcp-usage POST 204 & GET 404, mcp)
        const health = await fetch(`${base}/health`);
        expect(health.status).toBe(200);
        expect(health.headers.get("x-frame-options")).toBeNull();

        const webmcpPost = await fetch(`${base}/api/webmcp-usage`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ tool: "search_cocktails", ok: true }),
        });
        expect(webmcpPost.status).toBe(204);

        const webmcpGet = await fetch(`${base}/api/webmcp-usage`, { redirect: "manual" });
        expect(webmcpGet.status).toBe(404);
        expect(await webmcpGet.text()).toContain(real404Title);

        const mcp = await fetch(`${base}/mcp`, {
          method: "POST",
          headers: { "content-type": "application/json", Accept: "application/json, text/event-stream" },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
        });
        expect(mcp.status).toBe(200);

        // 5. R2 + Turnstile fail-closed (no bypass)
        const badSlug = new FormData();
        badSlug.set("slug", "not-a-cocktail");
        expect((await fetch(`${base}/api/photos`, { method: "POST", body: badSlug })).status).toBe(400);

        const noToken = new FormData();
        noToken.set("slug", "negroni");
        expect((await fetch(`${base}/api/photos`, { method: "POST", body: noToken })).status).toBe(400);

        // 6. Access fail-closed: direct Build Preview Worker invocation blocks /admin/stats
        // with 403 even if a caller attempts to spoof static or proof headers!
        const adminBlocked = await fetch(`${base}/admin/stats`);
        expect(adminBlocked.status).toBe(403);
        expect(await adminBlocked.text()).toContain("ACCESS_POLICY_REQUIRED");
        const spoofedDirect = await fetch(`${base}/admin/stats`, {
          headers: {
            "x-morph-access-verified": "1",
            [MORPH_ACCESS_PROOF_HEADER]: "v1.9999999999999.forged",
          },
        });
        expect(spoofedDirect.status).toBe(403);

        // 7. StorefrontProductionService Access JWT verification + cryptographic HMAC handoff check
        expect(classify("public/_routes.json")).toBe("text");
        expect(classify("public/_headers")).toBe("text");
        expect(classify("public/_redirects")).toBe("text");
        expect(classify("public/_worker.js")).toBeNull();
        expect(classify("public/index.html")).toBeNull();
        expect(classify("public/404.html")).toBeNull();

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
          teamDomain: "cocktail-test.cloudflareaccess.com",
          aud: "cocktail-aud",
          paths: ["/admin"],
          jwks: {
            keys: [
              {
                ...(await crypto.subtle.exportKey("jwk", pair.publicKey)),
                kid: "k1",
                alg: "RS256",
              },
            ],
          },
        };
        let reachedRuntime = false;
        let sawProofHeader = false;
        const masterSecret = "cocktail-parity-master-secret-0123456789";
        const prodPlanned = planThemeWorkerDeployment({
          target: "production",
          storefrontId: "sf-cocktail-0001",
          manifest,
          workerConfig: emittedWrangler,
          siteBindings: [
            { name: "PHOTOS", type: "r2", bucketName: "morph-site-cocktail-photos" },
            { name: "AGENT_LOG", type: "analytics_engine", dataset: "morph-site-cocktail-agent" },
            { name: "MCP_LOG", type: "analytics_engine", dataset: "morph-site-cocktail-mcp" },
          ],
          selfResources: serializeMorphSelfResources(
            deriveMorphSelfResources({
              name: "morph",
              d1_databases: [{ database_id: "43d5c881-bd19-4020-92cc-3945d8b5cb39", database_name: "morph-d1-global" }],
            }),
          ),
        });
        expect(prodPlanned.success, prodPlanned.success ? "" : prodPlanned.message).toBe(true);
        if (!prodPlanned.success) return;
        expect(prodPlanned.plan.accessGatedByCore).toBe(true);
        const prodDeployCfg = wranglerDeployConfig(prodPlanned.plan);
        expect((prodDeployCfg.vars as Record<string, unknown> | undefined)?.[MORPH_ACCESS_HANDOFF_KEY_VAR]).toBeUndefined();
        expect(prodDeployCfg.workers_dev).toBe(false);
        expect(prodDeployCfg.preview_urls).toBe(false);

        const derivedSubkey = await derivePagesAccessHandoffKey(
          masterSecret,
          "sf-cocktail-0001",
          "bld-cocktail-parity",
        );
        const prodDir = await mkdtemp(join(tmpdir(), "morph-pf-cocktail-prod-"));
        let prodWorker: Awaited<ReturnType<typeof unstable_startWorker>> | null = null;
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
          await writeFile(join(cDir, "_headers"), composeStaticHeadersFile(prodPlanned.plan.staticHeaders));
          if (prodPlanned.plan.staticRedirects) {
            await writeFile(join(cDir, "_redirects"), prodPlanned.plan.staticRedirects);
          }
          await writeFile(
            join(sDir, "wrangler.json"),
            JSON.stringify(buildPreviewWorkerConfig(prodDeployCfg, detected.metadata.siteBindings), null, 2),
          );
          await writeFile(join(sDir, ".dev.vars"), `${MORPH_ACCESS_HANDOFF_KEY_VAR}=${derivedSubkey}\n`);

          prodWorker = await unstable_startWorker({
            config: join(sDir, "wrangler.json"),
            dev: { server: { hostname: "127.0.0.1", port: 0 }, inspector: false, logLevel: "error" },
          } as Parameters<typeof unstable_startWorker>[0]);
          await prodWorker.ready;
          const prodBase = new URL(await prodWorker.url).origin;

          // Direct call to prod Worker without valid HMAC proof MUST fail closed 403!
          expect((await fetch(`${prodBase}/admin/stats`)).status).toBe(403);
          expect((await fetch(`${prodBase}/%2561dmin/stats`)).status).toBe(403);

          const service = new StorefrontProductionService({
            renderContextSecret: masterSecret,
            runtime: {
              kind: "local-direct",
              async handle({ request }) {
                reachedRuntime = true;
                sawProofHeader = request.headers.has(MORPH_ACCESS_PROOF_HEADER);
                const forwardUrl = new URL(request.url);
                const targetUrl = `${prodBase}${forwardUrl.pathname}${forwardUrl.search}`;
                const res = await fetch(targetUrl, {
                  method: request.method,
                  headers: request.headers,
                  redirect: "manual",
                });
                return { success: true, response: res };
              },
            },
            accessPolicyResolver: () => policy,
            resolverDeps: {
              domainDal: {
                findServingHost: async () => ({
                  domain: {
                    id: "dom-1",
                    storefrontId: "sf-cocktail-0001",
                    hostname: "cocktail.example",
                    status: "active",
                  },
                  storefront: {
                    id: "sf-cocktail-0001",
                    status: "published",
                    domain: "cocktail.example",
                  },
                  release: {
                    id: "rel-1",
                    themeId: "thm-cocktail-0001",
                    sourceRevisionId: "rev-1",
                    themeBuildId: "bld-cocktail-parity",
                    contentPublicationId: "pub-1",
                  },
                  build: {
                    id: "bld-cocktail-parity",
                    storefrontId: "sf-cocktail-0001",
                    themeId: "thm-cocktail-0001",
                    status: "succeeded",
                    artifactPrefix: "builds/cocktail",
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
          // Missing JWT with spoofed header is still rejected before reaching runtime!
          const noJwtRes = await service.handleRequest(
            new Request("https://cocktail.example/admin/stats", {
              headers: { [MORPH_ACCESS_PROOF_HEADER]: "v1.9999999999999.forged" },
            }),
          );
          expect(noJwtRes.status).toBe(401);
          expect(reachedRuntime).toBe(false);

          const nowSec = Math.floor(Date.now() / 1000);
          const goodJwt = await signRs256Jwt(pair.privateKey, "k1", {
            iss: "https://cocktail-test.cloudflareaccess.com",
            aud: ["cocktail-aud"],
            exp: nowSec + 300,
            nbf: nowSec - 10,
          });
          const okRes = await service.handleRequest(
            new Request("https://cocktail.example/admin/stats", {
              headers: { "Cf-Access-Jwt-Assertion": goodJwt },
            }),
          );
          // Reaches Cocktail.glass's real /admin/stats handler, which fails closed
          // with 500 Missing CF_ACCOUNT_ID or CF_ANALYTICS_TOKEN env vars (zero secret leak!).
          expect(reachedRuntime).toBe(true);
          expect(sawProofHeader).toBe(true);
          expect(okRes.status).toBe(500);
          expect(await okRes.text()).toContain("Missing CF_ACCOUNT_ID or CF_ANALYTICS_TOKEN env vars.");
        } finally {
          await prodWorker?.dispose().catch(() => undefined);
          await rm(prodDir, { recursive: true, force: true });
        }
      } finally {
        await worker?.dispose().catch(() => undefined);
        await rm(workDir, { recursive: true, force: true });
      }
    },
  );

  it(
    "matches native Wrangler (3 phases: empty 503 -> auto migrations -> write/dedup + guards + redirects + strict CSP) on unmodified Atlas Functions & migrations",
    { timeout: 120_000 },
    async () => {
      const workDir = await mkdtemp(join(tmpdir(), "morph-pf-atlas-"));
      let phaseAWorker: LocalBuildPreviewWorker | null = null;
      let phaseBCWorker: LocalBuildPreviewWorker | null = null;
      try {
        await cp(ATLAS_SRC, workDir, {
          recursive: true,
          filter: (src) => {
            const rel = relative(ATLAS_SRC, src);
            if (!rel) return true;
            const top = rel.split("/")[0];
            return top !== ".wrangler" && top !== "node_modules" && top !== "dist";
          },
        });

        const textFiles = collectFilesRecursive(workDir, "", (rel) => {
          return (
            rel === "wrangler.jsonc" ||
            rel === "public/_routes.json" ||
            rel.startsWith("functions/") ||
            rel.startsWith("migrations/")
          );
        }).map((entry) => ({
          path: entry.path,
          content: readFileSync(entry.absPath, "utf8"),
        }));

        const detected = detectPagesFunctionsProject(textFiles);
        expect(detected.kind).toBe("pages-functions");
        if (detected.kind !== "pages-functions") return;

        // env.preview & env.production normalized; owner D1 UUIDs stripped.
        expect(detected.metadata.siteBindings.bindings).toEqual([
          { name: "PLAYBACK_DB", type: "d1", migrationsDir: null },
        ]);
        expect(detected.warnings.some((w) => w.code === "NATIVE_WRANGLER_ENVIRONMENT")).toBe(true);

        // Compile unmodified Atlas functions/ with official Wrangler.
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

        // Build minimal static probes + verbatim post-build _headers / _redirects from Atlas sources
        // (Atlas's full `astro build` requires its git worktree Decision-18 receipt, documented in GAP-REPORT.md §3.5).
        const atlasHeaders = extractAtlasPublicHeaders(workDir);
        const atlasRedirects = extractAtlasRedirects(workDir);
        const distDir = join(workDir, "dist");
        await mkdir(join(distDir, "_astro"), { recursive: true });
        await writeFile(join(distDir, "index.html"), "<!doctype html><html><body>atlas-home</body></html>");
        await writeFile(join(distDir, "404.html"), "<!doctype html><html><body>atlas-404</body></html>");
        await mkdir(join(distDir, "removed-video"), { recursive: true });
        await writeFile(join(distDir, "removed-video/index.html"), "<!doctype html><html><body>removed</body></html>");
        await writeFile(join(distDir, "_astro/app.js"), "console.log('atlas');");
        await writeFile(join(distDir, "version.json"), '{"schemaVersion":1}');
        await writeFile(join(distDir, "preferences-init.js"), "/* init */");
        await writeFile(join(distDir, "_routes.json"), readFileSync(join(workDir, "public/_routes.json"), "utf8"));
        await writeFile(join(distDir, "_headers"), atlasHeaders);
        await writeFile(join(distDir, "_redirects"), atlasRedirects.content);

        const outputs = new Map<string, Uint8Array>();
        for (const f of collectFilesRecursive(join(workDir, ".morph"))) {
          outputs.set(`.morph/${f.path}`, readFileSync(f.absPath));
        }
        for (const f of collectFilesRecursive(distDir)) {
          outputs.set(`dist/${f.path}`, readFileSync(f.absPath));
        }

        const artifact = await collectPagesFunctionsArtifact(outputs, detected.metadata, textFiles);
        expect(artifact.metadata?.notFoundHandling).toBeUndefined();
        // Live Preview binding resolution works directly from unmodified wrangler.jsonc (env.preview & env.production normalized)
        expect(astroWranglerSiteBindings(textFiles)?.bindings).toEqual([
          { name: "PLAYBACK_DB", type: "d1", migrationsDir: null },
        ]);
        // Code Mode / editor schema accepts the Pages public text config paths
        for (const p of ["public/_routes.json", "public/_headers", "public/_redirects"]) {
          expect(themeTextFilePathSchema.safeParse(p).success, p).toBe(true);
        }
        const emittedWrangler = JSON.parse(
          Buffer.from(await artifact.files.get("runtime/server/wrangler.json")!.read()).toString("utf8"),
        ) as Record<string, unknown>;
        expect(emittedWrangler.d1_databases).toBeUndefined();

        const migrationFiles = await siteMigrationArtifactFiles(detected.metadata.siteBindings, textFiles);
        expect(migrationFiles.map((m) => m.path)).toEqual([
          `${SITE_D1_MIGRATIONS_ARTIFACT_DIR}/0001_play_events.sql`,
          `${SITE_D1_MIGRATIONS_ARTIFACT_DIR}/0002_contribution_limits.sql`,
          `${SITE_D1_MIGRATIONS_ARTIFACT_DIR}/0003_play_guards.sql`,
        ]);

        const manifestFiles = [...artifact.files.entries()].map(([relPath, file]) => ({
          path: relPath,
          contentType: contentTypeFor(relPath),
          sizeBytes: file.size,
          sha256: file.sha256,
        }));
        const manifest: CanonicalThemeBuildManifest = {
          buildId: "bld-atlas-parity",
          storefrontId: "sf-atlas-0001",
          themeId: "thm-atlas-0001",
          sourceRevisionId: "rev-1",
          revisionNumber: 1,
          inputHash: "sha256:atlas",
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
          storefrontId: "sf-atlas-0001",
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

        // Phase A: empty D1 (no migrations) -> fail closed 503
        phaseAWorker = await startLocalBuildPreviewWorker({
          buildId: "bld-atlas-phase-a",
          storefrontId: "sf-atlas-0001",
          themeId: "thm-atlas-0001",
          artifactPrefix: "builds/atlas",
          plan: planned.plan,
          workerConfig: buildPreviewWorkerConfig(wranglerDeployConfig(planned.plan), detected.metadata.siteBindings),
          modules,
          assets,
          headersFile: composeStaticHeadersFile(planned.plan.staticHeaders),
          redirectsFile: planned.plan.staticRedirects,
          siteBindings: detected.metadata.siteBindings,
          siteD1Migrations: null,
        });
        expect((await fetch(`${phaseAWorker.origin}/api/popular`)).status).toBe(503);
        // Pick an allowlisted clip dynamically from Atlas's own curation.v1.json.
        const curation = JSON.parse(
          readFileSync(join(workDir, "src/data/videos/curation.v1.json"), "utf8"),
        ) as { removedSlugs: string[]; clips: Array<{ slug: string; videoId?: string }> };
        const validClip = curation.clips.find(
          (c) => !curation.removedSlugs.includes(c.slug) && c.videoId,
        );
        expect(validClip?.videoId).toBeTruthy();
        const validPlayBody = JSON.stringify({
          eventId: crypto.randomUUID(),
          videoId: validClip!.videoId,
        });
        const phaseAPlay = await fetch(`${phaseAWorker.origin}/api/plays`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Origin: phaseAWorker.origin,
            "Sec-Fetch-Site": "same-origin",
            "CF-Connecting-IP": "203.0.113.10",
          },
          body: validPlayBody,
        });
        expect(phaseAPlay.status).toBe(503);
        await phaseAWorker.dispose();
        phaseAWorker = null;

        // Phase B + C: auto D1 migrations -> write/dedup + guards + strict headers + redirects
        phaseBCWorker = await startLocalBuildPreviewWorker({
          buildId: "bld-atlas-phase-bc",
          storefrontId: "sf-atlas-0001",
          themeId: "thm-atlas-0001",
          artifactPrefix: "builds/atlas",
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
            files: migrationFiles.map((m) => toPreviewFile(m.path, m.content)),
          },
        });

        const base = phaseBCWorker.origin;
        const popular = await fetch(`${base}/api/popular`);
        expect(popular.status).toBe(200);
        expect(popular.headers.get("referrer-policy")).toBe("no-referrer");

        // Security guards fail closed
        expect((await fetch(`${base}/api/plays`)).status).toBe(405);
        expect(
          (
            await fetch(`${base}/api/plays`, {
              method: "POST",
              headers: { "Content-Type": "application/json", Origin: "https://evil.example", "Sec-Fetch-Site": "cross-site" },
              body: validPlayBody,
            })
          ).status,
        ).toBe(403);
        expect(
          (
            await fetch(`${base}/api/plays`, {
              method: "POST",
              headers: { "Content-Type": "text/plain", Origin: base, "Sec-Fetch-Site": "same-origin" },
              body: validPlayBody,
            })
          ).status,
        ).toBe(415);
        expect(
          (
            await fetch(`${base}/api/plays`, {
              method: "POST",
              headers: { "Content-Type": "application/json", Origin: base, "Sec-Fetch-Site": "same-origin", DNT: "1" },
              body: validPlayBody,
            })
          ).status,
        ).toBe(200);

        // Strict static _headers CSP (NO 'unsafe-inline' in script-src)
        const home = await fetch(`${base}/`);
        expect(home.status).toBe(200);
        const csp = home.headers.get("content-security-policy") ?? "";
        expect(csp).toContain("script-src");
        expect(csp).not.toMatch(/script-src[^;]*'unsafe-inline'/);

        const ver = await fetch(`${base}/version.json`);
        expect(ver.headers.get("cache-control")).toContain("no-store");

        // All removed video 302 redirects + retired _astro JPG redirect
        for (const slug of atlasRedirects.removedSlugs) {
          const r = await fetch(`${base}/videos/${slug}/`, { redirect: "manual" });
          expect(r.status, slug).toBe(302);
          expect(r.headers.get("location"), slug).toBe("/removed-video/");
        }
        for (const rule of atlasRedirects.astroRetired) {
          const from = rule.split(/\s+/)[0]!;
          const r = await fetch(`${base}${from}`, { redirect: "manual" });
          expect(r.status, from).toBe(302);
          expect(r.headers.get("location"), from).toBe("/removed-video/");
        }

        // Write + duplicate round-trip against real local D1 tables
        const play1 = await fetch(`${base}/api/plays`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Origin: base,
            "Sec-Fetch-Site": "same-origin",
            "CF-Connecting-IP": "203.0.113.10",
          },
          body: validPlayBody,
        });
        expect(play1.status).toBe(200);
        const play1Json = (await play1.json()) as { accepted: boolean };
        expect(play1Json.accepted).toBe(true);

        const playDup = await fetch(`${base}/api/plays`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Origin: base,
            "Sec-Fetch-Site": "same-origin",
            "CF-Connecting-IP": "203.0.113.10",
          },
          body: validPlayBody,
        });
        expect(playDup.status).toBe(200);
        expect((await playDup.json()) as { accepted: boolean; reason?: string }).toMatchObject({
          accepted: false,
          reason: "duplicate",
        });
      } finally {
        await phaseAWorker?.dispose().catch(() => undefined);
        await phaseBCWorker?.dispose().catch(() => undefined);
        await rm(workDir, { recursive: true, force: true });
      }
    },
  );

  it("isolates Analytics Engine, D1, and R2 across storefronts and blocks Morph's own resources", async () => {
    const store = new FakeSiteBindingStore();
    const selfRaw = serializeMorphSelfResources(
      deriveMorphSelfResources({
        name: "morph",
        d1_databases: [{ database_id: "43d5c881-bd19-4020-92cc-3945d8b5cb39", database_name: "morph-d1-global" }],
        r2_buckets: [{ bucket_name: "morph-r2-global" }],
        analytics_engine_datasets: [{ binding: "MORPH_AE", dataset: "morph-internal-ae" }],
      }),
    );
    const parsedSelf = readMorphSelfResources(selfRaw);
    expect(parsedSelf.ok).toBe(true);
    if (!parsedSelf.ok) return;
    expect(parsedSelf.resources.analyticsEngineDatasets).toContain("morph-internal-ae");

    const deps = {
      store,
      cloudflare: null,
      selfResources: selfRaw,
      now: () => "2026-12-28T00:00:00.000Z",
      newId: (() => {
        let i = 0;
        return () => `id-${++i}`;
      })(),
    };

    const sf1 = await resolveSiteBindings(
      {
        storefrontId: "storefront-alpha",
        environment: "publish",
        declaration: { bindings: [{ name: "AGENT_LOG", type: "analytics_engine" }] },
        provision: true,
      },
      deps,
    );
    const sf2 = await resolveSiteBindings(
      {
        storefrontId: "storefront-bravo",
        environment: "publish",
        declaration: { bindings: [{ name: "AGENT_LOG", type: "analytics_engine" }] },
        provision: true,
      },
      deps,
    );
    expect(sf1.ok && sf2.ok).toBe(true);
    if (!sf1.ok || !sf2.ok) return;
    const ds1 = (sf1.bindings[0] as { dataset: string }).dataset;
    const ds2 = (sf2.bindings[0] as { dataset: string }).dataset;
    expect(ds1).not.toBe(ds2);
    expect(ds1).toContain("morph-site-");
    expect(ds2).toContain("morph-site-");

    // Attempting to map a storefront binding to Morph's own Analytics Engine dataset is denied!
    await store.insert({
      id: "evil-ae",
      storefrontId: "storefront-evil",
      environment: "publish",
      bindingName: "AGENT_LOG",
      type: "analytics_engine",
      resourceId: "morph-internal-ae",
      resourceName: "morph-internal-ae",
      createdByMorph: false,
      createdBy: "admin",
      createdAt: "2026-12-28T00:00:00.000Z",
    });
    const denied = await resolveSiteBindings(
      {
        storefrontId: "storefront-evil",
        environment: "publish",
        declaration: { bindings: [{ name: "AGENT_LOG", type: "analytics_engine" }] },
        provision: false,
      },
      deps,
    );
    expect(denied).toMatchObject({ ok: false, code: "SITE_BINDING_DENIED" });
  });
});
