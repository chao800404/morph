// @vitest-environment node
import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import type { CanonicalThemeBuildManifest } from "../compiler/theme-build-artifact-store.types";
import type { R2BucketLike } from "../compiler/cloudflare-r2-theme-build-artifact-store";
import {
  sha256DerivedAssetHasher,
  type DirectUploadAssetHasher,
} from "./cloudflare-direct-upload-asset-hash";
import {
  buildDirectUploadWorkerMetadata,
  CloudflareDirectUploadThemeWorkerDeployer,
  createStreamingBase64MultipartBody,
  verifyCandidateVersionBindings,
  type DirectUploadActualBinding,
} from "./cloudflare-direct-upload-theme-worker-deployer";
import { THEME_BUILD_ID_VAR } from "./theme-worker-build-match";
import type { ThemeWorkerDeploymentPlan } from "./theme-worker-deployment-plan";

const ACCOUNT_ID = "0123456789abcdef0123456789abcdef";
const API_TOKEN = "cf_test_token_super_secret_value_12345";
const PREFIX = "storefronts/sf-1/themes/th-1/builds/bld-1";

function sha256Hex(bytes: Uint8Array | string): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function toBytes(value: Uint8Array | string): Uint8Array {
  return typeof value === "string" ? new TextEncoder().encode(value) : value;
}

function makePlan(
  overrides: Partial<ThemeWorkerDeploymentPlan> = {},
): ThemeWorkerDeploymentPlan {
  return {
    scriptName: "morph-theme-sf-1",
    mainModule: "index.js",
    modules: [
      {
        modulePath: "index.js",
        artifactPath: "runtime/server/index.js",
        contentType: "application/javascript",
      },
    ],
    assets: [
      {
        servedPath: "/assets/app.js",
        artifactPath: "runtime/client/assets/app.js",
        contentType: "application/javascript",
      },
    ],
    compatibilityDate: "2025-09-02",
    compatibilityFlags: ["nodejs_compat"],
    platformCompatibilityFlags: ["global_fetch_strictly_public"],
    assetsBinding: "ASSETS",
    ...overrides,
  };
}

function makeManifest(
  buildId: string,
  files: Array<{ path: string; contentType: string; bytes: Uint8Array }>,
): CanonicalThemeBuildManifest {
  return {
    buildId,
    storefrontId: "sf-1",
    themeId: "th-1",
    sourceRevisionId: `rev-${buildId}`,
    revisionNumber: 1,
    inputHash: `in-${buildId}`,
    compilerId: "astro-native",
    compilerVersion: "1",
    sourceEntry: "src/pages/index.astro",
    artifactEntry: "runtime/server/index.js",
    filesCount: files.length,
    totalSizeBytes: files.reduce((s, f) => s + f.bytes.byteLength, 0),
    files: files.map((f) => ({
      path: f.path,
      contentType: f.contentType,
      sizeBytes: f.bytes.byteLength,
      sha256: sha256Hex(f.bytes),
    })),
    cssChunks: [],
    jsChunks: [],
    createdAt: "2026-12-21T00:00:00.000Z",
  };
}

function makeR2(objects: Record<string, Uint8Array | string>) {
  const getCalls: string[] = [];
  const bucket = {
    get: vi.fn(async (key: string) => {
      getCalls.push(key);
      const raw = objects[key];
      if (raw === undefined) return null;
      const bytes = toBytes(raw);
      return {
        size: bytes.byteLength,
        body: new ReadableStream<Uint8Array>({
          start(controller) {
            if (bytes.byteLength > 0) controller.enqueue(bytes.slice());
            controller.close();
          },
        }),
        text: async () => new TextDecoder().decode(bytes),
        arrayBuffer: async () => bytes.slice().buffer,
        checksums: { sha256: sha256Hex(bytes) },
      };
    }),
  } as unknown as R2BucketLike;
  return { bucket, getCalls };
}

function jsonResponse(result: unknown, status = 200): Response {
  return new Response(
    JSON.stringify({ success: status < 400, errors: [], messages: [], result }),
    { status, headers: { "Content-Type": "application/json" } },
  );
}

function errorResponse(code: number, message: string, status: number): Response {
  return new Response(
    JSON.stringify({
      success: false,
      errors: [{ code, message }],
      messages: [],
      result: null,
    }),
    { status, headers: { "Content-Type": "application/json" } },
  );
}

