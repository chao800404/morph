// @vitest-environment node
import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { sandboxPackAware } from "@/lib/storefront/compiler/sandbox-file-sink.test-support";
import type { R2BucketLike } from "../compiler/cloudflare-r2-theme-build-artifact-store";
import type { CanonicalThemeBuildManifest } from "../compiler/theme-build-artifact-store.types";
import {
  derivePagesAccessHandoffKey,
  MORPH_ACCESS_HANDOFF_KEY_VAR,
  MORPH_ACCESS_PROOF_HEADER,
  signPagesAccessProof,
  verifyPagesAccessProof,
  wrapPagesWorkerWithAccessGuard,
  type CloudflareAccessPolicy,
  type PagesProtectedRoute,
} from "../pages-access-guard";
import type { SiteSecretSource } from "../site-bindings/site-secret-source";
import { planAstroPreviewWorkspace } from "../theme-framework/astro-preview-workspace";
import { NATIVE_ASTRO_COMPILER_ID } from "../theme-framework/astro-native-build";
import {
  CloudflareDirectUploadThemeWorkerDeployer,
  type DirectUploadActualBinding,
} from "./cloudflare-direct-upload-theme-worker-deployer";
import { validatingGetSandbox } from "./sandbox-id.test-support";
import {
  SandboxWranglerThemeWorkerDeployer,
  SITE_SECRETS_DIR_COMMAND,
  wranglerDeployConfig,
} from "./sandbox-wrangler-theme-worker-deployer";
import { StorefrontProductionService } from "./storefront-production.service";
import type { ThemeWorkerDeploymentRequest } from "./theme-worker-deployer.types";
import { planThemeWorkerDeployment } from "./theme-worker-deployment-plan";

const API_TOKEN = "cf_live_token_abcdef0123456789";
const ACCOUNT_ID = "0123456789abcdef0123456789abcdef";
const MASTER_SECRET = "morph-core-master-secret-do-not-leak-0123456789";
const STOREFRONT_ID = "sf_pages_lifecycle";
const THEME_ID = "th_pages_lifecycle";
const SCRIPT_NAME = "morph-theme-sf-pages-lifecycle";
const PROTECTED_ROUTES: readonly PagesProtectedRoute[] = [
  {
    path: "/admin/stats",
    sourceFile: "functions/admin/stats.js",
    reason: "unprotected-admin-function",
  },
];

function sha256Hex(value: Uint8Array | string): string {
  return createHash("sha256").update(value).digest("hex");
}

function makeBytes(value: string): Uint8Array<ArrayBuffer> {
  return new TextEncoder().encode(value) as Uint8Array<ArrayBuffer>;
}

function makeR2(objects: Record<string, string>) {
  const bucket = {
    get: vi.fn(async (key: string) => {
      const text =
        objects[key] ??
        (key.endsWith(".html") ? INDEX_BODY : ENTRY_BODY);
      const bytes = makeBytes(text);
      return {
        size: bytes.byteLength,
        body: new ReadableStream<Uint8Array>({
          start(controller) {
            if (bytes.byteLength > 0) controller.enqueue(bytes.slice());
            controller.close();
          },
        }),
        text: async () => text,
        arrayBuffer: async () => bytes.slice().buffer,
        checksums: { sha256: sha256Hex(bytes) },
      };
    }),
    head: vi.fn(async () => null),
    put: vi.fn(async (key: string) => ({ key, size: 0 })),
    delete: vi.fn(async () => {}),
  } as unknown as R2BucketLike;
  return bucket;
}

const ENTRY_BODY = "export default { fetch() { return new Response('ok'); } };";
const INDEX_BODY = "<!doctype html><h1>ok</h1>";

function makeRequest(args: {
  buildId: string;
  protected: boolean;
  withSiteSecret: boolean;
}): ThemeWorkerDeploymentRequest {
  const prefix = `storefronts/${STOREFRONT_ID}/themes/${THEME_ID}/builds/${args.buildId}`;
  const entryBytes = makeBytes(ENTRY_BODY);
  const indexBytes = makeBytes(INDEX_BODY);
  const manifest: CanonicalThemeBuildManifest = {
    buildId: args.buildId,
    storefrontId: STOREFRONT_ID,
    themeId: THEME_ID,
    sourceRevisionId: `rev-${args.buildId}`,
    revisionNumber: 1,
    inputHash: `in-${args.buildId}`,
    compilerId: NATIVE_ASTRO_COMPILER_ID,
    compilerVersion: "7.4.4",
    sourceEntry: "src/pages/index.astro",
    artifactEntry: "runtime/server/entry.mjs",
    filesCount: 2,
    totalSizeBytes: entryBytes.byteLength + indexBytes.byteLength,
    files: [
      {
        path: "runtime/server/entry.mjs",
        contentType: "application/javascript",
        sizeBytes: entryBytes.byteLength,
        sha256: sha256Hex(entryBytes),
      },
      {
        path: "runtime/client/index.html",
        contentType: "text/html",
        sizeBytes: indexBytes.byteLength,
        sha256: sha256Hex(indexBytes),
      },
    ],
    cssChunks: [],
    jsChunks: [],
    createdAt: "2026-12-28T00:00:00.000Z",
  };
  return {
    storefrontId: STOREFRONT_ID,
    releaseId: `rel_${args.buildId}`,
    themeBuildId: args.buildId,
    artifactPrefix: prefix,
    manifest,
    plan: {
      scriptName: SCRIPT_NAME,
      mainModule: "entry.mjs",
      compatibilityDate: "2026-03-27",
      compatibilityFlags: ["nodejs_compat"],
      assetsBinding: "ASSETS",
      modules: [
        {
          modulePath: "entry.mjs",
          artifactPath: "runtime/server/entry.mjs",
          contentType: "application/javascript",
        },
      ],
      assets: [
        {
          servedPath: "/index.html",
          artifactPath: "runtime/client/index.html",
          contentType: "text/html",
        },
      ],
      ...(args.protected ? { accessGatedByCore: true as const } : {}),
      ...(args.withSiteSecret
        ? { site: { bindings: [], secretNames: ["STRIPE_KEY"] } }
        : {}),
    },
  };
}

function makeSiteSecretsSource(values: Record<string, string>) {
  return (_storefrontId: string): SiteSecretSource => ({
    read: async (names) =>
      new Map(
        names
          .filter((name) => name in values)
          .map((name) => [name, { value: values[name]!, valueVersion: 1 }]),
      ),
  });
}

function b64url(input: Uint8Array | string): string {
  const bytes = typeof input === "string" ? makeBytes(input) : input;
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
      makeBytes(input),
    ),
  );
  return `${input}.${b64url(sig)}`;
}

