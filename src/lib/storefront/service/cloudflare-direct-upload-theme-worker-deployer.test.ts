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
  lastPutMetadata: {
    main_module: string;
    bindings: Array<Record<string, unknown>>;
    assets?: { jwt?: string };
  } | null;
  lastPutModules: Map<string, string> | null;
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
    lastPutMetadata: null,
    lastPutModules: null,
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
      state.serviceCreated = true;
      const form = init?.body as FormData;
      const meta = JSON.parse(String(form.get("metadata"))) as {
        main_module: string;
        bindings: Array<Record<string, unknown>>;
        assets?: { jwt?: string };
      };
      const putModules = new Map<string, string>();
      for (const [key, val] of form.entries()) {
        if (key === "metadata") continue;
        putModules.set(key, await (val as File).text());
      }
      state.lastPutMetadata = meta;
      state.lastPutModules = putModules;
      const id = await saveVersionFromForm(form);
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

  // One R2 answer takes about 0.2 s. Asked for one after another, the 599
  // files of a package change took 123 s of a publish (staging, 2026-12-23).
  describe("with a look-ahead", () => {
    const manyParts = (sizes: readonly number[], failAt = -1) => {
      let waiting = 0;
      let peakWaiting = 0;
      const opened: number[] = [];
      const parts = sizes.map((sizeBytes, index) => {
        const bytes = new Uint8Array(sizeBytes).fill(index % 251);
        return {
          name: `part-${index}`,
          contentType: "application/octet-stream",
          sizeBytes,
          expectedSha256: sha256Hex(bytes),
          openBody: async () => {
            opened.push(index);
            peakWaiting = Math.max(peakWaiting, ++waiting);
            // The first of each group answers last: order must not depend on it.
            await new Promise((resolve) => setTimeout(resolve, index % 4 === 0 ? 6 : 1));
            waiting -= 1;
            if (index === failAt) throw new Error("R2 answered 503");
            return new Response(bytes).body!;
          },
        };
      });
      return { parts, opened, peak: () => peakWaiting };
    };

    it("asks for the next small parts early, a bounded number at once, and sends them in order", async () => {
      const sizes = Array.from({ length: 23 }, (_, index) => 100 + index);
      const { parts, opened, peak } = manyParts(sizes);
      const multipart = createStreamingBase64MultipartBody(parts, "morph-ahead", {
        parts: 5,
        bytes: 4096,
      });
      expect(opened).toEqual([]);
      const raw = await new Response(multipart.body).arrayBuffer();
      expect(raw.byteLength).toBe(multipart.contentLength);
      expect(peak()).toBe(5);
      expect([...opened].sort((a, b) => a - b)).toEqual(sizes.map((_, index) => index));
      const form = await new Response(raw, {
        headers: { "Content-Type": multipart.contentType },
      }).formData();
      expect([...form.keys()]).toEqual(parts.map((part) => part.name));
      for (const [index, part] of parts.entries()) {
        const sent = Buffer.from(await (form.get(part.name) as File).text(), "base64");
        expect(sent.byteLength).toBe(sizes[index]);
        expect(sha256Hex(new Uint8Array(sent))).toBe(part.expectedSha256);
      }
    });

    it("holds no more than its byte budget and never holds a part larger than it", async () => {
      const { parts, opened } = manyParts([10, 600, 600, 5000, 10, 10]);
      const multipart = createStreamingBase64MultipartBody(parts, "morph-budget", {
        parts: 5,
        bytes: 1000,
      });
      const reader = multipart.body.getReader();
      await reader.read(); // part 0's header
      await reader.read(); // part 0's bytes
      // Part 2 would pass the budget beside part 1; part 3 passes it alone.
      expect(opened).toEqual([0, 1]);
      while (!(await reader.read()).done);
      expect([...opened].sort()).toEqual([0, 1, 2, 3, 4, 5]);
    });

    it("fails on a part that could not be read, and asks for nothing after a cancel", async () => {
      const failing = manyParts([10, 10, 10, 10], 2);
      await expect(
        new Response(
          createStreamingBase64MultipartBody(failing.parts, "morph-fail", {
            parts: 5,
            bytes: 4096,
          }).body,
        ).arrayBuffer(),
      ).rejects.toThrow("R2 answered 503");

      const cancelled = manyParts(Array.from({ length: 20 }, () => 10), 3);
      const reader = createStreamingBase64MultipartBody(cancelled.parts, "morph-stop", {
        parts: 5,
        bytes: 4096,
      }).body.getReader();
      await reader.read();
      await reader.read();
      await reader.cancel("client aborted");
      const asked = cancelled.opened.length;
      expect(asked).toBeLessThanOrEqual(6);
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(cancelled.opened).toHaveLength(asked);
    });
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

it("reads referenced Worker modules and client assets from their immutable origin build", async () => {
  const cf = createStatefulMockCloudflare();
  const server = toBytes("export default { fetch() { return new Response('origin'); } };");
  const client = toBytes("console.log('origin asset');");
  const files = [
    { path: "runtime/server/index.js", contentType: "application/javascript", bytes: server },
    { path: "runtime/client/assets/app.js", contentType: "application/javascript", bytes: client },
  ];
  const manifest = makeManifest("bld-next", files);
  manifest.files = manifest.files.map((file) => ({ ...file, storedBuildId: "bld-origin" }));
  const plan = makePlan({
    modules: [{ modulePath: "index.js", artifactPath: "runtime/server/index.js",
      contentType: "application/javascript", storedBuildId: "bld-origin" }],
    assets: [{ servedPath: "/assets/app.js", artifactPath: "runtime/client/assets/app.js",
      contentType: "application/javascript", storedBuildId: "bld-origin" }],
  });
  const originPrefix = "storefronts/sf-1/themes/th-1/builds/bld-origin";
  const r2 = makeR2({
    [`${originPrefix}/runtime/server/index.js`]: server,
    [`${originPrefix}/runtime/client/assets/app.js`]: client,
  });
  const deployer = new CloudflareDirectUploadThemeWorkerDeployer({
    r2Bucket: r2.bucket,
    credentials: { apiToken: API_TOKEN, accountId: ACCOUNT_ID },
    fetchImpl: cf.fetchImpl as unknown as typeof fetch,
  });
  const info = vi.spyOn(console, "info").mockImplementation(() => {});
  try {
    const result = await deployer.deploy({
      plan, manifest, artifactPrefix: PREFIX,
      storefrontId: "sf-1", releaseId: "rel-ref", themeBuildId: "bld-next",
    });
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(r2.getCalls).toContain(`${originPrefix}/runtime/server/index.js`);
    expect(r2.getCalls).toContain(`${originPrefix}/runtime/client/assets/app.js`);
    expect(r2.getCalls).not.toContain(`${PREFIX}/runtime/server/index.js`);
    expect(cf.state.versions.get(result.deploymentId!)?.modules.get("index.js"))
      .toBe(new TextDecoder().decode(server));
  } finally {
    info.mockRestore();
  }
});

it("uploads the Worker modules of the server output and leaves the other files out", async () => {
  // A Start build writes the stylesheet its server code only names by address
  // into the server directory. Cloudflare refuses a version that holds one.
  const cf = createStatefulMockCloudflare();
  const uploadedTypes = new Map<string, string>();
  const fetchImpl = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    if (/\/versions(\?|$)/.test(String(input)) && init?.body instanceof FormData) {
      for (const [name, value] of init.body.entries()) {
        if (value instanceof File && name !== "metadata") uploadedTypes.set(name, value.type);
      }
    }
    return cf.fetchImpl(input, init);
  });
  const files = [
    ["index.js", "application/javascript", "export default { fetch() { return new Response('ok'); } };"],
    ["assets/router.js", "application/javascript", "export const css = '/assets/router.css';"],
    ["assets/router.css", "text/css", "body{color:red}"],
    ["assets/logo.png", "image/png", "png"],
    ["assets/router.js.map", "application/json", "{}"],
    ["assets/query.sql", "application/octet-stream", "select 1"],
    ["assets/data.json", "application/json", "{}"],
    ["assets/engine.wasm", "application/wasm", "wasm"],
  ].map(([path, contentType, text]) => ({
    path: `runtime/server/${path}`,
    contentType: contentType!,
    bytes: toBytes(text!),
  }));
  const deployer = new CloudflareDirectUploadThemeWorkerDeployer({
    r2Bucket: makeR2(Object.fromEntries(files.map((f) => [`${PREFIX}/${f.path}`, f.bytes])))
      .bucket,
    credentials: { apiToken: API_TOKEN, accountId: ACCOUNT_ID },
    fetchImpl: fetchImpl as unknown as typeof fetch,
  });
  const info = vi.spyOn(console, "info").mockImplementation(() => {});
  try {
    const result = await deployer.deploy({
      plan: makePlan({
        modules: files.map((f) => ({
          modulePath: f.path.slice("runtime/server/".length),
          artifactPath: f.path,
          contentType: f.contentType,
        })),
        assets: [],
      }),
      manifest: makeManifest("bld-1", files),
      artifactPrefix: PREFIX,
      storefrontId: "sf-1",
      releaseId: "rel-1",
      themeBuildId: "bld-1",
    });
    expect(result.success).toBe(true);
    expect(Object.fromEntries(uploadedTypes)).toEqual({
      "index.js": "application/javascript+module",
      "assets/router.js": "application/javascript+module",
      "assets/query.sql": "text/plain",
      "assets/data.json": "application/json",
      "assets/engine.wasm": "application/wasm",
    });
  } finally {
    info.mockRestore();
  }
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

    // 1. First deploy: initializes with an inert 404 stub, disables subdomain &
    // preview URLs, then uploads and activates the real Theme Worker via
    // /versions -> /deployments.
    const infoSpy = vi.spyOn(console, "info").mockImplementation(() => {});
    try {
      const first = await deployer.deploy({
        plan: planV1,
        manifest: manifestV1,
        artifactPrefix: PREFIX,
        storefrontId: "sf-1",
        releaseId: "rel-1",
        themeBuildId: "bld-1",
      });
      expect(first.success).toBe(true);
      const putIdx = cf.calls.indexOf("PUT /scripts/morph-theme-sf-1");
      const disableSubIdx = cf.calls.indexOf("POST /scripts/morph-theme-sf-1/subdomain");
      const firstVerIdx = cf.calls.indexOf("POST /scripts/morph-theme-sf-1/versions");
      expect(putIdx).toBeGreaterThan(-1);
      expect(disableSubIdx).toBeGreaterThan(putIdx);
      expect(firstVerIdx).toBeGreaterThan(disableSubIdx);
      expect(cf.state.lastPutMetadata?.bindings).toEqual([]);
      expect(cf.state.lastPutMetadata?.assets).toBeUndefined();
      expect([...(cf.state.lastPutModules?.keys() ?? [])]).toEqual(["index.js"]);
      expect(cf.state.lastPutModules?.get("index.js")).toContain("status: 404");
      expect(cf.state.lastPutModules?.get("index.js")).not.toContain("return new Response('ok')");
      expect(cf.state.subdomainEnabled).toBe(false);
      expect(cf.state.previewsEnabled).toBe(false);
      const firstLogRaw = infoSpy.mock.calls.at(-1)?.[0];
      expect(typeof firstLogRaw).toBe("string");
      expect(firstLogRaw).not.toContain("val-OLD_KEY");
      expect(firstLogRaw).not.toContain(API_TOKEN);
      expect(JSON.parse(String(firstLogRaw))).toMatchObject({
        event: "theme_worker_direct_upload",
        scriptName: "morph-theme-sf-1",
        themeBuildId: "bld-1",
        isFirstDeploy: true,
        plannedAssets: 4,
        uploadedAssets: 4,
      });
    } finally {
      infoSpy.mockRestore();
    }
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
      let versionsPostCalled = false;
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
          versionsPostCalled = true;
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
      return { result, versionsPostCalled, deploymentsPostCalled };
    };

    const badId = await runScenario("bad-id");
    expect(badId.versionsPostCalled).toBe(true);
    expect(badId.deploymentsPostCalled).toBe(false);
    expect(badId.result).toMatchObject({ success: false, reason: "UPLOAD_REJECTED" });

    const domain = await runScenario("domain");
    expect(domain.versionsPostCalled).toBe(false);
    expect(domain.deploymentsPostCalled).toBe(false);
    expect(domain.result).toMatchObject({ success: false, reason: "UPLOAD_REJECTED" });

    const subdomain = await runScenario("subdomain");
    expect(subdomain.versionsPostCalled).toBe(false);
    expect(subdomain.deploymentsPostCalled).toBe(false);
    expect(subdomain.result).toMatchObject({ success: false, reason: "UPLOAD_REJECTED" });

    const badDep = await runScenario("bad-dep");
    expect(badDep.versionsPostCalled).toBe(true);
    expect(badDep.deploymentsPostCalled).toBe(true);
    expect(badDep.result).toMatchObject({ success: false, reason: "UPLOAD_REJECTED" });
  });

  it("fails closed on malformed Cloudflare API envelopes and deployments listings without activating", async () => {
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

    const malformedCases: Array<{ name: string; response: () => Response }> = [
      {
        name: "non-JSON 200",
        response: () => new Response("<html>ok</html>", { status: 200 }),
      },
      {
        name: "JSON array envelope",
        response: () => new Response("[]", { status: 200 }),
      },
      {
        name: "missing success: true",
        response: () =>
          new Response(JSON.stringify({ result: { deployments: [] } }), { status: 200 }),
      },
      {
        name: "missing result field",
        response: () =>
          new Response(JSON.stringify({ success: true, errors: [] }), { status: 200 }),
      },
      {
        name: "200 result: null",
        response: () => jsonResponse(null),
      },
      {
        name: "404 non-JSON HTML",
        response: () => new Response("<html>not found</html>", { status: 404 }),
      },
      {
        name: "404 unexpected error code",
        response: () => errorResponse(10000, "Authentication error", 404),
      },
      {
        name: "404 success: true with 10007",
        response: () =>
          new Response(
            JSON.stringify({
              success: true,
              errors: [{ code: 10007, message: "Not found" }],
              result: null,
            }),
            { status: 404 },
          ),
      },
      {
        name: "deployments object missing deployments array",
        response: () => jsonResponse({}),
      },
      {
        name: "deployments field not an array",
        response: () => jsonResponse({ deployments: "invalid" }),
      },
    ];

    for (const testCase of malformedCases) {
      const activationCalls: string[] = [];
      const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        const method = init?.method ?? "GET";
        if (
          (method === "PUT" && /\/scripts\/[^/]+$/.test(url)) ||
          (method === "POST" && (url.endsWith("/versions") || url.endsWith("/deployments")))
        ) {
          activationCalls.push(`${method} ${url}`);
        }
        if (method === "POST" && url.endsWith("/assets-upload-session")) {
          return jsonResponse({ jwt: "jwt-1", buckets: [] });
        }
        if (method === "GET" && url.endsWith("/deployments")) {
          return testCase.response();
        }
        throw new Error(`Unexpected (${testCase.name}): ${method} ${url}`);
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
        releaseId: `rel-malformed-${testCase.name}`,
        themeBuildId: "bld-1",
      });
      expect(result, testCase.name).toMatchObject({
        success: false,
        reason: "UPLOAD_REJECTED",
      });
      expect(activationCalls, testCase.name).toEqual([]);
    }
  });

  it("refuses activation on invalid subdomain response shape, persistent previews_enabled, or binding mismatch", async () => {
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

    const cases = ["bad-subdomain-shape", "previews-enabled", "binding-mismatch"] as const;
    for (const mode of cases) {
      let versionsPostCalled = false;
      let deploymentsPostCalled = false;
      const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        const method = init?.method ?? "GET";
        if (url.endsWith("/assets-upload-session")) {
          return jsonResponse({ jwt: "jwt-1", buckets: [] });
        }
        if (method === "GET" && url.endsWith("/deployments")) {
          return jsonResponse({
            deployments: [{ versions: [{ version_id: "ver-prev", percentage: 100 }] }],
          });
        }
        if (method === "POST" && url.endsWith("/versions")) {
          versionsPostCalled = true;
          return jsonResponse({ id: "ver-cand" });
        }
        if (method === "GET" && url.endsWith("/versions/ver-cand")) {
          return jsonResponse({
            id: "ver-cand",
            resources: {
              bindings:
                mode === "binding-mismatch"
                  ? [
                      { name: "ASSETS", type: "assets" },
                      { name: "STALE_SECRET", type: "secret_text" },
                    ]
                  : [{ name: "ASSETS", type: "assets" }],
            },
          });
        }
        if (method === "POST" && url.endsWith("/deployments")) {
          deploymentsPostCalled = true;
          return jsonResponse({ id: "dep-2" });
        }
        if (url.endsWith("/subdomain")) {
          if (mode === "bad-subdomain-shape") {
            return jsonResponse({ enabled: "false", previews_enabled: false });
          }
          return jsonResponse({
            enabled: false,
            previews_enabled: mode === "previews-enabled",
          });
        }
        if (url.includes("/domains?service=")) {
          return jsonResponse([]);
        }
        throw new Error(`Unexpected (${mode}): ${method} ${url}`);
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
        releaseId: `rel-${mode}`,
        themeBuildId: "bld-1",
      });
      expect(versionsPostCalled, mode).toBe(mode === "binding-mismatch");
      expect(deploymentsPostCalled, mode).toBe(false);
      expect(result, mode).toMatchObject({ success: false, reason: "UPLOAD_REJECTED" });
    }
  });

  it("refuses activation on pre-activation exposure drift after a clean pre-upload check", async () => {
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

    for (const drift of ["subdomain", "previews", "domain"] as const) {
      let versionUploaded = false;
      let deploymentsPostCalled = false;
      const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        const method = init?.method ?? "GET";
        if (url.endsWith("/assets-upload-session")) {
          return jsonResponse({ jwt: "jwt-1", buckets: [] });
        }
        if (method === "GET" && url.endsWith("/deployments")) {
          return jsonResponse({
            deployments: [{ versions: [{ version_id: "ver-prev", percentage: 100 }] }],
          });
        }
        if (method === "POST" && url.endsWith("/versions")) {
          versionUploaded = true;
          return jsonResponse({ id: "ver-cand" });
        }
        if (method === "GET" && url.endsWith("/versions/ver-cand")) {
          return jsonResponse({
            id: "ver-cand",
            resources: { bindings: [{ name: "ASSETS", type: "assets" }] },
          });
        }
        if (method === "POST" && url.endsWith("/deployments")) {
          deploymentsPostCalled = true;
          return jsonResponse({ id: "dep-2" });
        }
        if (url.endsWith("/subdomain")) {
          return jsonResponse({
            enabled: versionUploaded && drift === "subdomain",
            previews_enabled: versionUploaded && drift === "previews",
          });
        }
        if (url.includes("/domains?service=")) {
          return jsonResponse(
            versionUploaded && drift === "domain" ? [{ hostname: "drift.example.com" }] : [],
          );
        }
        throw new Error(`Unexpected (${drift}): ${method} ${url}`);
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
        releaseId: `rel-drift-${drift}`,
        themeBuildId: "bld-1",
      });
      expect(versionUploaded, drift).toBe(true);
      expect(deploymentsPostCalled, drift).toBe(false);
      expect(result, drift).toMatchObject({ success: false, reason: "UPLOAD_REJECTED" });
    }
  });

  it("asks what does not depend on another answer together, and activates only after all of them", async () => {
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
    let stage: "before" | "candidate" | "active" = "before";
    const open = new Set<string>();
    const together: Record<string, string[]> = {};
    const openAtActivation: string[] = [];
    const answer = (method: string, url: string): Response => {
      if (url.endsWith("/assets-upload-session")) {
        return jsonResponse({ jwt: "jwt-1", buckets: [] });
      }
      if (method === "GET" && url.endsWith("/deployments")) {
        const version_id = stage === "active" ? "ver-cand" : "ver-prev";
        return jsonResponse({
          deployments: [{ versions: [{ version_id, percentage: 100 }] }],
        });
      }
      if (method === "POST" && url.endsWith("/versions")) {
        stage = "candidate";
        return jsonResponse({ id: "ver-cand" });
      }
      if (url.endsWith("/versions/ver-cand")) {
        return jsonResponse({
          id: "ver-cand",
          resources: { bindings: [{ name: "ASSETS", type: "assets" }] },
        });
      }
      if (method === "POST" && url.endsWith("/deployments")) {
        openAtActivation.push(...open);
        stage = "active";
        return jsonResponse({ id: "dep-2" });
      }
      if (url.endsWith("/subdomain")) {
        return jsonResponse({ enabled: false, previews_enabled: false });
      }
      if (url.includes("/domains?service=")) return jsonResponse([]);
      throw new Error(`Unexpected: ${method} ${url}`);
    };
    const fetchImpl = async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      const name = url.split("/").at(-1)!.split("?")[0]!;
      const response = answer(method, url);
      if (method !== "GET") return response;
      open.add(name);
      const seen = together[stage] ?? [];
      if (open.size > seen.length) together[stage] = [...open].sort();
      await new Promise((resolve) => setTimeout(resolve, 5));
      open.delete(name);
      return response;
    };
    const result = await new CloudflareDirectUploadThemeWorkerDeployer({
      r2Bucket: bucket,
      credentials: { apiToken: API_TOKEN, accountId: ACCOUNT_ID },
      fetchImpl: fetchImpl as unknown as typeof fetch,
    }).deploy({
      plan: makePlan(),
      manifest,
      artifactPrefix: PREFIX,
      storefrontId: "sf-1",
      releaseId: "rel-together",
      themeBuildId: "bld-1",
    });
    expect(result).toMatchObject({ success: true });
    expect(together.candidate).toEqual(["domains", "subdomain", "ver-cand"]);
    expect(together.active).toEqual(["deployments", "domains", "subdomain"]);
    expect(openAtActivation).toEqual([]);
  });

  it("rejects post-activation public exposure regression after a clean pre-activation check", async () => {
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

    for (const regression of ["subdomain", "previews", "domain"] as const) {
      let activated = false;
      const calls: string[] = [];
      const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        const method = init?.method ?? "GET";
        calls.push(
          `${method} ${url.replace(`https://api.cloudflare.com/client/v4/accounts/${ACCOUNT_ID}/workers`, "")}`,
        );
        if (url.endsWith("/assets-upload-session")) {
          return jsonResponse({ jwt: "jwt-1", buckets: [] });
        }
        if (method === "GET" && url.endsWith("/deployments")) {
          return jsonResponse({
            deployments: [
              {
                versions: [
                  {
                    version_id: activated ? "ver-cand" : "ver-prev",
                    percentage: 100,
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
            id: "ver-cand",
            resources: { bindings: [{ name: "ASSETS", type: "assets" }] },
          });
        }
        if (method === "POST" && url.endsWith("/deployments")) {
          activated = true;
          return jsonResponse({ id: "dep-2" });
        }
        if (url.endsWith("/subdomain")) {
          return jsonResponse({
            enabled: activated && regression === "subdomain",
            previews_enabled: activated && regression === "previews",
          });
        }
        if (url.includes("/domains?service=")) {
          return jsonResponse(
            activated && regression === "domain" ? [{ hostname: "leak.example.com" }] : [],
          );
        }
        throw new Error(`Unexpected (${regression}): ${method} ${url}`);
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
        releaseId: `rel-regress-${regression}`,
        themeBuildId: "bld-1",
      });
      expect(activated, regression).toBe(true);
      expect(result, regression).toMatchObject({ success: false, reason: "UPLOAD_REJECTED" });
      const versionIdx = calls.indexOf("POST /scripts/morph-theme-sf-1/versions");
      const deployIdx = calls.indexOf("POST /scripts/morph-theme-sf-1/deployments");
      const preUploadCheckIdx = calls.indexOf("GET /scripts/morph-theme-sf-1/subdomain");
      const postCheckIdx = calls.lastIndexOf("GET /scripts/morph-theme-sf-1/subdomain");
      const preDeployCheckIdx = calls.findIndex(
        (c, idx) => idx > versionIdx && idx < deployIdx && c === "GET /scripts/morph-theme-sf-1/subdomain",
      );
      expect(preUploadCheckIdx, regression).toBeGreaterThan(-1);
      expect(preUploadCheckIdx, regression).toBeLessThan(versionIdx);
      expect(preDeployCheckIdx, regression).toBeGreaterThan(versionIdx);
      expect(postCheckIdx, regression).toBeGreaterThan(deployIdx);
    }
  });

  it("verifies Worker module size, SHA-256, R2 checksum, and manifest presence before any upload or activation", async () => {
    const serverBytes = toBytes("export default {};");
    const appBytes = toBytes("console.log('x');");
    const serverKey = `${PREFIX}/runtime/server/index.js`;
    const appKey = `${PREFIX}/runtime/client/assets/app.js`;
    const baseManifest = makeManifest("bld-1", [
      { path: "runtime/server/index.js", contentType: "application/javascript", bytes: serverBytes },
      { path: "runtime/client/assets/app.js", contentType: "application/javascript", bytes: appBytes },
    ]);

    const cases: Array<{
      name: string;
      manifest: CanonicalThemeBuildManifest;
      bucket: R2BucketLike;
    }> = [
      {
        name: "missing module manifest entry",
        manifest: makeManifest("bld-1", [
          { path: "runtime/client/assets/app.js", contentType: "application/javascript", bytes: appBytes },
        ]),
        bucket: makeR2({ [serverKey]: serverBytes, [appKey]: appBytes }).bucket,
      },
      {
        name: "module SHA-256 mismatch",
        manifest: baseManifest,
        bucket: makeR2({
          [serverKey]: toBytes("export default 1;".padEnd(serverBytes.byteLength, " ")),
          [appKey]: appBytes,
        }).bucket,
      },
      {
        name: "module size mismatch",
        manifest: {
          ...baseManifest,
          files: baseManifest.files.map((f) =>
            f.path === "runtime/server/index.js" ? { ...f, sizeBytes: f.sizeBytes + 5 } : f,
          ),
        },
        bucket: makeR2({ [serverKey]: serverBytes, [appKey]: appBytes }).bucket,
      },
      {
        name: "module R2 stored checksum mismatch",
        manifest: baseManifest,
        bucket: {
          get: vi.fn(async (key: string) => {
            const bytes = key === serverKey ? serverBytes : appBytes;
            return {
              size: bytes.byteLength,
              body: new ReadableStream<Uint8Array>({
                start(controller) {
                  controller.enqueue(bytes.slice());
                  controller.close();
                },
              }),
              text: async () => new TextDecoder().decode(bytes),
              arrayBuffer: async () => bytes.slice().buffer,
              checksums: {
                sha256: key === serverKey ? "0".repeat(64) : sha256Hex(bytes),
              },
            };
          }),
        } as unknown as R2BucketLike,
      },
    ];

    for (const testCase of cases) {
      const activationCalls: string[] = [];
      const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        const method = init?.method ?? "GET";
        if (
          (method === "PUT" && /\/scripts\/[^/]+$/.test(url)) ||
          (method === "POST" && (url.endsWith("/versions") || url.endsWith("/deployments")))
        ) {
          activationCalls.push(`${method} ${url}`);
        }
        if (method === "POST" && url.endsWith("/assets-upload-session")) {
          return jsonResponse({ jwt: "jwt-1", buckets: [] });
        }
        throw new Error(`Unexpected (${testCase.name}): ${method} ${url}`);
      });

      const deployer = new CloudflareDirectUploadThemeWorkerDeployer({
        r2Bucket: testCase.bucket,
        credentials: { apiToken: API_TOKEN, accountId: ACCOUNT_ID },
        fetchImpl: fetchMock as unknown as typeof fetch,
      });
      const result = await deployer.deploy({
        plan: makePlan(),
        manifest: testCase.manifest,
        artifactPrefix: PREFIX,
        storefrontId: "sf-1",
        releaseId: `rel-mod-${testCase.name}`,
        themeBuildId: "bld-1",
      });
      expect(result, testCase.name).toMatchObject({
        success: false,
        reason: "ARTIFACT_UNREADABLE",
      });
      expect(fetchMock, testCase.name).not.toHaveBeenCalled();
      expect(activationCalls, testCase.name).toEqual([]);
    }
  });

  it("lets a version be tried beside the live one, which keeps every visitor", async () => {
    const serverBytes = toBytes("export default {};");
    const cf = createStatefulMockCloudflare();
    cf.state.serviceCreated = true;
    cf.state.deployments = [
      { versions: [{ version_id: "ver-live", percentage: 100 }] },
    ];
    const { bucket } = makeR2({
      [`${PREFIX}/runtime/server/index.js`]: serverBytes,
    });
    const prepared = await new CloudflareDirectUploadThemeWorkerDeployer({
      r2Bucket: bucket,
      credentials: { apiToken: API_TOKEN, accountId: ACCOUNT_ID },
      fetchImpl: cf.fetchImpl as unknown as typeof fetch,
    }).prepare({
      plan: { ...makePlan(), assets: [] },
      manifest: makeManifest("bld-1", [
        { path: "runtime/server/index.js", contentType: "application/javascript", bytes: serverBytes },
      ]),
      artifactPrefix: PREFIX,
      storefrontId: "sf-1",
      releaseId: "rel-1",
      themeBuildId: "bld-1",
    });
    if (!prepared.success) throw new Error(prepared.message);

    const trial = await prepared.openTrial!();
    const opened = cf.state.deployments[0]!.versions;
    expect(opened[0]).toEqual({ version_id: "ver-live", percentage: 100 });
    expect(opened[1]!.percentage).toBe(0);
    expect(trial!.headers).toEqual({
      "Cloudflare-Workers-Version-Overrides": `morph-theme-sf-1="${opened[1]!.version_id}"`,
    });

    await trial!.close();
    expect(cf.state.deployments[0]!.versions).toEqual([
      { version_id: "ver-live", percentage: 100 },
    ]);
    expect((await prepared.activate()).success).toBe(true);
    expect(cf.state.deployments[0]!.versions).toEqual([
      { version_id: opened[1]!.version_id, percentage: 100 },
    ]);
  });

  it("gives a version a path the live one does not have, even where the Worker runs first", async () => {
    const serverBytes = toBytes("export default {};");
    const appBytes = toBytes("console.log('same as before');");
    const cf = createStatefulMockCloudflare();
    cf.state.serviceCreated = true;
    cf.state.deployments = [
      { versions: [{ version_id: "ver-live", percentage: 100 }] },
    ];
    const { bucket } = makeR2({
      [`${PREFIX}/runtime/server/index.js`]: serverBytes,
      [`${PREFIX}/runtime/client/assets/app.js`]: appBytes,
    });
    const prepared = await new CloudflareDirectUploadThemeWorkerDeployer({
      r2Bucket: bucket,
      credentials: { apiToken: API_TOKEN, accountId: ACCOUNT_ID },
      fetchImpl: cf.fetchImpl as unknown as typeof fetch,
    }).prepare({
      plan: { ...makePlan(), runWorkerFirst: ["/*"] },
      manifest: makeManifest("bld-1", [
        { path: "runtime/server/index.js", contentType: "application/javascript", bytes: serverBytes },
        { path: "runtime/client/assets/app.js", contentType: "application/javascript", bytes: appBytes },
      ]),
      artifactPrefix: PREFIX,
      storefrontId: "sf-1",
      releaseId: "rel-1",
      themeBuildId: "bld-1",
    });
    if (!prepared.success) throw new Error(prepared.message);

    const proofPath = "/__morph_version/bld-1";
    expect((await prepared.openTrial!())!.proofPath).toBe(proofPath);
    const calls = cf.fetchImpl.mock.calls as unknown as [string, RequestInit][];
    const session = calls.find(([url]) =>
      String(url).endsWith("/assets-upload-session"),
    )!;
    const { manifest } = JSON.parse(String(session[1].body)) as {
      manifest: Record<string, unknown>;
    };
    expect(manifest[proofPath]).toEqual(manifest["/assets/app.js"]);
    const upload = calls.find(
      ([url, init]) => String(url).endsWith("/versions") && init?.method === "POST",
    )!;
    const metadata = JSON.parse(
      String((upload[1].body as FormData).get("metadata")),
    ) as { assets: { config: { run_worker_first: string[] } } };
    expect(metadata.assets.config.run_worker_first).toEqual([
      "/*",
      `!${proofPath}`,
    ]);
  });

  it("puts the first deploy's stub, which serves at once, only after the switch begins", async () => {
    const serverBytes = toBytes("export default {};");
    const appBytes = toBytes("console.log('first');");
    const prepareWith = async (beginSwitch: () => Promise<void>) => {
      const cf = createStatefulMockCloudflare();
      cf.state.serviceCreated = true;
      const { bucket } = makeR2({
        [`${PREFIX}/runtime/server/index.js`]: serverBytes,
        [`${PREFIX}/runtime/client/assets/app.js`]: appBytes,
      });
      const deployer = new CloudflareDirectUploadThemeWorkerDeployer({
        r2Bucket: bucket,
        credentials: { apiToken: API_TOKEN, accountId: ACCOUNT_ID },
        fetchImpl: cf.fetchImpl as unknown as typeof fetch,
      });
      const result = await deployer.prepare({
        plan: makePlan(),
        manifest: makeManifest("bld-1", [
          { path: "runtime/server/index.js", contentType: "application/javascript", bytes: serverBytes },
          { path: "runtime/client/assets/app.js", contentType: "application/javascript", bytes: appBytes },
        ]),
        artifactPrefix: PREFIX,
        storefrontId: "sf-1",
        releaseId: "rel-first",
        themeBuildId: "bld-1",
        beginSwitch: async () => {
          cf.calls.push("BEGIN SWITCH");
          await beginSwitch();
        },
      });
      return { result, calls: cf.calls };
    };

    const held = await prepareWith(async () => {});
    expect(held.result.success).toBe(true);
    expect(held.calls.indexOf("BEGIN SWITCH")).toBeGreaterThan(-1);
    expect(held.calls.indexOf("BEGIN SWITCH")).toBeLessThan(
      held.calls.indexOf("PUT /scripts/morph-theme-sf-1"),
    );

    const lost = await prepareWith(async () => {
      throw new Error("lease lost");
    });
    expect(lost.result.success).toBe(false);
    expect(lost.calls.at(-1)).toBe("BEGIN SWITCH");
  });

  it("initializes first deploys safely with an inert 404 stub for both empty services and 0-asset Workers", async () => {
    const serverBytes = toBytes("export default {};");
    const appBytes = toBytes("console.log('first');");

    // (a) Empty service created by assets-upload-session: inert stub PUT,
    // enforcePrivateOnly disables subdomain/previews BEFORE POST /versions,
    // then real Worker activates via POST /deployments.
    {
      const cf = createStatefulMockCloudflare();
      cf.state.serviceCreated = true;
      const { bucket } = makeR2({
        [`${PREFIX}/runtime/server/index.js`]: serverBytes,
        [`${PREFIX}/runtime/client/assets/app.js`]: appBytes,
      });
      const deployer = new CloudflareDirectUploadThemeWorkerDeployer({
        r2Bucket: bucket,
        credentials: { apiToken: API_TOKEN, accountId: ACCOUNT_ID },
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
        releaseId: "rel-first-empty",
        themeBuildId: "bld-1",
      });
      expect(result.success).toBe(true);
      const putIdx = cf.calls.indexOf("PUT /scripts/morph-theme-sf-1");
      const disableSubIdx = cf.calls.indexOf("POST /scripts/morph-theme-sf-1/subdomain");
      const verIdx = cf.calls.indexOf("POST /scripts/morph-theme-sf-1/versions");
      const depIdx = cf.calls.indexOf("POST /scripts/morph-theme-sf-1/deployments");
      const lastSubIdx = cf.calls.lastIndexOf("GET /scripts/morph-theme-sf-1/subdomain");
      expect(putIdx).toBeGreaterThan(-1);
      expect(disableSubIdx).toBeGreaterThan(putIdx);
      expect(verIdx).toBeGreaterThan(disableSubIdx);
      expect(depIdx).toBeGreaterThan(verIdx);
      expect(lastSubIdx).toBeGreaterThan(depIdx);
      expect(cf.state.lastPutMetadata?.bindings).toEqual([]);
      expect(cf.state.lastPutMetadata?.assets).toBeUndefined();
      expect(cf.state.lastPutModules?.get("index.js")).toContain("status: 404");
    }

    // (b) Empty service with attached domain fails BEFORE PUT /scripts.
    {
      const cf = createStatefulMockCloudflare();
      cf.state.serviceCreated = true;
      cf.state.domains = [{ hostname: "preexisting.example.com" }];
      const { bucket } = makeR2({
        [`${PREFIX}/runtime/server/index.js`]: serverBytes,
        [`${PREFIX}/runtime/client/assets/app.js`]: appBytes,
      });
      const deployer = new CloudflareDirectUploadThemeWorkerDeployer({
        r2Bucket: bucket,
        credentials: { apiToken: API_TOKEN, accountId: ACCOUNT_ID },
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
        releaseId: "rel-first-empty-domain",
        themeBuildId: "bld-1",
      });
      expect(result).toMatchObject({ success: false, reason: "UPLOAD_REJECTED" });
      expect(cf.calls.some((c) => c === "PUT /scripts/morph-theme-sf-1")).toBe(false);
      expect(cf.calls.some((c) => c === "POST /scripts/morph-theme-sf-1/versions")).toBe(false);
      expect(cf.calls.some((c) => c === "POST /scripts/morph-theme-sf-1/deployments")).toBe(false);
    }

    // (c) 0-asset Worker (genuine 404 10007): checks GET /domains BEFORE PUT stub,
    // disables subdomain/previews BEFORE POST /versions, activates via POST /deployments.
    {
      const cf = createStatefulMockCloudflare();
      const { bucket } = makeR2({
        [`${PREFIX}/runtime/server/index.js`]: serverBytes,
      });
      const deployer = new CloudflareDirectUploadThemeWorkerDeployer({
        r2Bucket: bucket,
        credentials: { apiToken: API_TOKEN, accountId: ACCOUNT_ID },
        fetchImpl: cf.fetchImpl as unknown as typeof fetch,
      });
      const result = await deployer.deploy({
        plan: makePlan({ assets: [], assetsBinding: undefined }),
        manifest: makeManifest("bld-1", [
          { path: "runtime/server/index.js", contentType: "application/javascript", bytes: serverBytes },
        ]),
        artifactPrefix: PREFIX,
        storefrontId: "sf-1",
        releaseId: "rel-first-no-assets",
        themeBuildId: "bld-1",
      });
      expect(result.success).toBe(true);
      const putIdx = cf.calls.indexOf("PUT /scripts/morph-theme-sf-1");
      const firstDomIdx = cf.calls.indexOf("GET /domains?service=morph-theme-sf-1");
      const disableSubIdx = cf.calls.indexOf("POST /scripts/morph-theme-sf-1/subdomain");
      const verIdx = cf.calls.indexOf("POST /scripts/morph-theme-sf-1/versions");
      const depIdx = cf.calls.indexOf("POST /scripts/morph-theme-sf-1/deployments");
      expect(firstDomIdx).toBeGreaterThan(-1);
      expect(firstDomIdx).toBeLessThan(putIdx);
      expect(disableSubIdx).toBeGreaterThan(putIdx);
      expect(verIdx).toBeGreaterThan(disableSubIdx);
      expect(depIdx).toBeGreaterThan(verIdx);
      expect(cf.state.lastPutMetadata?.bindings).toEqual([]);
      expect(cf.state.lastPutModules?.get("index.js")).toContain("status: 404");
    }

    // (d) 0-asset Worker with preexisting domain attachment fails BEFORE PUT.
    {
      const cf = createStatefulMockCloudflare();
      cf.state.domains = [{ hostname: "taken.example.com" }];
      const { bucket } = makeR2({
        [`${PREFIX}/runtime/server/index.js`]: serverBytes,
      });
      const deployer = new CloudflareDirectUploadThemeWorkerDeployer({
        r2Bucket: bucket,
        credentials: { apiToken: API_TOKEN, accountId: ACCOUNT_ID },
        fetchImpl: cf.fetchImpl as unknown as typeof fetch,
      });
      const result = await deployer.deploy({
        plan: makePlan({ assets: [], assetsBinding: undefined }),
        manifest: makeManifest("bld-1", [
          { path: "runtime/server/index.js", contentType: "application/javascript", bytes: serverBytes },
        ]),
        artifactPrefix: PREFIX,
        storefrontId: "sf-1",
        releaseId: "rel-first-no-assets-domain",
        themeBuildId: "bld-1",
      });
      expect(result).toMatchObject({ success: false, reason: "UPLOAD_REJECTED" });
      expect(cf.calls.some((c) => c === "PUT /scripts/morph-theme-sf-1")).toBe(false);
    }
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

  it("uses redirect: manual (workerd-safe) and rejects 3xx/opaqueredirect responses without activating", async () => {
    const serverBytes = toBytes("export default {};");
    const appBytes = toBytes("console.log('redirect');");
    const { bucket } = makeR2({
      [`${PREFIX}/runtime/server/index.js`]: serverBytes,
      [`${PREFIX}/runtime/client/assets/app.js`]: appBytes,
    });
    const manifest = makeManifest("bld-1", [
      { path: "runtime/server/index.js", contentType: "application/javascript", bytes: serverBytes },
      { path: "runtime/client/assets/app.js", contentType: "application/javascript", bytes: appBytes },
    ]);

    const redirectCases: Array<{ name: string; response: () => Response }> = [
      {
        name: "301 redirect",
        response: () =>
          new Response(null, {
            status: 301,
            headers: { Location: "https://evil.example.com/" },
          }),
      },
      {
        name: "302 redirect",
        response: () =>
          new Response(null, {
            status: 302,
            headers: { Location: "https://evil.example.com/" },
          }),
      },
      {
        name: "307 redirect",
        response: () =>
          new Response(null, {
            status: 307,
            headers: { Location: "https://evil.example.com/" },
          }),
      },
      {
        name: "opaqueredirect response",
        response: () =>
          ({
            type: "opaqueredirect",
            status: 0,
            ok: false,
            text: async () => "",
          }) as Response,
      },
    ];

    for (const testCase of redirectCases) {
      const seenRedirects: Array<RequestRedirect | undefined> = [];
      const activationCalls: string[] = [];
      const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        const method = init?.method ?? "GET";
        seenRedirects.push(init?.redirect);
        if (
          (method === "PUT" && /\/scripts\/[^/]+$/.test(url)) ||
          (method === "POST" && (url.endsWith("/versions") || url.endsWith("/deployments")))
        ) {
          activationCalls.push(`${method} ${url}`);
        }
        return testCase.response();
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
        releaseId: `rel-redir-${testCase.name}`,
        themeBuildId: "bld-1",
      });
      expect(seenRedirects.length, testCase.name).toBeGreaterThan(0);
      expect(
        seenRedirects.every((r) => r === "manual"),
        testCase.name,
      ).toBe(true);
      expect(result, testCase.name).toMatchObject({
        success: false,
        reason: "UPLOAD_REJECTED",
      });
      expect(result.success ? "" : result.message, testCase.name).toMatch(/redirect/i);
      expect(activationCalls, testCase.name).toEqual([]);
    }
  });
});