type MockWorkerState = {
  serviceCreated: boolean;
  uploadedAssets: Map<string, { bytes: Uint8Array; contentType: string }>;
  pendingManifests: Map<string, Record<string, { hash: string; size: number }>>;
  versions: Map<
    string,
    {
      id: string;
      bindings: DirectUploadActualBinding[];
      manifest: Record<string, { hash: string; size: number }>;
      mainModule: string;
      modules: Map<string, string>;
    }
  >;
  deployments: Array<{ versions: Array<{ version_id: string; percentage: number }> }>;
  subdomainEnabled: boolean;
  previewsEnabled: boolean;
  domains: unknown[];
  versionSeq: number;
  uploadedHashesHistory: string[][];
};

function createStatefulMockCloudflare() {
  const state: MockWorkerState = {
    serviceCreated: false,
    uploadedAssets: new Map(),
    pendingManifests: new Map(),
    versions: new Map(),
    deployments: [],
    subdomainEnabled: true, // Matches Cloudflare default on new Workers.
    previewsEnabled: true,
    domains: [],
    versionSeq: 0,
    uploadedHashesHistory: [],
  };
  const calls: string[] = [];

  const parseBindings = (
    raw: Array<Record<string, unknown>>,
  ): DirectUploadActualBinding[] =>
    raw.map((b) => {
      if (b.type === "secret_text") {
        return { name: String(b.name), type: "secret_text" };
      }
      return b as unknown as DirectUploadActualBinding;
    });

  const saveVersionFromForm = async (form: FormData) => {
    const meta = JSON.parse(String(form.get("metadata"))) as {
      main_module: string;
      bindings: Array<Record<string, unknown>>;
      assets?: { jwt?: string };
    };
    const jwt = meta.assets?.jwt ?? "";
    const manifest = state.pendingManifests.get(jwt) ?? {};
    const modules = new Map<string, string>();
    for (const [key, val] of form.entries()) {
      if (key === "metadata") continue;
      modules.set(key, await (val as File).text());
    }
    state.versionSeq += 1;
    const id = `ver-${state.versionSeq}`;
    state.versions.set(id, {
      id,
      bindings: parseBindings(meta.bindings ?? []),
      manifest,
      mainModule: meta.main_module,
      modules,
    });
    return id;
  };

  const fetchImpl = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    const rel = url.replace(
      `https://api.cloudflare.com/client/v4/accounts/${ACCOUNT_ID}/workers`,
      "",
    );
    calls.push(`${method} ${rel}`);

    if (method === "POST" && rel.endsWith("/assets-upload-session")) {
      // Mirrors real Cloudflare behavior: creates an empty service with 0 deployments.
      state.serviceCreated = true;
      const body = JSON.parse(String(init?.body)) as {
        manifest: Record<string, { hash: string; size: number }>;
      };
      const missing = [
        ...new Set(
          Object.values(body.manifest)
            .map((e) => e.hash)
            .filter((hash) => !state.uploadedAssets.has(hash)),
        ),
      ];
      const jwt = `session-${calls.length}`;
      state.pendingManifests.set(jwt, body.manifest);
      if (missing.length === 0) {
        state.uploadedHashesHistory.push([]);
        return jsonResponse({ jwt, buckets: [] });
      }
      return jsonResponse({ jwt, buckets: [missing] });
    }

    if (method === "POST" && rel === "/assets/upload?base64=true") {
      const headers = new Headers(init?.headers);
      const auth = headers.get("Authorization")?.replace(/^Bearer\s+/, "") ?? "";
      const raw = new Uint8Array(
        await new Response(init?.body as BodyInit).arrayBuffer(),
      );
      expect(raw.byteLength).toBe(Number(headers.get("Content-Length")));
      const form = await new Response(raw, {
        headers: { "Content-Type": headers.get("Content-Type")! },
      }).formData();
      const uploadedThisCall: string[] = [];
      for (const [hash, file] of form.entries()) {
        const f = file as File;
        const decoded = Buffer.from(await f.text(), "base64");
        state.uploadedAssets.set(hash, {
          bytes: new Uint8Array(decoded),
          contentType: f.type,
        });
        uploadedThisCall.push(hash);
      }
      state.uploadedHashesHistory.push(uploadedThisCall);
      const doneJwt = `done-${calls.length}`;
      state.pendingManifests.set(doneJwt, state.pendingManifests.get(auth) ?? {});
      return jsonResponse({ jwt: doneJwt });
    }

    if (method === "GET" && rel.endsWith("/deployments")) {
      if (!state.serviceCreated) return errorResponse(10007, "Not found", 404);
      return jsonResponse({ deployments: state.deployments });
    }

    if (method === "PUT" && /^\/scripts\/[^/]+$/.test(rel)) {
      const id = await saveVersionFromForm(init?.body as FormData);
      state.deployments = [{ versions: [{ version_id: id, percentage: 100 }] }];
      return jsonResponse({ id });
    }

    if (method === "POST" && rel.endsWith("/versions")) {
      const id = await saveVersionFromForm(init?.body as FormData);
      return jsonResponse({ id });
    }

    const versionMatch = rel.match(/\/versions\/([^/]+)$/);
    if (method === "GET" && versionMatch) {
      const ver = state.versions.get(versionMatch[1]!);
      if (!ver) return errorResponse(10007, "Version not found", 404);
      return jsonResponse({ id: ver.id, resources: { bindings: ver.bindings } });
    }

    if (method === "POST" && rel.endsWith("/deployments")) {
      const body = JSON.parse(String(init?.body)) as {
        versions: Array<{ version_id: string; percentage: number }>;
      };
      state.deployments = [{ versions: body.versions }, ...state.deployments];
      return jsonResponse({ id: `dep-${state.deployments.length}` });
    }

    if (method === "GET" && rel.endsWith("/subdomain")) {
      return jsonResponse({
        enabled: state.subdomainEnabled,
        previews_enabled: state.previewsEnabled,
      });
    }

    if (method === "POST" && rel.endsWith("/subdomain")) {
      const body = JSON.parse(String(init?.body)) as {
        enabled: boolean;
        previews_enabled: boolean;
      };
      state.subdomainEnabled = body.enabled;
      state.previewsEnabled = body.previews_enabled;
      return jsonResponse({
        enabled: state.subdomainEnabled,
        previews_enabled: state.previewsEnabled,
      });
    }

    if (method === "GET" && rel.startsWith("/domains?service=")) {
      return jsonResponse(state.domains);
    }

    throw new Error(`Unexpected mock API call: ${method} ${rel}`);
  });

  return { state, calls, fetchImpl };
}