/**
 * Stateful Sandbox Wrangler harness simulating Cloudflare's real secret
 * persistence: `wrangler deploy --secrets-file` merges/overwrites declared
 * secrets, `wrangler deploy` without `--secrets-file` keeps prior secrets,
 * `wrangler secret list --format json` prints live keys, and `wrangler secret
 * delete <name>` removes a single key.
 */
function createWranglerLifecycleHarness(initialSecrets: Record<string, string>) {
  const liveSecrets = new Map<string, string>(Object.entries(initialSecrets));
  const stripeValues: Record<string, string> = { STRIPE_KEY: "sk_live_customer_stripe_value" };
  let failDeploy: string | null = null;
  let failSecretList = false;
  let failSecretDelete = false;
  let dirSeq = 0;
  let lastRun: {
    writes: Map<string, string>;
    commands: string[];
    deployConfig: Record<string, unknown> | null;
    secretsDir: string | null;
    secretsFile: string | null;
  } = {
    writes: new Map(),
    commands: [],
    deployConfig: null,
    secretsDir: null,
    secretsFile: null,
  };

  const makeDeployer = (overrides: { accessHandoffSecret?: string } = {}) => {
    const writes = new Map<string, string>();
    const commands: string[] = [];
    let secretsDir: string | null = null;
    let secretsFile: string | null = null;
    lastRun = { writes, commands, deployConfig: null, secretsDir: null, secretsFile: null };

    const session = {
      mkdir: vi.fn(async () => {}),
      writeFile: vi.fn(async (path: string, content: unknown) => {
        const text = String(content);
        writes.set(path, text);
        if (path === "/workspace/deploy/server/wrangler.json") {
          lastRun.deployConfig = JSON.parse(text) as Record<string, unknown>;
        }
      }),
      readFile: vi.fn(),
      exec: vi.fn(async (command: string) => {
        commands.push(command);
        if (command === SITE_SECRETS_DIR_COMMAND) {
          dirSeq += 1;
          secretsDir = `/dev/shm/morph-site-secrets.Run${dirSeq}AbCd`;
          secretsFile = `${secretsDir}/secrets.json`;
          lastRun.secretsDir = secretsDir;
          lastRun.secretsFile = secretsFile;
          return { success: true, exitCode: 0, stdout: `${secretsDir}\n`, stderr: "" };
        }
        if (command.startsWith("chmod 600 ")) {
          return { success: true, exitCode: 0, stdout: "", stderr: "" };
        }
        if (command.startsWith("rm -rf ")) {
          for (const key of [...writes.keys()]) {
            if (secretsDir && key.startsWith(`${secretsDir}/`)) writes.delete(key);
          }
          return { success: true, exitCode: 0, stdout: "", stderr: "" };
        }
        if (/ deploy /.test(command)) {
          if (failDeploy) {
            return { success: false, exitCode: 1, stdout: "", stderr: failDeploy };
          }
          if (secretsFile && writes.has(secretsFile)) {
            const uploaded = JSON.parse(writes.get(secretsFile)!) as Record<string, string>;
            for (const [name, value] of Object.entries(uploaded)) {
              liveSecrets.set(name, value);
            }
          }
          return {
            success: true,
            exitCode: 0,
            stdout: "Current Version ID: 11112222-3333-4444-5555-666677778888",
            stderr: "",
          };
        }
        if (/ secret list /.test(command)) {
          if (failSecretList) {
            return { success: false, exitCode: 1, stdout: "", stderr: "api down" };
          }
          return {
            success: true,
            exitCode: 0,
            stdout: JSON.stringify(
              [...liveSecrets.keys()].map((name) => ({ name, type: "secret_text" })),
            ),
            stderr: "",
          };
        }
        const del = command.match(/ secret delete ([A-Za-z0-9_]+) /);
        if (del) {
          if (failSecretDelete) {
            return { success: false, exitCode: 1, stdout: "", stderr: "delete failed" };
          }
          liveSecrets.delete(del[1]!);
          return { success: true, exitCode: 0, stdout: "", stderr: "" };
        }
        return { success: true, exitCode: 0, stdout: "", stderr: "" };
      }),
      destroy: vi.fn(async () => {}),
    };

    return new SandboxWranglerThemeWorkerDeployer({
      sandboxProvider: { getSandbox: validatingGetSandbox(sandboxPackAware(session)) },
      r2Bucket: makeR2({}),
      credentials: { apiToken: API_TOKEN, accountId: ACCOUNT_ID },
      siteSecrets: makeSiteSecretsSource(stripeValues),
      accessHandoffSecret:
        "accessHandoffSecret" in overrides ? overrides.accessHandoffSecret : MASTER_SECRET,
    });
  };

  return {
    liveSecrets,
    makeDeployer,
    getLastRun: () => lastRun,
    setFailDeploy: (msg: string | null) => {
      failDeploy = msg;
    },
    setFailSecretList: (value: boolean) => {
      failSecretList = value;
    },
    setFailSecretDelete: (value: boolean) => {
      failSecretDelete = value;
    },
    stripeValue: stripeValues.STRIPE_KEY,
  };
}

function jsonResponse(result: unknown, status = 200): Response {
  return new Response(
    JSON.stringify({ success: status < 400, errors: [], messages: [], result }),
    { status, headers: { "Content-Type": "application/json" } },
  );
}

function errorResponse(code: number, message: string, status: number): Response {
  return new Response(
    JSON.stringify({ success: false, errors: [{ code, message }], messages: [], result: null }),
    { status, headers: { "Content-Type": "application/json" } },
  );
}

/**
 * Stateful mock of Cloudflare Workers Versions API honoring `keep_bindings: []`
 * and subdomain/preview URL toggles.
 */