it("checks Worker modules in bounded parallel reads and drains on corruption before upload", async () => {
  const modules = makePlan().modules;
  const files = Array.from({ length: 9 }, (_, i) => ({
    path: i ? "runtime/server/" + i + ".js" : modules[0]!.artifactPath,
    bytes: toBytes("export default " + i),
    contentType: "application/javascript",
  }));
  const plan = makePlan({ assets: [], modules: files.map(file => ({
    modulePath: file.path.slice("runtime/server/".length),
    artifactPath: file.path, contentType: file.contentType,
  })) });
  const source = makeR2(Object.fromEntries(files.map(file => [PREFIX + "/" + file.path, file.bytes])));
  const cf = createStatefulMockCloudflare();
  let active = 0;
  let peak = 0;
  const get = async (key: string) => {
    peak = Math.max(peak, ++active);
    await new Promise(resolve => setTimeout(resolve, key.endsWith("1.js") ? 1 : 12));
    active--;
    return key.endsWith("1.js") ? null : source.bucket.get(key);
  };
  const result = await new CloudflareDirectUploadThemeWorkerDeployer({
    r2Bucket: { get } as unknown as R2BucketLike,
    credentials: { apiToken: API_TOKEN, accountId: ACCOUNT_ID },
    releaseWorkerMatch: true,
    fetchImpl: cf.fetchImpl as unknown as typeof fetch,
  }).deploy({ plan, manifest: makeManifest("bld-1", files), artifactPrefix: PREFIX,
    storefrontId: "sf-1", releaseId: "rel-1", themeBuildId: "bld-1" });
  expect(result.success).toBe(false);
  expect(active).toBe(0);
  expect(peak).toBe(4);
  expect(source.getCalls).toHaveLength(3);
  expect(cf.fetchImpl).not.toHaveBeenCalled();
});