describe("createStreamingBase64MultipartBody (pull-based backpressure)", () => {
  it("does not open any part when the stream is never read", () => {
    const openBody = vi.fn(async () => new Uint8Array([1, 2, 3]));
    const multipart = createStreamingBase64MultipartBody(
      [
        {
          name: "a",
          contentType: "application/octet-stream",
          sizeBytes: 3,
          openBody,
        },
      ],
      "morph-unread",
    );
    expect(multipart.contentLength).toBeGreaterThan(0);
    expect(openBody).not.toHaveBeenCalled();
  });

  it("pulls from upstream only as downstream pulls (slow consumer backpressure)", async () => {
    const chunkSize = 49_152;
    const totalChunks = 5;
    let upstreamPulls = 0;
    const totalBytes = chunkSize * totalChunks;
    const full = new Uint8Array(totalBytes);
    for (let i = 0; i < totalBytes; i += 1) full[i] = (i * 29 + 7) & 0xff;

    const multipart = createStreamingBase64MultipartBody(
      [
        {
          name: "big",
          contentType: "application/octet-stream",
          sizeBytes: totalBytes,
          expectedSha256: sha256Hex(full),
          openBody: async () =>
            new ReadableStream<Uint8Array>(
              {
                pull(controller) {
                  if (upstreamPulls >= totalChunks) {
                    controller.close();
                    return;
                  }
                  const start = upstreamPulls * chunkSize;
                  upstreamPulls += 1;
                  controller.enqueue(full.subarray(start, start + chunkSize));
                },
              },
              new CountQueuingStrategy({ highWaterMark: 1 }),
            ),
        },
      ],
      "morph-slow",
    );

    const reader = multipart.body.getReader();
    const collected: Uint8Array[] = [];
    // After first downstream read (header), upstream should not be drained.
    const first = await reader.read();
    expect(first.done).toBe(false);
    expect(upstreamPulls).toBeLessThanOrEqual(1);

    // Second read pulls the first chunk only; upstream stays well behind EOF.
    const second = await reader.read();
    expect(second.done).toBe(false);
    expect(upstreamPulls).toBeLessThanOrEqual(2);
    collected.push(first.value!, second.value!);

    while (true) {
      const next = await reader.read();
      if (next.done) break;
      collected.push(next.value!);
    }

    expect(upstreamPulls).toBe(totalChunks);
    const raw = Buffer.concat(collected.map((c) => Buffer.from(c)));
    expect(raw.byteLength).toBe(multipart.contentLength);
    const form = await new Response(raw, {
      headers: { "Content-Type": multipart.contentType },
    }).formData();
    const decoded = Buffer.from(await (form.get("big") as File).text(), "base64");
    expect(decoded.equals(Buffer.from(full))).toBe(true);
  });

  it("cancels upstream reader and never opens subsequent parts on mid-stream cancel", async () => {
    const cancelSpy = vi.fn();
    const openSecond = vi.fn(async () => new Uint8Array([9, 9, 9]));
    const multipart = createStreamingBase64MultipartBody(
      [
        {
          name: "first",
          contentType: "application/octet-stream",
          sizeBytes: 100_000,
          openBody: async () =>
            new ReadableStream<Uint8Array>({
              pull(controller) {
                controller.enqueue(new Uint8Array(50_000));
              },
              cancel(reason) {
                cancelSpy(reason);
              },
            }),
        },
        {
          name: "second",
          contentType: "application/octet-stream",
          sizeBytes: 3,
          openBody: openSecond,
        },
      ],
      "morph-cancel",
    );

    const reader = multipart.body.getReader();
    await reader.read(); // header
    await reader.read(); // first encoded slice
    await reader.cancel("client aborted");
    expect(cancelSpy).toHaveBeenCalledWith("client aborted");
    expect(openSecond).not.toHaveBeenCalled();
  });

  it("fails the stream if streamed bytes fail full SHA-256 verification", async () => {
    const multipart = createStreamingBase64MultipartBody(
      [
        {
          name: "corrupt",
          contentType: "text/plain",
          sizeBytes: 5,
          expectedSha256: sha256Hex("right"),
          openBody: async () => toBytes("wrong"),
        },
      ],
      "morph-bad-sha",
    );
    await expect(new Response(multipart.body).arrayBuffer()).rejects.toThrow(
      /ARTIFACT_HASH_MISMATCH/,
    );
  });
});