function createDirectUploadLifecycleHarness() {
  const state = {
    serviceCreated: false,
    subdomainEnabled: true,
    previewsEnabled: true,
    versions: new Map<
      string,
      {
        id: string;
        bindings: DirectUploadActualBinding[];
        secretValues: Map<string, string>;
        keepBindings: unknown;
      }
    >(),
    deployments: [] as Array<{ versions: Array<{ version_id: string; percentage: number }> }>,
    pendingManifests: new Map<string, Record<string, { hash: string; size: number }>>(),
    seq: 0,
    failVersionUpload: false,
    injectStaleSecretOnVerify: false,
  };

  const fetchImpl = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    const rel = url.replace(
      `https://api.cloudflare.com/client/v4/accounts/${ACCOUNT_ID}/workers`,
      "",
    );
    const scriptPath = `/scripts/${SCRIPT_NAME}`;

    if (method === "GET" && rel.startsWith("/domains?")) {
      return jsonResponse([]);
    }
    if (method === "GET" && rel === `${scriptPath}/subdomain`) {
      return jsonResponse({
        enabled: state.subdomainEnabled,
        previews_enabled: state.previewsEnabled,
      });
    }
    if (method === "POST" && rel === `${scriptPath}/subdomain`) {
      const body = JSON.parse(String(init?.body)) as { enabled: boolean; previews_enabled: boolean };
      state.subdomainEnabled = body.enabled;
      state.previewsEnabled = body.previews_enabled;
      return jsonResponse(body);
    }
    if (method === "GET" && rel === `${scriptPath}/deployments`) {
      if (!state.serviceCreated) return errorResponse(10007, "not found", 404);
      return jsonResponse({ deployments: state.deployments });
    }
    if (method === "PUT" && rel === scriptPath) {
      state.serviceCreated = true;
      return jsonResponse({ id: SCRIPT_NAME });
    }
    if (method === "POST" && rel === `${scriptPath}/assets-upload-session`) {
      const body = JSON.parse(String(init?.body)) as {
        manifest: Record<string, { hash: string; size: number }>;
      };
      const jwt = `assets-jwt-${state.seq + 1}`;
      state.pendingManifests.set(jwt, body.manifest);
      return jsonResponse({ jwt, buckets: [Object.values(body.manifest).map((m) => m.hash)] });
    }
    if (method === "POST" && rel === "/assets/upload?base64=true") {
      const jwt = [...state.pendingManifests.keys()].at(-1)!;
      return jsonResponse({ jwt });
    }
    if (method === "POST" && rel === `${scriptPath}/versions`) {
      if (state.failVersionUpload) {
        return errorResponse(10021, "upload rejected by api", 500);
      }
      const form = init?.body as FormData;
      const meta = JSON.parse(String(form.get("metadata"))) as {
        keep_bindings: unknown;
        bindings: Array<Record<string, unknown>>;
      };
      const secretValues = new Map<string, string>();
      const bindings: DirectUploadActualBinding[] = meta.bindings.map((b) => {
        if (b.type === "secret_text") {
          secretValues.set(String(b.name), String(b.text));
          return { name: String(b.name), type: "secret_text" };
        }
        return b as unknown as DirectUploadActualBinding;
      });
      state.seq += 1;
      const id = `ver-${state.seq}`;
      state.versions.set(id, { id, bindings, secretValues, keepBindings: meta.keep_bindings });
      return jsonResponse({ id });
    }
    const verMatch = rel.match(new RegExp(`^${scriptPath}/versions/([^/]+)$`));
    if (method === "GET" && verMatch) {
      const rec = state.versions.get(verMatch[1]!);
      if (!rec) return errorResponse(10007, "missing version", 404);
      const bindings = state.injectStaleSecretOnVerify
        ? [...rec.bindings, { name: MORPH_ACCESS_HANDOFF_KEY_VAR, type: "secret_text" as const }]
        : rec.bindings;
      return jsonResponse({ id: rec.id, resources: { bindings } });
    }
    if (method === "POST" && rel === `${scriptPath}/deployments`) {
      const body = JSON.parse(String(init?.body)) as {
        versions: Array<{ version_id: string; percentage: number }>;
      };
      state.deployments.unshift({ versions: body.versions });
      return jsonResponse({ id: body.versions[0]!.version_id, versions: body.versions });
    }
    return errorResponse(9999, `Unexpected mock call: ${method} ${rel}`, 500);
  });

  const makeDeployer = (overrides: { accessHandoffSecret?: string; secrets?: Record<string, string> } = {}) =>
    new CloudflareDirectUploadThemeWorkerDeployer({
      r2Bucket: makeR2({}),
      credentials: { apiToken: API_TOKEN, accountId: ACCOUNT_ID },
      siteSecrets: makeSiteSecretsSource(
        overrides.secrets ?? { STRIPE_KEY: "sk_live_customer_stripe_value" },
      ),
      accessHandoffSecret:
        "accessHandoffSecret" in overrides ? overrides.accessHandoffSecret : MASTER_SECRET,
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });

  const activeVersion = () => {
    const id = state.deployments[0]?.versions[0]?.version_id;
    return id ? state.versions.get(id) ?? null : null;
  };

  return { state, makeDeployer, activeVersion };
}