it("cancels a module with a conflicting R2 size before allocating its bytes", async () => {
  const cf = createStatefulMockCloudflare();
  const plan = makePlan({ assets: [] });
  const file = plan.modules[0]!;
  const bytes = toBytes("export default {};");
  const cancel = vi.fn();
  const arrayBuffer = vi.fn(async () => bytes.buffer);
  const result = await new CloudflareDirectUploadThemeWorkerDeployer({
    r2Bucket: { get: async () => ({
      size: bytes.length + 1, arrayBuffer, body: new ReadableStream({ cancel }),
    }) } as unknown as R2BucketLike,
    credentials: { apiToken: API_TOKEN, accountId: ACCOUNT_ID },
    releaseWorkerMatch: true,
    fetchImpl: cf.fetchImpl as unknown as typeof fetch,
  }).deploy({
    plan, artifactPrefix: PREFIX, storefrontId: "sf-1", releaseId: "rel-1", themeBuildId: "bld-1",
    manifest: makeManifest("bld-1", [{ path: file.artifactPath, contentType: file.contentType, bytes }]),
  });
  expect(arrayBuffer).not.toHaveBeenCalled();
  expect(cancel).toHaveBeenCalledOnce();
  expect(result).toMatchObject({ success: false, reason: "ARTIFACT_UNREADABLE" });
  expect(cf.fetchImpl).not.toHaveBeenCalled();
});