describe("verifyCandidateVersionBindings (identity check)", () => {
  it("verifies resource identities and rejects mismatched D1 id, plain_text value, or duplicates", () => {
    const { expectedBindings } = buildDirectUploadWorkerMetadata(
      makePlan({
        site: {
          bindings: [
            { type: "d1", name: "DB", databaseId: "db-good", databaseName: "db" },
            { type: "r2", name: "FILES", bucketName: "b-good" },
            { type: "kv", name: "CACHE", namespaceId: "kv-good" },
          ],
          secretNames: ["API_KEY"],
        },
      }),
      {
        buildMatch: { themeBuildId: "bld-1" },
        secretValues: new Map([["API_KEY", "secret-never-logged"]]),
      },
    );

    expect(
      verifyCandidateVersionBindings(
        [
          { name: "ASSETS", type: "assets" },
          { name: THEME_BUILD_ID_VAR, type: "plain_text", text: "bld-1" },
          { name: "DB", type: "d1", id: "db-good" },
          { name: "FILES", type: "r2_bucket", bucket_name: "b-good" },
          { name: "CACHE", type: "kv_namespace", namespace_id: "kv-good" },
          { name: "API_KEY", type: "secret_text" },
        ],
        expectedBindings,
      ),
    ).toEqual({ ok: true });

    const bad = verifyCandidateVersionBindings(
      [
        { name: "ASSETS", type: "assets" },
        { name: THEME_BUILD_ID_VAR, type: "plain_text", text: "bld-wrong" },
        { name: "DB", type: "d1", id: "db-wrong" },
        { name: "FILES", type: "r2_bucket", bucket_name: "b-good" },
        { name: "CACHE", type: "kv_namespace", namespace_id: "kv-good" },
        { name: "API_KEY", type: "secret_text" },
        { name: "STALE_SECRET", type: "secret_text" },
      ],
      expectedBindings,
    );
    expect(bad.ok).toBe(false);
    if (!bad.ok) {
      expect(bad.unexpected).toEqual(["STALE_SECRET/secret_text"]);
      expect(bad.mismatched).toEqual([
        "DB/d1:database_id",
        `${THEME_BUILD_ID_VAR}/plain_text:text`,
      ]);
    }
  });
});