describe("MORPH_ACCESS_HANDOFF_KEY stale secret cleanup lifecycle", () => {
  it.each([
    { label: "without plan.site (no D1/R2/KV/AE/secrets)", withSiteSecret: false },
    { label: "with plan.site (declaring STRIPE_KEY)", withSiteSecret: true },
  ])(
    "SandboxWranglerThemeWorkerDeployer manages handoff key cleanly $label",
    async ({ withSiteSecret }) => {
      const initial: Record<string, string> = {
        CUSTOMER_OUT_OF_BAND: "keep-customer-secret",
        MORPH_INTERNAL_KEY: "keep-other-morph-secret",
      };
      const harness = createWranglerLifecycleHarness(initial);
      const deployer = harness.makeDeployer();

      // 1. First enable protection (bld-1)
      const r1 = await deployer.deploy(makeRequest({ buildId: "bld-1", protected: true, withSiteSecret }));
      expect(r1.success, r1.success ? "" : r1.message).toBe(true);
      const sub1 = await derivePagesAccessHandoffKey(MASTER_SECRET, STOREFRONT_ID, "bld-1");
      expect(harness.liveSecrets.get(MORPH_ACCESS_HANDOFF_KEY_VAR)).toBe(sub1);
      if (!withSiteSecret) {
        expect(harness.liveSecrets.get("CUSTOMER_OUT_OF_BAND")).toBe("keep-customer-secret");
      } else {
        // Existing plan.site contract removes undeclared non-MORPH_ secrets.
        expect(harness.liveSecrets.has("CUSTOMER_OUT_OF_BAND")).toBe(false);
        expect(harness.liveSecrets.get("STRIPE_KEY")).toBe(harness.stripeValue);
      }
      expect(harness.liveSecrets.get("MORPH_INTERNAL_KEY")).toBe("keep-other-morph-secret");
      expect(harness.getLastRun().deployConfig).toMatchObject({
        workers_dev: false,
        preview_urls: false,
      });
      // Master secret never written to config, secrets file, or commands; tmpfs dir deleted.
      expect(JSON.stringify(harness.getLastRun().deployConfig)).not.toContain(MASTER_SECRET);
      expect(JSON.stringify(harness.getLastRun().deployConfig)).not.toContain(MORPH_ACCESS_HANDOFF_KEY_VAR);
      expect([...harness.getLastRun().writes.keys()].some((k) => k.startsWith("/dev/shm/"))).toBe(false);
      expect(harness.getLastRun().commands.some((c) => c.startsWith("rm -rf /dev/shm/") || c.startsWith("rm -rf '/dev/shm/"))).toBe(true);

      // 2. Update protected version (bld-2)
      const r2 = await deployer.deploy(makeRequest({ buildId: "bld-2", protected: true, withSiteSecret }));
      expect(r2.success).toBe(true);
      const sub2 = await derivePagesAccessHandoffKey(MASTER_SECRET, STOREFRONT_ID, "bld-2");
      expect(sub2).not.toBe(sub1);
      expect(harness.liveSecrets.get(MORPH_ACCESS_HANDOFF_KEY_VAR)).toBe(sub2);
      const proof2 = await signPagesAccessProof(sub2, { method: "GET", pathname: "/admin/stats" });
      const proof1 = await signPagesAccessProof(sub1, { method: "GET", pathname: "/admin/stats" });
      expect(await verifyPagesAccessProof(sub2, proof2, { method: "GET", pathname: "/admin/stats" })).toBe(true);
      expect(await verifyPagesAccessProof(sub2, proof1, { method: "GET", pathname: "/admin/stats" })).toBe(false);

      // 3. Remove last protectedRoutes (bld-3) — MUST delete MORPH_ACCESS_HANDOFF_KEY even when plan.site is undefined!
      const r3 = await deployer.deploy(makeRequest({ buildId: "bld-3", protected: false, withSiteSecret }));
      expect(r3.success).toBe(true);
      expect(harness.liveSecrets.has(MORPH_ACCESS_HANDOFF_KEY_VAR)).toBe(false);
      if (!withSiteSecret) {
        expect(harness.liveSecrets.get("CUSTOMER_OUT_OF_BAND")).toBe("keep-customer-secret");
      } else {
        expect(harness.liveSecrets.get("STRIPE_KEY")).toBe(harness.stripeValue);
      }
      expect(harness.liveSecrets.get("MORPH_INTERNAL_KEY")).toBe("keep-other-morph-secret");
      expect(harness.getLastRun().deployConfig).toMatchObject({
        workers_dev: false,
        preview_urls: false,
      });
      if (!withSiteSecret) {
        // Without plan.site, undeclared customer secrets are preserved (only MORPH_ACCESS_HANDOFF_KEY deleted).
        expect(harness.getLastRun().commands.filter((c) => / secret delete /.test(c))).toEqual([
          expect.stringMatching(/ secret delete MORPH_ACCESS_HANDOFF_KEY --name morph-theme-sf-pages-lifecycle /),
        ]);
      } else {
        // With plan.site, declared STRIPE_KEY is kept and MORPH_INTERNAL_KEY (other MORPH_*) is preserved.
        const deleted = harness.getLastRun().commands.filter((c) => / secret delete /.test(c));
        expect(deleted.some((c) => c.includes(` ${MORPH_ACCESS_HANDOFF_KEY_VAR} `))).toBe(true);
        expect(deleted.some((c) => c.includes(" MORPH_INTERNAL_KEY "))).toBe(false);
        expect(deleted.some((c) => c.includes(" STRIPE_KEY "))).toBe(false);
      }

      // 4. Re-enable protection (bld-4)
      const r4 = await deployer.deploy(makeRequest({ buildId: "bld-4", protected: true, withSiteSecret }));
      expect(r4.success).toBe(true);
      const sub4 = await derivePagesAccessHandoffKey(MASTER_SECRET, STOREFRONT_ID, "bld-4");
      expect(harness.liveSecrets.get(MORPH_ACCESS_HANDOFF_KEY_VAR)).toBe(sub4);

      // 5. Deploy failures
      const missingMaster = await harness.makeDeployer({ accessHandoffSecret: "" }).deploy(
        makeRequest({ buildId: "bld-fail-missing", protected: true, withSiteSecret }),
      );
      expect(missingMaster).toMatchObject({ success: false, reason: "MISSING_ACCESS_HANDOFF_SECRET" });
      expect(harness.getLastRun().commands).toHaveLength(0);
      expect(harness.liveSecrets.get(MORPH_ACCESS_HANDOFF_KEY_VAR)).toBe(sub4);

      harness.setFailDeploy(`oops ${MASTER_SECRET} ${sub4} ${API_TOKEN}`);
      const failUp = await deployer.deploy(makeRequest({ buildId: "bld-fail-up", protected: true, withSiteSecret }));
      expect(failUp).toMatchObject({ success: false, reason: "UPLOAD_REJECTED" });
      const failSub = await derivePagesAccessHandoffKey(MASTER_SECRET, STOREFRONT_ID, "bld-fail-up");
      expect(JSON.stringify(failUp)).not.toContain(failSub);
      expect(JSON.stringify(failUp)).not.toContain(API_TOKEN);
      expect([...harness.getLastRun().writes.keys()].some((k) => k.startsWith("/dev/shm/"))).toBe(false);
      expect(harness.liveSecrets.get(MORPH_ACCESS_HANDOFF_KEY_VAR)).toBe(sub4);
      harness.setFailDeploy(null);

      harness.setFailSecretList(true);
      const failList = await deployer.deploy(makeRequest({ buildId: "bld-fail-list", protected: false, withSiteSecret }));
      expect(failList).toMatchObject({
        success: false,
        reason: "DEPLOY_ERROR",
        message: expect.stringContaining("SITE_SECRET_CLEANUP_FAILED"),
      });
      harness.setFailSecretList(false);

      harness.setFailSecretDelete(true);
      const failDel = await deployer.deploy(makeRequest({ buildId: "bld-fail-del", protected: false, withSiteSecret }));
      expect(failDel).toMatchObject({
        success: false,
        reason: "DEPLOY_ERROR",
        message: expect.stringContaining("SITE_SECRET_CLEANUP_FAILED"),
      });
      harness.setFailSecretDelete(false);

      // 6. Rollbacks: protected bld-4 -> unprotected bld-3, then unprotected bld-3 -> protected bld-2
      const rbUnprot = await deployer.deploy(makeRequest({ buildId: "bld-3", protected: false, withSiteSecret }));
      expect(rbUnprot.success).toBe(true);
      expect(harness.liveSecrets.has(MORPH_ACCESS_HANDOFF_KEY_VAR)).toBe(false);
      if (!withSiteSecret) {
        expect(harness.liveSecrets.get("CUSTOMER_OUT_OF_BAND")).toBe("keep-customer-secret");
      }
      expect(harness.liveSecrets.get("MORPH_INTERNAL_KEY")).toBe("keep-other-morph-secret");

      const rbProt = await deployer.deploy(makeRequest({ buildId: "bld-2", protected: true, withSiteSecret }));
      expect(rbProt.success).toBe(true);
      expect(harness.liveSecrets.get(MORPH_ACCESS_HANDOFF_KEY_VAR)).toBe(sub2);
    },
  );

  it.each([
    { label: "without plan.site (no D1/R2/KV/AE/secrets)", withSiteSecret: false },
    { label: "with plan.site (declaring STRIPE_KEY)", withSiteSecret: true },
  ])(
    "CloudflareDirectUploadThemeWorkerDeployer manages handoff key cleanly $label",
    async ({ withSiteSecret }) => {
      const harness = createDirectUploadLifecycleHarness();
      const deployer = harness.makeDeployer();

      // 1. First enable protection (bld-1)
      const r1 = await deployer.deploy(makeRequest({ buildId: "bld-1", protected: true, withSiteSecret }));
      expect(r1.success, r1.success ? "" : r1.message).toBe(true);
      const sub1 = await derivePagesAccessHandoffKey(MASTER_SECRET, STOREFRONT_ID, "bld-1");
      expect(harness.state.subdomainEnabled).toBe(false);
      expect(harness.state.previewsEnabled).toBe(false);
      expect(harness.activeVersion()?.keepBindings).toEqual([]);
      expect(harness.activeVersion()?.secretValues.get(MORPH_ACCESS_HANDOFF_KEY_VAR)).toBe(sub1);
      if (withSiteSecret) {
        expect(harness.activeVersion()?.secretValues.get("STRIPE_KEY")).toBe("sk_live_customer_stripe_value");
      }

      // 2. Update protected version (bld-2)
      const r2 = await deployer.deploy(makeRequest({ buildId: "bld-2", protected: true, withSiteSecret }));
      expect(r2.success).toBe(true);
      const sub2 = await derivePagesAccessHandoffKey(MASTER_SECRET, STOREFRONT_ID, "bld-2");
      expect(harness.activeVersion()?.secretValues.get(MORPH_ACCESS_HANDOFF_KEY_VAR)).toBe(sub2);
      expect(harness.activeVersion()?.keepBindings).toEqual([]);

      // 3. Remove last protectedRoutes (bld-3)
      const r3 = await deployer.deploy(makeRequest({ buildId: "bld-3", protected: false, withSiteSecret }));
      expect(r3.success).toBe(true);
      expect(harness.activeVersion()?.keepBindings).toEqual([]);
      expect(harness.activeVersion()?.secretValues.has(MORPH_ACCESS_HANDOFF_KEY_VAR)).toBe(false);
      if (withSiteSecret) {
        expect(harness.activeVersion()?.secretValues.get("STRIPE_KEY")).toBe("sk_live_customer_stripe_value");
      }

      // 4. Re-enable protection (bld-4)
      const r4 = await deployer.deploy(makeRequest({ buildId: "bld-4", protected: true, withSiteSecret }));
      expect(r4.success).toBe(true);
      const sub4 = await derivePagesAccessHandoffKey(MASTER_SECRET, STOREFRONT_ID, "bld-4");
      expect(harness.activeVersion()?.secretValues.get(MORPH_ACCESS_HANDOFF_KEY_VAR)).toBe(sub4);

      // 5. Deploy failures
      const missingMaster = await harness.makeDeployer({ accessHandoffSecret: "" }).deploy(
        makeRequest({ buildId: "bld-fail-master", protected: true, withSiteSecret }),
      );
      expect(missingMaster).toMatchObject({ success: false, reason: "MISSING_ACCESS_HANDOFF_SECRET" });
      expect(harness.activeVersion()?.secretValues.get(MORPH_ACCESS_HANDOFF_KEY_VAR)).toBe(sub4);

      if (withSiteSecret) {
        const missingSite = await harness.makeDeployer({ secrets: {} }).deploy(
          makeRequest({ buildId: "bld-fail-secret", protected: true, withSiteSecret: true }),
        );
        expect(missingSite).toMatchObject({ success: false, reason: "SITE_SECRET_MISSING" });
      }

      harness.state.failVersionUpload = true;
      const failUp = await deployer.deploy(makeRequest({ buildId: "bld-fail-up", protected: true, withSiteSecret }));
      expect(failUp).toMatchObject({ success: false, reason: "UPLOAD_REJECTED" });
      expect(harness.activeVersion()?.secretValues.get(MORPH_ACCESS_HANDOFF_KEY_VAR)).toBe(sub4);
      harness.state.failVersionUpload = false;

      harness.state.injectStaleSecretOnVerify = true;
      const staleVerify = await deployer.deploy(
        makeRequest({ buildId: "bld-fail-stale", protected: false, withSiteSecret }),
      );
      expect(staleVerify).toMatchObject({ success: false, reason: "UPLOAD_REJECTED" });
      expect(harness.activeVersion()?.secretValues.get(MORPH_ACCESS_HANDOFF_KEY_VAR)).toBe(sub4);
      harness.state.injectStaleSecretOnVerify = false;

      // 6. Rollbacks: bld-4 -> bld-3 (unprotected), then bld-3 -> bld-2 (protected with sub2)
      const rbUnprot = await deployer.deploy(makeRequest({ buildId: "bld-3", protected: false, withSiteSecret }));
      expect(rbUnprot.success).toBe(true);
      expect(harness.activeVersion()?.secretValues.has(MORPH_ACCESS_HANDOFF_KEY_VAR)).toBe(false);
      expect(harness.state.subdomainEnabled).toBe(false);
      expect(harness.state.previewsEnabled).toBe(false);

      const rbProt = await deployer.deploy(makeRequest({ buildId: "bld-2", protected: true, withSiteSecret }));
      expect(rbProt.success).toBe(true);
      expect(harness.activeVersion()?.secretValues.get(MORPH_ACCESS_HANDOFF_KEY_VAR)).toBe(sub2);
    },
  );
});