describe("prepare: a version uploaded now and activated later", () => {
  function world() {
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
    const site = {
      active: "ver-prev",
      exposed: false,
      uploadRefused: false,
      /** Reads after the activation that still answer from before it. */
      staleReads: 0,
      /** Reads of the version just uploaded that answer it is not there. */
      missingReads: 0,
      newer: null as string | null,
    };
    const calls: string[] = [];
    const fetchImpl = async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      const route = url.slice(url.indexOf("/scripts/morph-theme-sf-1") + "/scripts/morph-theme-sf-1".length);
      calls.push(`${method} ${url.includes("/domains?") ? "/domains" : route}`);
      if (url.endsWith("/assets-upload-session")) return jsonResponse({ jwt: "jwt-1", buckets: [] });
      if (method === "GET" && url.endsWith("/deployments")) {
        if (site.active === "ver-cand") site.staleReads -= 1;
        return jsonResponse({
          deployments: [
            ...(site.newer ? [site.newer] : []),
            site.staleReads > 0 ? "ver-prev" : site.active,
          ].map((version_id) => ({ versions: [{ version_id, percentage: 100 }] })),
        });
      }
      if (method === "POST" && url.endsWith("/versions")) {
        return site.uploadRefused ? new Response("{}", { status: 500 }) : jsonResponse({ id: "ver-cand" });
      }
      if (method === "GET" && url.includes("/versions/") && site.missingReads-- > 0) {
        return new Response(
          JSON.stringify({
            success: false,
            errors: [{ code: 100146, message: "The requested Worker version could not be found" }],
          }),
          { status: 404, headers: { "content-type": "application/json" } },
        );
      }
      if (url.endsWith("/versions/ver-cand")) {
        return jsonResponse({
          id: "ver-cand",
          resources: { bindings: [{ name: "ASSETS", type: "assets" }] },
        });
      }
      if (method === "POST" && url.endsWith("/deployments")) {
        site.active = "ver-cand";
        return jsonResponse({ id: "dep-2" });
      }
      if (url.endsWith("/subdomain")) return jsonResponse({ enabled: false, previews_enabled: false });
      if (url.includes("/domains?service=")) {
        return jsonResponse(site.exposed ? [{ hostname: "leak.example.com" }] : []);
      }
      throw new Error(`Unexpected: ${method} ${url}`);
    };
    const deployer = new CloudflareDirectUploadThemeWorkerDeployer({
      r2Bucket: bucket,
      credentials: { apiToken: API_TOKEN, accountId: ACCOUNT_ID },
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    const request = {
      plan: makePlan(),
      manifest,
      artifactPrefix: PREFIX,
      storefrontId: "sf-1",
      releaseId: "rel-staged",
      themeBuildId: "bld-1",
    };
    return { site, calls, deployer, request };
  }

  it("leaves the live version serving until it is activated", async () => {
    const { site, calls, deployer, request } = world();
    const prepared = await deployer.prepare(request);
    expect(prepared.success).toBe(true);
    expect(site.active).toBe("ver-prev");
    expect(calls).toContain("POST /versions");
    expect(calls).not.toContain("POST /deployments");
    if (!prepared.success) return;
    const from = calls.length;
    expect(await prepared.activate()).toMatchObject({
      success: true,
      scriptName: "morph-theme-sf-1",
      deploymentId: "ver-cand",
    });
    expect(site.active).toBe("ver-cand");
    // Asked again: what was private at the upload may not be any more.
    const activation = calls.slice(from);
    const post = activation.indexOf("POST /deployments");
    expect(activation.slice(0, post).sort()).toEqual(["/domains", "/subdomain"].map((route) => `GET ${route}`));
    expect(activation.slice(post + 1).sort()).toEqual(["GET /deployments", "GET /domains", "GET /subdomain"]);
  });

  it("reads a version again while Cloudflare does not show the upload yet", async () => {
    const { site, calls, deployer, request } = world();
    site.missingReads = 2;
    expect(await deployer.prepare(request)).toMatchObject({ success: true });
    expect(
      calls.filter((call) => /^GET .*\/versions\//.test(call)),
    ).toHaveLength(3);
  });

  it("refuses a version Cloudflare never shows, and activates nothing", async () => {
    vi.useFakeTimers();
    try {
      const { site, calls, deployer, request } = world();
      site.missingReads = Number.POSITIVE_INFINITY;
      const prepared = deployer.prepare(request);
      await vi.runAllTimersAsync();
      expect(await prepared).toMatchObject({
        success: false,
        message: expect.stringContaining("not_found"),
      });
      expect(calls.some((call) => /^POST .*\/deployments/.test(call))).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it("reads the deployment list again while it is older than the activation", async () => {
    const { site, calls, deployer, request } = world();
    const prepared = await deployer.prepare(request);
    if (!prepared.success) throw new Error("prepare failed");
    site.staleReads = 2;
    const from = calls.length;
    expect(await prepared.activate()).toMatchObject({
      success: true,
      deploymentId: "ver-cand",
    });
    expect(
      calls.slice(from).filter((call) => call === "GET /deployments"),
    ).toHaveLength(2);
  });

  it("refuses at once when another deployment is newer than this one", async () => {
    const { site, calls, deployer, request } = world();
    const prepared = await deployer.prepare(request);
    if (!prepared.success) throw new Error("prepare failed");
    site.newer = "ver-other";
    const from = calls.length;
    expect(await prepared.activate()).toMatchObject({
      success: false,
      message: expect.stringContaining("version mismatch"),
    });
    expect(
      calls.slice(from).filter((call) => call === "GET /deployments"),
    ).toHaveLength(1);
  });

  it("does not activate a Worker that was exposed after the upload", async () => {
    const { site, calls, deployer, request } = world();
    const prepared = await deployer.prepare(request);
    site.exposed = true;
    if (!prepared.success) throw new Error("prepare failed");
    expect(await prepared.activate()).toMatchObject({ success: false, reason: "UPLOAD_REJECTED" });
    expect(site.active).toBe("ver-prev");
    expect(calls).not.toContain("POST /deployments");
  });

  it("reports a refused upload, with nothing to activate", async () => {
    const { site, deployer, request } = world();
    site.uploadRefused = true;
    const prepared = await deployer.prepare(request);
    expect(prepared).toMatchObject({ success: false, reason: "UPLOAD_REJECTED" });
    expect(prepared).not.toHaveProperty("activate");
    expect(site.active).toBe("ver-prev");
  });
});

describe("a project's own placement and limits", () => {
  const placed = (placement: Record<string, unknown>) =>
    buildDirectUploadWorkerMetadata({
      ...makePlan(),
      native: { vars: {}, observabilityEnabled: false, limits: { cpu_ms: 50 }, placement },
    }).metadata;

  it("are uploaded in the API's form, as Wrangler writes them", () => {
    expect(placed({ mode: "smart" })).toMatchObject({
      limits: { cpu_ms: 50 },
      placement: { mode: "smart" },
    });
    expect(placed({ region: "aws:us-east-1" }).placement).toEqual({
      mode: "targeted",
      region: "aws:us-east-1",
    });
    expect(placed({ mode: "off" })).not.toHaveProperty("placement");
  });
});