describe("CloudflareDirectUploadThemeWorkerDeployer stateful lifecycle (all 7 scenarios)", () => {
  it("handles first deploy on empty service, repeat (0 R2 reads), single-file edit, delete, same bytes/diff MIME, rollback without retired secret, and cache eviction", async () => {
    const cf = createStatefulMockCloudflare();
    const serverBytes = toBytes("export default { fetch() { return new Response('ok'); } };");
    const appV1 = toBytes("console.log('v1');");
    const appV2 = toBytes("console.log('v2');");
    const sharedBytes = toBytes("same-content-bytes");
    const oldBytes = toBytes("old-only");

    const buildV1Files = [
      { path: "runtime/server/index.js", contentType: "application/javascript", bytes: serverBytes },
      { path: "runtime/client/assets/app.js", contentType: "application/javascript", bytes: appV1 },
      { path: "runtime/client/shared.js", contentType: "application/javascript", bytes: sharedBytes },
      { path: "runtime/client/shared.txt", contentType: "text/plain", bytes: sharedBytes },
      { path: "runtime/client/old.txt", contentType: "text/plain", bytes: oldBytes },
    ];
    const manifestV1 = makeManifest("bld-1", buildV1Files);
    const planV1 = makePlan({
      assets: buildV1Files.slice(1).map((f) => ({
        servedPath: "/" + f.path.slice("runtime/client/".length),
        artifactPath: f.path,
        contentType: f.contentType,
      })),
      site: { bindings: [], secretNames: ["OLD_KEY"] },
    });
    const r2V1 = makeR2(
      Object.fromEntries(buildV1Files.map((f) => [`${PREFIX}/${f.path}`, f.bytes])),
    );

    const deployer = new CloudflareDirectUploadThemeWorkerDeployer({
      r2Bucket: r2V1.bucket,
      credentials: { apiToken: API_TOKEN, accountId: ACCOUNT_ID },
      releaseWorkerMatch: true,
      siteSecrets: () => ({
        read: async (names) =>
          new Map(names.map((n) => [n, { value: `val-${n}`, valueVersion: 1 }])),
      }),
      fetchImpl: cf.fetchImpl as unknown as typeof fetch,
    });

    // 1. First deploy: assets-upload-session created an empty service (deployments: []).
    const first = await deployer.deploy({
      plan: planV1,
      manifest: manifestV1,
      artifactPrefix: PREFIX,
      storefrontId: "sf-1",
      releaseId: "rel-1",
      themeBuildId: "bld-1",
    });
    expect(first.success).toBe(true);
    expect(cf.calls.some((c) => c === "PUT /scripts/morph-theme-sf-1")).toBe(true);
    expect(cf.state.subdomainEnabled).toBe(false);
    expect(cf.state.previewsEnabled).toBe(false);
    // 5. Same bytes with different MIME/extension produced distinct keys (4 uploaded).
    expect(cf.state.uploadedHashesHistory[0]).toHaveLength(4);
    const sharedJsHash = sha256DerivedAssetHasher.deriveAssetHash({
      servedPath: "/shared.js",
      contentType: "application/javascript",
      sizeBytes: sharedBytes.byteLength,
      sha256: sha256Hex(sharedBytes),
    });
    const sharedTxtHash = sha256DerivedAssetHasher.deriveAssetHash({
      servedPath: "/shared.txt",
      contentType: "text/plain",
      sizeBytes: sharedBytes.byteLength,
      sha256: sha256Hex(sharedBytes),
    });
    expect(sharedJsHash).not.toBe(sharedTxtHash);
    expect(cf.state.uploadedAssets.has(sharedJsHash)).toBe(true);
    expect(cf.state.uploadedAssets.has(sharedTxtHash)).toBe(true);

    // 2. Repeat deploy: buckets [], 0 R2 reads for manifest.json AND 0 for client assets.
    r2V1.getCalls.length = 0;
    const repeat = await deployer.deploy({
      plan: planV1,
      manifest: manifestV1,
      artifactPrefix: PREFIX,
      storefrontId: "sf-1",
      releaseId: "rel-1-repeat",
      themeBuildId: "bld-1",
    });
    expect(repeat.success).toBe(true);
    expect(r2V1.getCalls).toEqual([`${PREFIX}/runtime/server/index.js`]);
    expect(cf.state.uploadedHashesHistory[1]).toEqual([]);

    // 3 & 4. Single-file modification (app.js) + file deletion (old.txt) + retired secret.
    const prefix2 = "storefronts/sf-1/themes/th-1/builds/bld-2";
    const buildV2Files = [
      { path: "runtime/server/index.js", contentType: "application/javascript", bytes: serverBytes },
      { path: "runtime/client/assets/app.js", contentType: "application/javascript", bytes: appV2 },
      { path: "runtime/client/shared.js", contentType: "application/javascript", bytes: sharedBytes },
      { path: "runtime/client/shared.txt", contentType: "text/plain", bytes: sharedBytes },
    ];
    const manifestV2 = makeManifest("bld-2", buildV2Files);
    const planV2 = makePlan({
      assets: buildV2Files.slice(1).map((f) => ({
        servedPath: "/" + f.path.slice("runtime/client/".length),
        artifactPath: f.path,
        contentType: f.contentType,
      })),
      site: { bindings: [], secretNames: [] },
    });
    const r2V2 = makeR2(
      Object.fromEntries(buildV2Files.map((f) => [`${prefix2}/${f.path}`, f.bytes])),
    );
    const deployerV2 = new CloudflareDirectUploadThemeWorkerDeployer({
      r2Bucket: r2V2.bucket,
      credentials: { apiToken: API_TOKEN, accountId: ACCOUNT_ID },
      releaseWorkerMatch: true,
      fetchImpl: cf.fetchImpl as unknown as typeof fetch,
    });
    const edited = await deployerV2.deploy({
      plan: planV2,
      manifest: manifestV2,
      artifactPrefix: prefix2,
      storefrontId: "sf-1",
      releaseId: "rel-2",
      themeBuildId: "bld-2",
    });
    expect(edited.success).toBe(true);
    expect(cf.state.uploadedHashesHistory[2]).toHaveLength(1);
    const v2Id = edited.success ? edited.deploymentId! : "";
    expect(Object.keys(cf.state.versions.get(v2Id)!.manifest)).not.toContain("/old.txt");

    // 6. Rollback to bld-1 WITHOUT retired secret: 0 uploaded bytes, no secret_text binding.
    const rollbackPlan: ThemeWorkerDeploymentPlan = {
      ...planV1,
      site: { bindings: [], secretNames: [] },
    };
    const rolledBack = await deployer.deploy({
      plan: rollbackPlan,
      manifest: manifestV1,
      artifactPrefix: PREFIX,
      storefrontId: "sf-1",
      releaseId: "rel-3-rollback",
      themeBuildId: "bld-1",
    });
    expect(rolledBack.success).toBe(true);
    expect(cf.state.uploadedHashesHistory[3]).toEqual([]);
    const rbId = rolledBack.success ? rolledBack.deploymentId! : "";
    expect(
      cf.state.versions.get(rbId)!.bindings.some((b) => b.type === "secret_text"),
    ).toBe(false);

    // 7. Asset cache expiry / eviction: Cloudflare forgets assets -> deployer re-uploads all 4.
    cf.state.uploadedAssets.clear();
    const afterEvict = await deployer.deploy({
      plan: rollbackPlan,
      manifest: manifestV1,
      artifactPrefix: PREFIX,
      storefrontId: "sf-1",
      releaseId: "rel-4-evict",
      themeBuildId: "bld-1",
    });
    expect(afterEvict.success).toBe(true);
    expect(cf.state.uploadedHashesHistory[4]).toHaveLength(4);
  });
});