describe("Authorization and deployment boundaries", () => {
  it("never places Morph secrets or handoff proofs into Live Preview or Build Preview outputs", () => {
    const livePreview = planAstroPreviewWorkspace({
      mode: "preview-server",
      buildId: "pv-boundary-1",
      entry: null,
      approvedDependencies: new Set(),
      files: [
        { path: "package.json", content: JSON.stringify({ name: "site", dependencies: { astro: "7.4.4" } }) },
        { path: "astro.config.mjs", content: "import { defineConfig } from 'astro/config'; export default defineConfig({});" },
        { path: "wrangler.toml", content: 'name = "s"\npages_build_output_dir = "./dist"\ncompatibility_date = "2026-03-27"\n' },
        { path: "functions/admin/stats.js", content: "export const onRequest = () => new Response('secret');" },
        { path: "src/pages/index.astro", content: "<h1>Hello</h1>" },
      ],
    });
    expect(livePreview.ok).toBe(true);
    if (!livePreview.ok) return;
    for (const file of livePreview.workspaceFiles) {
      if (!("content" in file) || typeof file.content !== "string") continue;
      expect(file.content).not.toContain(MASTER_SECRET);
      expect(file.content).not.toContain(MORPH_ACCESS_HANDOFF_KEY_VAR);
      expect(file.content).not.toContain(MORPH_ACCESS_PROOF_HEADER);
    }

    const manifest: CanonicalThemeBuildManifest = {
      buildId: "bld-boundary",
      storefrontId: STOREFRONT_ID,
      themeId: THEME_ID,
      sourceRevisionId: "rev-1",
      revisionNumber: 1,
      inputHash: "in-1",
      compilerId: NATIVE_ASTRO_COMPILER_ID,
      compilerVersion: "7.4.4",
      sourceEntry: "src/pages/index.astro",
      artifactEntry: "runtime/server/entry.mjs",
      runtime: {
        kind: "cloudflare-worker",
        workerEntry: "runtime/server/entry.mjs",
        clientAssetsDirectory: "runtime/client",
        protectedRoutes: PROTECTED_ROUTES,
      },
      filesCount: 2,
      totalSizeBytes: 20,
      files: [
        { path: "runtime/server/entry.mjs", contentType: "application/javascript", sizeBytes: 10, sha256: "a".repeat(64) },
        { path: "runtime/client/index.html", contentType: "text/html", sizeBytes: 10, sha256: "b".repeat(64) },
      ],
      cssChunks: [],
      jsChunks: [],
      createdAt: "2026-12-28T00:00:00.000Z",
    };
    const previewPlan = planThemeWorkerDeployment({
      target: "build-preview",
      storefrontId: STOREFRONT_ID,
      manifest,
      workerConfig: {
        main: "entry.mjs",
        compatibility_date: "2026-03-27",
        compatibility_flags: ["nodejs_compat"],
        assets: { directory: "../client", binding: "ASSETS" },
      },
    });
    expect(previewPlan.success).toBe(true);
    if (!previewPlan.success) return;
    expect(previewPlan.plan.accessGatedByCore).toBeUndefined();
    const cfgText = JSON.stringify(wranglerDeployConfig(previewPlan.plan));
    expect(cfgText).not.toContain(MASTER_SECRET);
    expect(cfgText).not.toContain(MORPH_ACCESS_HANDOFF_KEY_VAR);
    expect(cfgText).not.toContain(MORPH_ACCESS_PROOF_HEADER);
  });

  it("enforces fail-closed Access errors, hides handoff key, strips proof, and isolates proofs across rollback builds", async () => {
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
      teamDomain: "life.cloudflareaccess.com",
      aud: "life-aud",
      paths: ["/admin"],
      jwks: {
        keys: [
          {
            ...(await crypto.subtle.exportKey("jwk", pair.publicKey)),
            kid: "k-life",
            alg: "RS256",
          },
        ],
      },
    };
    const nowSec = Math.floor(Date.now() / 1000);
    const goodJwt = await signRs256Jwt(pair.privateKey, "k-life", {
      iss: "https://life.cloudflareaccess.com",
      aud: ["life-aud"],
      exp: nowSec + 300,
      nbf: nowSec - 10,
    });
    const expiredJwt = await signRs256Jwt(pair.privateKey, "k-life", {
      iss: "https://life.cloudflareaccess.com",
      aud: ["life-aud"],
      exp: nowSec - 30,
      nbf: nowSec - 120,
    });

    // Load generated Worker wrapper directly to verify inner.fetch boundary & Proxy hiding.
    const wrapperSrc = wrapPagesWorkerWithAccessGuard("inner.mjs", PROTECTED_ROUTES);
    let innerCalls = 0;
    let innerSawHandoffKey = false;
    let innerSawProofHeader = false;
    let innerSawMaster = false;
    const inner = {
      async fetch(req: Request, env: Record<string, unknown>) {
        innerCalls += 1;
        innerSawHandoffKey =
          env[MORPH_ACCESS_HANDOFF_KEY_VAR] !== undefined ||
          MORPH_ACCESS_HANDOFF_KEY_VAR in env ||
          Object.keys(env).includes(MORPH_ACCESS_HANDOFF_KEY_VAR);
        innerSawProofHeader = req.headers.has(MORPH_ACCESS_PROOF_HEADER);
        innerSawMaster =
          JSON.stringify(Object.entries(env)).includes(MASTER_SECRET) ||
          [...req.headers.values()].some((v) => v.includes(MASTER_SECRET));
        return Response.json({ reached: true });
      },
    };
    const executableBody = wrapperSrc
      .replace('import inner from "./inner.mjs";', "")
      .replace("export default", "return");
    const wrappedWorker = new Function("inner", executableBody)(inner) as {
      fetch(req: Request, env: Record<string, unknown>, ctx: unknown): Promise<Response>;
    };

    let activeBuildId = "bld-1";
    let activeSubkey = await derivePagesAccessHandoffKey(MASTER_SECRET, STOREFRONT_ID, activeBuildId);
    const makeService = (opts: {
      renderContextSecret?: string;
      accessPolicy?: CloudflareAccessPolicy | null;
    }) =>
      new StorefrontProductionService({
        renderContextSecret: opts.renderContextSecret,
        accessPolicyResolver: () => opts.accessPolicy ?? null,
        runtime: {
          kind: "local-direct",
          async handle({ request }) {
            const res = await wrappedWorker.fetch(
              request,
              { [MORPH_ACCESS_HANDOFF_KEY_VAR]: activeSubkey, OTHER: "ok" },
              {},
            );
            return { success: true, response: res };
          },
        },
        resolverDeps: {
          domainDal: {
            findServingHost: async () => ({
              domain: { id: "d1", storefrontId: STOREFRONT_ID, hostname: "life.example", status: "active" },
              storefront: { id: STOREFRONT_ID, status: "published", domain: "life.example" },
              release: {
                id: `rel-${activeBuildId}`,
                themeId: THEME_ID,
                sourceRevisionId: "rev-1",
                themeBuildId: activeBuildId,
                contentPublicationId: "pub-1",
              },
              build: {
                id: activeBuildId,
                storefrontId: STOREFRONT_ID,
                themeId: THEME_ID,
                status: "succeeded",
                artifactPrefix: `builds/${activeBuildId}`,
                manifestJson: {
                  runtime: {
                    kind: "cloudflare-worker",
                    workerEntry: "runtime/server/entry.mjs",
                    clientAssetsDirectory: "runtime/client",
                    protectedRoutes: PROTECTED_ROUTES,
                  },
                },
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

    // Missing master secret -> 503 ACCESS_HANDOFF_UNCONFIGURED (never calls Worker)
    const noSecretSvc = makeService({ renderContextSecret: undefined, accessPolicy: policy });
    const noSecretRes = await noSecretSvc.handleRequest(
      new Request("https://life.example/admin/stats", {
        headers: { "Cf-Access-Jwt-Assertion": goodJwt },
      }),
    );
    expect(noSecretRes.status).toBe(503);
    expect(await noSecretRes.text()).toContain("ACCESS_HANDOFF_UNCONFIGURED");
    expect(innerCalls).toBe(0);

    // Missing policy -> 403 ACCESS_POLICY_REQUIRED
    const noPolicySvc = makeService({ renderContextSecret: MASTER_SECRET, accessPolicy: null });
    const noPolicyRes = await noPolicySvc.handleRequest(new Request("https://life.example/admin/stats"));
    expect(noPolicyRes.status).toBe(403);
    expect(await noPolicyRes.text()).toContain("ACCESS_POLICY_REQUIRED");
    expect(innerCalls).toBe(0);

    const svc = makeService({ renderContextSecret: MASTER_SECRET, accessPolicy: policy });
    // Missing JWT -> 401 ACCESS_REQUIRED
    expect((await svc.handleRequest(new Request("https://life.example/admin/stats"))).status).toBe(401);
    // Expired JWT -> 403 ACCESS_DENIED
    expect(
      (
        await svc.handleRequest(
          new Request("https://life.example/admin/stats", {
            headers: { "Cf-Access-Jwt-Assertion": expiredJwt },
          }),
        )
      ).status,
    ).toBe(403);
    // Invalid header with valid cookie -> 403 (header wins)
    expect(
      (
        await svc.handleRequest(
          new Request("https://life.example/admin/stats", {
            headers: {
              "Cf-Access-Jwt-Assertion": "bad.jwt.sig",
              Cookie: `CF_Authorization=${goodJwt}`,
            },
          }),
        )
      ).status,
    ).toBe(403);
    // Spoofed proof header without JWT -> 401 (stripped at service entry)
    expect(
      (
        await svc.handleRequest(
          new Request("https://life.example/admin/stats", {
            headers: { [MORPH_ACCESS_PROOF_HEADER]: "v1.9999999999999.forged" },
          }),
        )
      ).status,
    ).toBe(401);
    expect(innerCalls).toBe(0);

    // Valid JWT on bld-1 -> succeeds, hides key, strips proof, never leaks master secret
    const ok1 = await svc.handleRequest(
      new Request("https://life.example/admin/stats", {
        headers: { "Cf-Access-Jwt-Assertion": goodJwt },
      }),
    );
    expect(ok1.status).toBe(200);
    expect(innerCalls).toBe(1);
    expect(innerSawHandoffKey).toBe(false);
    expect(innerSawProofHeader).toBe(false);
    expect(innerSawMaster).toBe(false);

    // Rollback across bld-2 <-> bld-1: proof for bld-1 fails against bld-2 Worker!
    const proofForBld1 = await signPagesAccessProof(activeSubkey, {
      method: "GET",
      pathname: "/admin/stats",
    });
    activeBuildId = "bld-2";
    activeSubkey = await derivePagesAccessHandoffKey(MASTER_SECRET, STOREFRONT_ID, activeBuildId);
    const crossBuild = await wrappedWorker.fetch(
      new Request("https://life.example/admin/stats", {
        headers: { [MORPH_ACCESS_PROOF_HEADER]: proofForBld1 },
      }),
      { [MORPH_ACCESS_HANDOFF_KEY_VAR]: activeSubkey, OTHER: "ok" },
      {},
    );
    expect(crossBuild.status).toBe(403);
    expect(innerCalls).toBe(1); // middleware / handler did NOT run

    // Matching active build bld-2 succeeds through Core
    const ok2 = await svc.handleRequest(
      new Request("https://life.example/admin/stats", {
        headers: { "Cf-Access-Jwt-Assertion": goodJwt },
      }),
    );
    expect(ok2.status).toBe(200);
    expect(innerCalls).toBe(2);
  });

  it.each([
    { label: "without plan.site", withSiteSecret: false },
    { label: "with plan.site", withSiteSecret: true },
  ])(
    "retains and rotates MORPH_ACCESS_HANDOFF_KEY on partial protectedRoutes removal, then deletes on last removal ($label)",
    async ({ withSiteSecret }) => {
      const TWO_ROUTES: readonly PagesProtectedRoute[] = [
        { path: "/admin/stats", sourceFile: "functions/admin/stats.js", reason: "unprotected-admin-function" },
        { path: "/admin/export", sourceFile: "functions/admin/export.js", reason: "unprotected-admin-function" },
      ];
      const ONE_ROUTE: readonly PagesProtectedRoute[] = [TWO_ROUTES[0]!];
      const buildPlannedReq = (
        buildId: string,
        routes: readonly PagesProtectedRoute[],
      ): ThemeWorkerDeploymentRequest => {
        const entryBytes = makeBytes(ENTRY_BODY);
        const indexBytes = makeBytes(INDEX_BODY);
        const manifest: CanonicalThemeBuildManifest = {
          buildId,
          storefrontId: STOREFRONT_ID,
          themeId: THEME_ID,
          sourceRevisionId: `rev-${buildId}`,
          revisionNumber: 1,
          inputHash: `in-${buildId}`,
          compilerId: NATIVE_ASTRO_COMPILER_ID,
          compilerVersion: "7.4.4",
          sourceEntry: "src/pages/index.astro",
          artifactEntry: "runtime/server/entry.mjs",
          runtime: {
            kind: "cloudflare-worker",
            workerEntry: "runtime/server/entry.mjs",
            clientAssetsDirectory: "runtime/client",
            ...(routes.length > 0 ? { protectedRoutes: routes } : {}),
          },
          ...(withSiteSecret
            ? { siteBindings: { bindings: [], secrets: [{ name: "STRIPE_KEY" }], ignoredRoutingKeys: [] } }
            : {}),
          filesCount: 2,
          totalSizeBytes: entryBytes.byteLength + indexBytes.byteLength,
          files: [
            {
              path: "runtime/server/entry.mjs",
              contentType: "application/javascript",
              sizeBytes: entryBytes.byteLength,
              sha256: sha256Hex(entryBytes),
            },
            {
              path: "runtime/client/index.html",
              contentType: "text/html",
              sizeBytes: indexBytes.byteLength,
              sha256: sha256Hex(indexBytes),
            },
          ],
          cssChunks: [],
          jsChunks: [],
          createdAt: "2026-12-28T00:00:00.000Z",
        };
        const planned = planThemeWorkerDeployment({
          target: "production",
          storefrontId: STOREFRONT_ID,
          manifest,
          workerConfig: {
            main: "entry.mjs",
            compatibility_date: "2026-03-27",
            compatibility_flags: ["nodejs_compat"],
            assets: { directory: "../client", binding: "ASSETS" },
          },
        });
        if (!planned.success) throw new Error(planned.message);
        return {
          storefrontId: STOREFRONT_ID,
          releaseId: `rel_${buildId}`,
          themeBuildId: buildId,
          artifactPrefix: `storefronts/${STOREFRONT_ID}/themes/${THEME_ID}/builds/${buildId}`,
          manifest,
          plan: planned.plan,
        };
      };

      const reqTwo = buildPlannedReq("bld-partial-1", TWO_ROUTES);
      const reqOne = buildPlannedReq("bld-partial-2", ONE_ROUTE);
      const reqZero = buildPlannedReq("bld-partial-3", []);
      expect(reqTwo.plan.accessGatedByCore).toBe(true);
      expect(reqOne.plan.accessGatedByCore).toBe(true);
      expect(reqZero.plan.accessGatedByCore).toBeUndefined();

      const sub1 = await derivePagesAccessHandoffKey(MASTER_SECRET, STOREFRONT_ID, "bld-partial-1");
      const sub2 = await derivePagesAccessHandoffKey(MASTER_SECRET, STOREFRONT_ID, "bld-partial-2");
      expect(sub2).not.toBe(sub1);

      // SandboxWranglerThemeWorkerDeployer
      const wrHarness = createWranglerLifecycleHarness({
        CUSTOMER_OUT_OF_BAND: "keep-customer-secret",
        MORPH_INTERNAL_KEY: "keep-other-morph-secret",
      });
      const wr = wrHarness.makeDeployer();
      expect((await wr.deploy(reqTwo)).success).toBe(true);
      expect(wrHarness.liveSecrets.get(MORPH_ACCESS_HANDOFF_KEY_VAR)).toBe(sub1);
      expect((await wr.deploy(reqOne)).success).toBe(true);
      expect(wrHarness.liveSecrets.get(MORPH_ACCESS_HANDOFF_KEY_VAR)).toBe(sub2);
      expect(
        wrHarness.getLastRun().commands.filter((c) => / secret delete /.test(c) && c.includes(MORPH_ACCESS_HANDOFF_KEY_VAR)),
      ).toHaveLength(0);
      expect(wrHarness.getLastRun().deployConfig).toMatchObject({ workers_dev: false, preview_urls: false });
      expect((await wr.deploy(reqZero)).success).toBe(true);
      expect(wrHarness.liveSecrets.has(MORPH_ACCESS_HANDOFF_KEY_VAR)).toBe(false);
      expect(wrHarness.liveSecrets.get("MORPH_INTERNAL_KEY")).toBe("keep-other-morph-secret");
      if (!withSiteSecret) {
        // planThemeWorkerDeployment emits site: { bindings: [], secretNames: [] }
        // for native Astro builds (theme-owned-bindings §3 d), so undeclared
        // non-MORPH_ secrets are removed while MORPH_* secrets are kept.
        expect(wrHarness.liveSecrets.has("CUSTOMER_OUT_OF_BAND")).toBe(false);
        expect(reqZero.plan.site).toEqual({ bindings: [], secretNames: [] });
      } else {
        expect(wrHarness.liveSecrets.get("STRIPE_KEY")).toBe(wrHarness.stripeValue);
      }
      expect(wrHarness.getLastRun().deployConfig).toMatchObject({ workers_dev: false, preview_urls: false });

      // CloudflareDirectUploadThemeWorkerDeployer
      const duHarness = createDirectUploadLifecycleHarness();
      const du = duHarness.makeDeployer();
      expect((await du.deploy(reqTwo)).success).toBe(true);
      expect(duHarness.activeVersion()?.secretValues.get(MORPH_ACCESS_HANDOFF_KEY_VAR)).toBe(sub1);
      expect((await du.deploy(reqOne)).success).toBe(true);
      expect(duHarness.activeVersion()?.secretValues.get(MORPH_ACCESS_HANDOFF_KEY_VAR)).toBe(sub2);
      expect(duHarness.activeVersion()?.keepBindings).toEqual([]);
      expect(duHarness.state.subdomainEnabled).toBe(false);
      expect(duHarness.state.previewsEnabled).toBe(false);
      expect((await du.deploy(reqZero)).success).toBe(true);
      expect(duHarness.activeVersion()?.secretValues.has(MORPH_ACCESS_HANDOFF_KEY_VAR)).toBe(false);
      if (withSiteSecret) {
        expect(duHarness.activeVersion()?.secretValues.get("STRIPE_KEY")).toBe("sk_live_customer_stripe_value");
      }

      // Worker wrapper on the 1-route build allows removed /admin/export without proof,
      // still blocks /admin/stats before inner.fetch unless signed with sub2 (rejecting sub1).
      const wrapperSrc = wrapPagesWorkerWithAccessGuard("inner.mjs", ONE_ROUTE);
      const hitPaths: string[] = [];
      const inner = {
        async fetch(req: Request) {
          hitPaths.push(new URL(req.url).pathname);
          return new Response("ok");
        },
      };
      const wrapped = new Function(
        "inner",
        wrapperSrc.replace('import inner from "./inner.mjs";', "").replace("export default", "return"),
      )(inner) as {
        fetch(req: Request, env: Record<string, unknown>, ctx: unknown): Promise<Response>;
      };
      const env2 = { [MORPH_ACCESS_HANDOFF_KEY_VAR]: sub2 };
      expect((await wrapped.fetch(new Request("https://life.example/admin/export"), env2, {})).status).toBe(200);
      expect(hitPaths).toEqual(["/admin/export"]);

      const statsNoProof = await wrapped.fetch(new Request("https://life.example/admin/stats"), env2, {});
      expect(statsNoProof.status).toBe(403);
      expect(hitPaths).toEqual(["/admin/export"]);

      const proofSub1 = await signPagesAccessProof(sub1, { method: "GET", pathname: "/admin/stats" });
      const statsOldProof = await wrapped.fetch(
        new Request("https://life.example/admin/stats", { headers: { [MORPH_ACCESS_PROOF_HEADER]: proofSub1 } }),
        env2,
        {},
      );
      expect(statsOldProof.status).toBe(403);
      expect(hitPaths).toEqual(["/admin/export"]);

      const proofSub2 = await signPagesAccessProof(sub2, { method: "GET", pathname: "/admin/stats" });
      const statsOk = await wrapped.fetch(
        new Request("https://life.example/admin/stats", { headers: { [MORPH_ACCESS_PROOF_HEADER]: proofSub2 } }),
        env2,
        {},
      );
      expect(statsOk.status).toBe(200);
      expect(hitPaths).toEqual(["/admin/export", "/admin/stats"]);
    },
  );
});