describe("CloudflareDirectUploadThemeWorkerDeployer fail-closed security guards", () => {
  it("refuses activation on mismatched candidate version id, attached domain, persistent subdomain, or wrong active deployment", async () => {
    const appBytes = toBytes("console.log('x');");
    const serverBytes = toBytes("export default {};");
    const manifest = makeManifest("bld-1", [
      { path: "runtime/server/index.js", contentType: "application/javascript", bytes: serverBytes },
      { path: "runtime/client/assets/app.js", contentType: "application/javascript", bytes: appBytes },
    ]);
    const { bucket } = makeR2({
      [`${PREFIX}/runtime/server/index.js`]: serverBytes,
      [`${PREFIX}/runtime/client/assets/app.js`]: appBytes,
    });

    const runScenario = async (scenario: "bad-id" | "domain" | "subdomain" | "bad-dep") => {
      let deploymentsPostCalled = false;
      const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        const method = init?.method ?? "GET";
        if (url.endsWith("/assets-upload-session")) {
          return jsonResponse({ jwt: "jwt-1", buckets: [] });
        }
        if (method === "GET" && url.endsWith("/deployments")) {
          return jsonResponse({
            deployments: [
              {
                versions: [
                  {
                    version_id:
                      scenario === "bad-dep" && deploymentsPostCalled
                        ? "ver-wrong-active"
                        : "ver-prev",
                    percentage: scenario === "bad-dep" && deploymentsPostCalled ? 50 : 100,
                  },
                ],
              },
            ],
          });
        }
        if (method === "POST" && url.endsWith("/versions")) {
          return jsonResponse({ id: "ver-cand" });
        }
        if (method === "GET" && url.endsWith("/versions/ver-cand")) {
          return jsonResponse({
            id: scenario === "bad-id" ? "ver-other" : "ver-cand",
            resources: { bindings: [{ name: "ASSETS", type: "assets" }] },
          });
        }
        if (method === "POST" && url.endsWith("/deployments")) {
          deploymentsPostCalled = true;
          return jsonResponse({ id: "dep-2" });
        }
        if (url.endsWith("/subdomain")) {
          return jsonResponse({
            enabled: scenario === "subdomain",
            previews_enabled: false,
          });
        }
        if (url.includes("/domains?service=")) {
          return jsonResponse(scenario === "domain" ? [{ hostname: "leak.example.com" }] : []);
        }
        throw new Error(`Unexpected: ${method} ${url}`);
      });

      const deployer = new CloudflareDirectUploadThemeWorkerDeployer({
        r2Bucket: bucket,
        credentials: { apiToken: API_TOKEN, accountId: ACCOUNT_ID },
        fetchImpl: fetchMock as unknown as typeof fetch,
      });
      const result = await deployer.deploy({
        plan: makePlan(),
        manifest,
        artifactPrefix: PREFIX,
        storefrontId: "sf-1",
        releaseId: "rel-x",
        themeBuildId: "bld-1",
      });
      return { result, deploymentsPostCalled };
    };

    const badId = await runScenario("bad-id");
    expect(badId.deploymentsPostCalled).toBe(false);
    expect(badId.result).toMatchObject({ success: false, reason: "UPLOAD_REJECTED" });

    const domain = await runScenario("domain");
    expect(domain.result).toMatchObject({ success: false, reason: "UPLOAD_REJECTED" });

    const subdomain = await runScenario("subdomain");
    expect(subdomain.result).toMatchObject({ success: false, reason: "UPLOAD_REJECTED" });

    const badDep = await runScenario("bad-dep");
    expect(badDep.result).toMatchObject({ success: false, reason: "UPLOAD_REJECTED" });
  });

  it("supports custom pluggable assetHasher without changing deploy flow", async () => {
    const cf = createStatefulMockCloudflare();
    const serverBytes = toBytes("export default {};");
    const appBytes = toBytes("console.log('custom');");
    const customHasher: DirectUploadAssetHasher = {
      id: "custom-test-v1",
      deriveAssetHash: () => "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    };
    const { bucket } = makeR2({
      [`${PREFIX}/runtime/server/index.js`]: serverBytes,
      [`${PREFIX}/runtime/client/assets/app.js`]: appBytes,
    });
    const deployer = new CloudflareDirectUploadThemeWorkerDeployer({
      r2Bucket: bucket,
      credentials: { apiToken: API_TOKEN, accountId: ACCOUNT_ID },
      assetHasher: customHasher,
      fetchImpl: cf.fetchImpl as unknown as typeof fetch,
    });
    const result = await deployer.deploy({
      plan: makePlan(),
      manifest: makeManifest("bld-1", [
        { path: "runtime/server/index.js", contentType: "application/javascript", bytes: serverBytes },
        { path: "runtime/client/assets/app.js", contentType: "application/javascript", bytes: appBytes },
      ]),
      artifactPrefix: PREFIX,
      storefrontId: "sf-1",
      releaseId: "rel-custom",
      themeBuildId: "bld-1",
    });
    expect(result.success).toBe(true);
    expect(cf.state.uploadedAssets.has("aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa")).toBe(true);
  });
});
