import { artifactStorageKey } from "./artifact-storage-key.mjs";
import { storedArtifactVerifier } from "./stored-artifact-object";
import { astroConfig } from "../theme-framework/astro-native-prerender.fixtures";
import { describe, expect, it, vi } from "vitest";
import type {
  StorefrontThemeBuildDTO,
  StorefrontThemeBuildInput,
} from "@/lib/storefront/dto/storefront-theme-build.dto";
import {
  calculateArtifactSha256,
  CloudflareR2ThemeBuildArtifactStore,
  type R2BucketLike,
  validateAndCanonicalizeArtifactPath,
} from "./cloudflare-r2-theme-build-artifact-store";
import type { ThemeBuildArtifactFile } from "./theme-build-runner.types";
import { themeBuildArtifactFromBytes } from "./theme-build-artifact-file";

type ArtifactBytes = Parameters<typeof themeBuildArtifactFromBytes>[0];
type PersistParams = Parameters<
  CloudflareR2ThemeBuildArtifactStore["persistBuildArtifacts"]
>[0];

/**
 * The store, given files whose bytes the test already holds: each is
 * described from those bytes, as a runner describes what it produced.
 */
const storeTakingBytes = (r2Bucket: R2BucketLike) => {
  const store = new CloudflareR2ThemeBuildArtifactStore({ r2Bucket });
  return {
    persistBuildArtifacts: (
      params: Omit<PersistParams, "artifacts"> & { artifacts: ArtifactBytes[] },
    ) =>
      store.persistBuildArtifacts({
        ...params,
        artifacts: params.artifacts.map(themeBuildArtifactFromBytes),
      }),
    getArtifact: store.getArtifact.bind(store),
  };
};
import { starterThemeWorkspaceFiles } from "../starter-theme-files";

describe("CloudflareR2ThemeBuildArtifactStore (Phase 4B-6)", () => {
  const createMockR2 = () => {
    const storage = new Map<
      string,
      {
        body: ArrayBuffer;
        httpMetadata?: { contentType?: string };
        customMetadata?: Record<string, string>;
        httpEtag: string;
      }
    >();

    const r2Bucket: R2BucketLike = {
      get: vi.fn(async (key: string) => {
        const item = storage.get(key);
        if (!item) return null;
        return {
          body: null,
          async arrayBuffer() {
            return item.body;
          },
          async text() {
            return new TextDecoder().decode(item.body);
          },
          httpEtag: item.httpEtag,
          httpMetadata: item.httpMetadata,
          customMetadata: item.customMetadata,
          size: item.body.byteLength,
        };
      }),
      head: vi.fn(async (key: string) => {
        const item = storage.get(key);
        if (!item) return null;
        return {
          httpEtag: item.httpEtag,
          httpMetadata: item.httpMetadata,
          customMetadata: item.customMetadata,
          size: item.body.byteLength,
        };
      }),
      put: vi.fn(async (key: string, value: any, options: any) => {
        // True R2 conditional write: onlyIf etagDoesNotMatch "*" fails if key exists
        if (options?.onlyIf?.etagDoesNotMatch === "*" && storage.has(key)) {
          return null;
        }

        let buffer: ArrayBuffer;
        if (typeof value === "string") {
          const enc = new TextEncoder().encode(value);
          buffer = enc.buffer.slice(enc.byteOffset, enc.byteOffset + enc.byteLength) as ArrayBuffer;
        // Any byte view, whichever realm made it (TextEncoder here is not Node's).
        } else if (ArrayBuffer.isView(value)) {
          buffer = value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength) as ArrayBuffer;
        } else if (value instanceof ArrayBuffer) {
          buffer = value;
        } else {
          buffer = new ArrayBuffer(0);
        }

        const httpEtag = `etag-${key.replace(/[^a-zA-Z0-9]/g, "")}-${buffer.byteLength}`;
        storage.set(key, {
          body: buffer,
          httpMetadata: options?.httpMetadata,
          customMetadata: options?.customMetadata,
          httpEtag,
        });

        return {
          key,
          size: buffer.byteLength,
          httpEtag,
          customMetadata: options?.customMetadata,
        };
      }),
      delete: vi.fn(async (key: string | string[]) => {
        if (Array.isArray(key)) {
          for (const k of key) storage.delete(k);
        } else {
          storage.delete(key);
        }
      }),
      // As R2 lists: at most 1000 objects to a page, each with the metadata
      // its put wrote when the listing asks for it.
      list: vi.fn(async (options = {}) => {
        const keys = [...storage.keys()]
          .filter((key) => key.startsWith(options.prefix ?? ""))
          .sort();
        const start = options.cursor ? Number(options.cursor) : 0;
        const page = keys.slice(start, start + 1000);
        const end = start + page.length;
        return {
          objects: page.map((key) => {
            const item = storage.get(key)!;
            return {
              key,
              size: item.body.byteLength,
              httpEtag: item.httpEtag,
              ...(options.include?.includes("customMetadata")
                ? { customMetadata: item.customMetadata }
                : {}),
              ...(options.include?.includes("httpMetadata")
                ? { httpMetadata: item.httpMetadata }
                : {}),
            };
          }),
          truncated: end < keys.length,
          ...(end < keys.length ? { cursor: String(end) } : {}),
        };
      }),
    };

    return { r2Bucket, storage };
  };

  const createDummyBuild = (overrides?: Partial<StorefrontThemeBuildDTO>): StorefrontThemeBuildDTO => ({
    id: "build-101",
    storefrontId: "store-1",
    themeId: "theme-1",
    sourceRevisionId: "rev-1",
    status: "building",
    inputHash: "hash-12345",
    compilerId: "tailwind-v4-build",
    compilerVersion: "4.1.17",
    artifactPrefix: null,
    manifestJson: null,
    diagnosticsJson: null,
    errorMessage: null,
    startedAt: "2026-08-17T00:00:00.000Z",
    completedAt: null,
    createdBy: "admin",
    createdAt: "2026-08-17T00:00:00.000Z",
    updatedAt: "2026-08-17T00:00:00.000Z",
    ...overrides,
  });

  const createDummyBuildInput = (): StorefrontThemeBuildInput => ({
    buildId: "build-101",
    storefrontId: "store-1",
    themeId: "theme-1",
    sourceRevisionId: "rev-1",
    revisionNumber: 1,
    files: [{ path: "src/index.tsx", content: "export default () => 1;", isEntry: true }],
    entry: "src/index.tsx",
    inputHash: "hash-12345",
    compilerId: "tailwind-v4-build",
    compilerVersion: "4.1.17",
  });

  it("reuses unchanged public bytes only within the same theme and keeps old versions readable", async () => {
    const { r2Bucket, storage } = createMockR2();
    const path = "runtime/client/images/banner.png";
    const file = themeBuildArtifactFromBytes({ path, content: "first", mimeType: "image/png" });
    let previous: StorefrontThemeBuildDTO | null = null;
    const store = new CloudflareR2ThemeBuildArtifactStore({
      r2Bucket,
      previousBuild: async () => previous,
    });
    const save = async (id: string, asset = file, themeId = "theme-1") => {
      const build = createDummyBuild({ id, themeId });
      const result = await store.persistBuildArtifacts({
        build,
        buildInput: {
          ...createDummyBuildInput(), themeId, buildId: id,
          binaryFiles: [{ path: "public/images/banner.png", digest: asset.sha256,
            sizeBytes: asset.size, mimeType: asset.mimeType }],
        },
        artifacts: [asset],
      });
      previous = { ...build, status: "succeeded", artifactPrefix: result.artifactPrefix,
        manifestJson: result.manifest };
      return result;
    };
    const timings: string[] = [];
    const info = vi.spyOn(console, "info").mockImplementation(line => timings.push(String(line)));
    try {
      await save("build-metrics");
      await save("build-reuse");
    } finally {
      info.mockRestore();
    }
    expect(JSON.parse(timings.at(-1)!)).toMatchObject({
      scope: "storefront.theme.artifact.timings",
      buildId: "build-reuse",
      files: 1, totalBytes: 5, reusedFiles: 1, reusedBytes: 5, putFiles: 0,
    });
    expect(timings.join("")).not.toContain(path);
    previous = null;
    const original = await save("build-101");
    for (const id of ["build-102", "build-103"]) {
      const copy = await save(id);
      expect(await store.verifyBuild(previous!)).toBe(true);
      expect(copy.manifest.files[0]).toMatchObject({ path, storedBuildId: "build-101" });
      expect(storage.has(copy.artifactPrefix + "/" + path)).toBe(false);
      const verify = await storedArtifactVerifier(r2Bucket, copy.artifactPrefix, 1, copy.manifest.files);
      expect(await verify(path, copy.manifest.files[0]!)).toBe("OK");
      const loaded = await store.getArtifact({ storefrontId: "store-1", themeId: "theme-1", buildId: id, path });
      expect(new TextDecoder().decode(await loaded!.read())).toBe("first");
    }
    storage.delete(original.artifactPrefix + "/" + path);
    expect(await store.verifyBuild(previous!)).toBe(false);
    const recovered = await save("build-recovered");
    expect(storage.has(recovered.artifactPrefix + "/" + path)).toBe(true);
    const next = themeBuildArtifactFromBytes({
      path, content: "second", mimeType: "image/png",
    });
    const changed = await save("build-104", next);
    expect(storage.has(changed.artifactPrefix + "/" + path)).toBe(true);
    expect(storage.has(recovered.artifactPrefix + "/" + path)).toBe(true);
    const separate = await save("build-105", next, "theme-2");
    expect(storage.has(separate.artifactPrefix + "/" + path)).toBe(true);
  });

  it("looks the last build's files up ahead of storing, for that build alone", async () => {
    const { r2Bucket, storage } = createMockR2();
    let previous: StorefrontThemeBuildDTO | null = null;
    const store = new CloudflareR2ThemeBuildArtifactStore({
      r2Bucket,
      previousBuild: async () => previous,
    });
    const file = themeBuildArtifactFromBytes({
      path: "assets/app.js", content: "same", mimeType: "application/javascript",
    });
    const save = async (id: string, reuse?: ReturnType<typeof store.findReusableArtifacts>) => {
      const build = createDummyBuild({ id });
      const result = await store.persistBuildArtifacts({
        build,
        buildInput: { ...createDummyBuildInput(), buildId: id },
        artifacts: [file],
        ...(reuse ? { reuse } : {}),
      });
      return { ...build, status: "succeeded" as const,
        artifactPrefix: result.artifactPrefix, manifestJson: result.manifest };
    };
    const find = (buildId: string, from: Promise<StorefrontThemeBuildDTO | null>) =>
      store.findReusableArtifacts({ storefrontId: "store-1", themeId: "theme-1", buildId, previous: from });
    const lists = () => vi.mocked(r2Bucket.list!).mock.calls.length;

    const first = await save("build-1");
    // The caller's own reading of the last build is used, and storing asks
    // the storage for nothing more.
    const ahead = find("build-2", Promise.resolve(first));
    await ahead;
    const asked = lists();
    expect(asked).toBe(1);
    const second = await save("build-2", ahead);
    expect(lists()).toBe(asked);
    expect(second.manifestJson.files[0].storedBuildId).toBe("build-1");

    // Another build's lookup, or one that failed, is no lookup.
    previous = second;
    for (const [id, reuse] of [
      ["build-3", find("build-other", Promise.resolve(null))],
      ["build-4", find("build-4", Promise.reject(new Error("D1")))],
    ] as const) {
      reuse.catch(() => undefined);
      const saved = await save(id, reuse);
      expect(saved.manifestJson.files[0].storedBuildId).toBe("build-1");
    }

    // Found ahead, gone since the listing said so: written, never referred to.
    storage.delete(first.artifactPrefix + "/assets/app.js");
    const after = await save("build-5", find("build-5", Promise.resolve(second)));
    expect(after.manifestJson.files[0].storedBuildId).toBeUndefined();
  });

  it("reuses verified compiled outputs at their existing immutable origin without rewriting them", async () => {
    const { r2Bucket, storage } = createMockR2();
    const artifacts = [
      themeBuildArtifactFromBytes({
        path: "runtime/server/entry.mjs",
        content: "export default { fetch() { return new Response('ok'); } };",
        mimeType: "application/javascript",
      }),
      themeBuildArtifactFromBytes({
        path: "runtime/server/chunks/app.mjs",
        content: "export const answer = 42;",
        mimeType: "application/javascript",
      }),
      themeBuildArtifactFromBytes({
        path: "runtime/client/index.html",
        content: "<!doctype html><main>Home</main>",
        mimeType: "text/html",
      }),
      themeBuildArtifactFromBytes({
        path: "runtime/client/_astro/app.css",
        content: "main{color:red}",
        mimeType: "text/css",
      }),
    ];
    const contents = new Map<string, string>([
      ["runtime/server/chunks/app.mjs", "export const answer = 42;"],
      ["runtime/client/index.html", "<!doctype html><main>Home</main>"],
      ["runtime/client/_astro/app.css", "main{color:red}"],
    ]);
    const origin = createDummyBuild({ id: "build-origin" });
    const originInput: StorefrontThemeBuildInput = {
      ...createDummyBuildInput(),
      buildId: origin.id,
      files: [{ path: "src/pages/index.astro", content: "<main>Home</main>" }],
    };
    let previous: StorefrontThemeBuildDTO | null = null;
    const store = new CloudflareR2ThemeBuildArtifactStore({
      r2Bucket,
      previousBuild: async () => previous,
    });
    const first = await store.persistBuildArtifacts({
      build: origin,
      buildInput: originInput,
      artifacts,
      runnerManifest: { artifactEntry: "runtime/server/entry.mjs" },
    });
    previous = {
      ...origin,
      status: "succeeded",
      artifactPrefix: first.artifactPrefix,
      manifestJson: first.manifest,
    };

    const changed = themeBuildArtifactFromBytes({
      path: "runtime/server/entry.mjs",
      content: "export default { fetch() { return new Response('changed'); } };",
      mimeType: "application/javascript",
    });
    const next = createDummyBuild({ id: "build-next" });
    const putsBefore = vi.mocked(r2Bucket.put).mock.calls.length;
    const second = await store.persistBuildArtifacts({
      build: next,
      buildInput: {
        ...originInput,
        buildId: next.id,
        inputHash: next.inputHash ?? originInput.inputHash,
        sourceRevisionId: next.sourceRevisionId,
        revisionNumber: 2,
      },
      artifacts: [changed, ...artifacts.slice(1)],
      runnerManifest: { artifactEntry: "runtime/server/entry.mjs" },
    });
    const byPath = new Map(second.manifest.files.map((file) => [file.path, file]));
    expect(byPath.get("runtime/server/entry.mjs")?.storedBuildId).toBeUndefined();
    expect(byPath.get("runtime/server/chunks/app.mjs")).toMatchObject({
      storedBuildId: origin.id,
      sha256: artifacts[1]!.sha256,
      contentType: "application/javascript",
    });
    expect(byPath.get("runtime/client/index.html")?.storedBuildId).toBe(origin.id);
    expect(byPath.get("runtime/client/_astro/app.css")?.storedBuildId).toBe(origin.id);
    expect(storage.has(second.artifactPrefix + "/runtime/server/chunks/app.mjs")).toBe(false);
    expect(storage.has(second.artifactPrefix + "/runtime/client/index.html")).toBe(false);
    expect(storage.has(second.artifactPrefix + "/runtime/server/entry.mjs")).toBe(true);
    const newWrites = vi
      .mocked(r2Bucket.put)
      .mock.calls.slice(putsBefore)
      .map(([key]) => key);
    expect(newWrites).toEqual([
      second.artifactPrefix + "/runtime/server/entry.mjs",
      second.artifactPrefix + "/manifest.json",
    ]);

    const completed = { ...next, status: "succeeded" as const,
      artifactPrefix: second.artifactPrefix, manifestJson: second.manifest };
    expect(await store.verifyBuild(completed)).toBe(true);
    for (const [path, text] of contents) {
      const loaded = await store.getArtifact({
        storefrontId: "store-1", themeId: "theme-1", buildId: next.id, path,
      });
      expect(new TextDecoder().decode(await loaded!.read()), path).toBe(text);
    }
    const opened = await store.openArtifactStream({
      storefrontId: "store-1", themeId: "theme-1", buildId: next.id,
      path: "runtime/server/chunks/app.mjs",
      expected: { sizeBytes: artifacts[1]!.size, sha256: artifacts[1]!.sha256 },
    });
    expect(opened.ok).toBe(true);
    if (opened.ok) {
      const bytes = ArrayBuffer.isView(opened.body)
        ? new Uint8Array(opened.body.buffer, opened.body.byteOffset, opened.body.byteLength)
        : new Uint8Array(await new Response(opened.body).arrayBuffer());
      expect(new TextDecoder().decode(bytes)).toBe("export const answer = 42;");
    }
    const wrong = await store.openArtifactStream({
      storefrontId: "store-1", themeId: "theme-1", buildId: next.id,
      path: "runtime/server/chunks/app.mjs",
      expected: { sizeBytes: artifacts[1]!.size, sha256: "0".repeat(64) },
    });
    expect(wrong).toEqual({ ok: false, reason: "MISMATCH" });
  });

  it("does not read a file the storage already records with its digest, and reads every other one", async () => {
    const { r2Bucket, storage } = createMockR2();
    const file = (path: string, content: string) => {
      const described = themeBuildArtifactFromBytes({
        path, content, mimeType: "application/javascript",
      });
      return { ...described, read: vi.fn(described.read) };
    };
    const kept = file("runtime/server/chunks/kept.mjs", "export const a = 1;");
    const lost = file("runtime/server/chunks/lost.mjs", "export const b = 1;");
    const before = file("runtime/server/entry.mjs", "export default 1;");
    let previous: StorefrontThemeBuildDTO | null = null;
    const store = new CloudflareR2ThemeBuildArtifactStore({
      r2Bucket,
      previousBuild: async () => previous,
    });
    const save = async (id: string, artifacts: ReturnType<typeof file>[]) => {
      const build = createDummyBuild({ id });
      return {
        build,
        result: await store.persistBuildArtifacts({
          build,
          buildInput: { ...createDummyBuildInput(), buildId: id },
          artifacts,
        }),
      };
    };
    const first = await save("build-first", [kept, lost, before]);
    previous = { ...first.build, status: "succeeded",
      artifactPrefix: first.result.artifactPrefix, manifestJson: first.result.manifest };
    storage.delete(first.result.artifactPrefix + "/" + lost.path);
    for (const { read } of [kept, lost, before]) read.mockClear();

    const after = file(before.path, "export default 2;");
    const second = await save("build-second", [kept, lost, after]);
    expect(kept.read).not.toHaveBeenCalled();
    expect(lost.read).toHaveBeenCalledTimes(1);
    expect(after.read).toHaveBeenCalledTimes(1);
    expect(second.result.manifest.files.map((f) => f.storedBuildId)).toEqual([
      "build-first", undefined, undefined,
    ]);
    expect(await store.verifyBuild({ ...second.build, status: "succeeded",
      artifactPrefix: second.result.artifactPrefix, manifestJson: second.result.manifest })).toBe(true);
    // A digest nothing stored has is still only a claim until it is read.
    const claimed = { ...after, sha256: "0".repeat(64) };
    await expect(save("build-claimed", [claimed])).rejects.toThrow("ARTIFACT_HASH_MISMATCH");
  });

  it("will not reference a prior compiled output whose storage type, bytes or object no longer match", async () => {
    const { r2Bucket, storage } = createMockR2();
    const path = "runtime/server/chunks/app.mjs";
    const artifact = themeBuildArtifactFromBytes({
      path,
      content: "export const value = 1;",
      mimeType: "application/javascript",
    });
    const origin = createDummyBuild({ id: "build-type-origin" });
    const input: StorefrontThemeBuildInput = {
      ...createDummyBuildInput(),
      buildId: origin.id,
      files: [{ path: "src/pages/index.astro", content: "x" }],
    };
    let previous: StorefrontThemeBuildDTO | null = null;
    const store = new CloudflareR2ThemeBuildArtifactStore({
      r2Bucket,
      previousBuild: async () => previous,
    });
    const first = await store.persistBuildArtifacts({
      build: origin, buildInput: input, artifacts: [artifact],
    });
    previous = {
      ...origin, status: "succeeded",
      artifactPrefix: first.artifactPrefix, manifestJson: first.manifest,
    };
    const saveNext = async (id: string) => {
      const build = createDummyBuild({ id });
      const result = await store.persistBuildArtifacts({
        build,
        buildInput: { ...input, buildId: id },
        artifacts: [artifact],
      });
      previous = {
        ...build, status: "succeeded",
        artifactPrefix: result.artifactPrefix, manifestJson: result.manifest,
      };
      return result;
    };

    const originKey = first.artifactPrefix + "/" + path;
    storage.get(originKey)!.httpMetadata = { contentType: "text/plain" };
    const wrongType = await saveNext("build-wrong-type");
    expect(wrongType.manifest.files[0]?.storedBuildId).toBeUndefined();
    expect(storage.has(wrongType.artifactPrefix + "/" + path)).toBe(true);

    // The new build is the next origin; corrupt its stored checksum while
    // leaving its canonical manifest and record untouched.
    storage.get(wrongType.artifactPrefix + "/" + path)!.customMetadata = {
      ...storage.get(wrongType.artifactPrefix + "/" + path)!.customMetadata,
      sha256: "0".repeat(64),
    };
    const wrongBytes = await saveNext("build-wrong-bytes");
    expect(wrongBytes.manifest.files[0]?.storedBuildId).toBeUndefined();

    storage.delete(wrongBytes.artifactPrefix + "/" + path);
    const missing = await saveNext("build-origin-missing");
    expect(missing.manifest.files[0]?.storedBuildId).toBeUndefined();
    expect(storage.has(missing.artifactPrefix + "/" + path)).toBe(true);
  });

  it("accepts canonical compiled paths but rejects references that cross theme boundaries or the manifest", () => {
    const prefix = "storefronts/s/themes/t/builds/b";
    expect(artifactStorageKey(prefix, "runtime/server/index.js", "prior")).toBe(
      "storefronts/s/themes/t/builds/prior/runtime/server/index.js",
    );
    expect(artifactStorageKey(prefix, "runtime/client/index.html", "prior")).toBe(
      "storefronts/s/themes/t/builds/prior/runtime/client/index.html",
    );
    for (const [path, id] of [
      ["runtime/client/image.png", "../other"],
      ["runtime/client/../image.png", "prior"],
      ["runtime/client/%2e%2e/image.png", "prior"],
      ["runtime/server/../secret.js", "prior"],
      ["manifest.json", "prior"],
      ["", "prior"],
    ] as const) {
      expect(() => artifactStorageKey(prefix, path, id)).toThrow("INVALID_ARTIFACT_REFERENCE");
    }
  });

  it("recomputes static Astro pages and rejects mismatched inputs before uploading", async () => {
    const { r2Bucket } = createMockR2();
    const store = storeTakingBytes(r2Bucket);
    const build = createDummyBuild({
      compilerId: "astro-native", framework: "astro", contentPublicationId: "pub",
    });
    const buildInput: StorefrontThemeBuildInput = {
      ...createDummyBuildInput(), compilerId: "astro-native", framework: "astro",
      files: [
        { path: "astro.config.mjs", content: astroConfig().replace('"server"', '"static"') },
        { path: "src/pages/index.astro", content: "<main/>" },
      ],
      contentSnapshot: { publicationId: "pub", storefrontId: "store-1", themeId: "theme-1", documents: [] },
    };
    const path = "runtime/client/index.html";
    const metadata = {
      framework: "astro", runtime: "static", clientAssetsDirectory: "runtime/client",
      staticPages: [{ path: "/forged" }],
    };
    const args = {
      build, buildInput, runnerManifest: { artifactEntry: path, metadata },
      artifacts: [{ path, content: "sealed", mimeType: "text/html" }],
    };
    for (const change of [
      { build: { ...build, contentPublicationId: "other" } },
      { buildInput: { ...buildInput, files: buildInput.files.slice(1) } },
      { runnerManifest: { artifactEntry: path, metadata: { ...metadata, workerEntry: path } } },
      { runnerManifest: { artifactEntry: path } },
      { artifacts: [...args.artifacts, { path: "runtime/client/fake.js", content: "x", mimeType: "text/html" }] },
      // Unregistered HTML/XHTML, mismatched extensions, and disallowed +xml subtypes
      // remain rejected even though standard XML feeds/sitemaps are permitted.
      { artifacts: [...args.artifacts, { path: "runtime/client/xhtml.xml", content: "<html/>", mimeType: "application/xhtml+xml" }] },
      { artifacts: [...args.artifacts, { path: "runtime/client/fake.js", content: "<rss/>", mimeType: "application/xml" }] },
      { artifacts: [...args.artifacts, { path: "runtime/client/weird.xml", content: "<math/>", mimeType: "application/mathml+xml" }] },
      { artifacts: [...args.artifacts, { path: "runtime/client/extra.html", content: "<main/>", mimeType: "text/html" }] },
    ]) {
      await expect(store.persistBuildArtifacts({ ...args, ...change })).rejects.toThrow(/ASTRO_STATIC/);
      expect(r2Bucket.put).not.toHaveBeenCalled();
    }
    const { manifest } = await store.persistBuildArtifacts(args);
    expect(manifest.runtime).toEqual({
      kind: "static", clientAssetsDirectory: "runtime/client",
      staticPages: [{ path: "/", artifactPath: path, sha256: manifest.files[0]!.sha256 }],
    });

    const xmlR2 = createMockR2();
    const xmlStore = storeTakingBytes(xmlR2.r2Bucket);
    const xmlArtifacts: ArtifactBytes[] = [
      { path: "runtime/client/rss.xml", content: "<rss/>", mimeType: "application/xml; charset=utf-8" },
      { path: "runtime/client/sitemap.xml", content: "<urlset/>", mimeType: "application/xml" },
      { path: "runtime/client/atom.xml", content: "<feed/>", mimeType: "application/atom+xml" },
      { path: "runtime/client/feeds/news.xml", content: "<news/>", mimeType: "text/xml" },
      { path: "runtime/client/feed-rss.xml", content: "<rss/>", mimeType: "application/rss+xml" },
    ];
    const { manifest: xmlManifest } = await xmlStore.persistBuildArtifacts({
      ...args,
      artifacts: [...args.artifacts, ...xmlArtifacts],
    });
    expect(xmlManifest.files.map((file) => file.path)).toEqual(
      expect.arrayContaining(xmlArtifacts.map((file) => file.path)),
    );
  });

  it("persists dist artifacts and commits canonical manifest to R2", async () => {
    const { r2Bucket, storage } = createMockR2();
    const store = storeTakingBytes(r2Bucket);

    const build = createDummyBuild();
    const buildInput = createDummyBuildInput();

    const artifacts: ArtifactBytes[] = [
      {
        path: "index.html",
        content: "<!DOCTYPE html><html><body><h1>Hello</h1></body></html>",
        mimeType: "text/html",
      },
      {
        path: "assets/index.js",
        content: "console.log('app');",
        mimeType: "application/javascript",
      },
      {
        path: "assets/index.css",
        content: "body { margin: 0; }",
        mimeType: "text/css",
      },
      {
        path: "assets/logo.png",
        content: new Uint8Array([0x89, 0x50, 0x4e, 0x47]),
        mimeType: "image/png",
      },
    ];

    const result = await store.persistBuildArtifacts({
      build,
      buildInput,
      artifacts,
    });

    expect(result.artifactPrefix).toBe("storefronts/store-1/themes/theme-1/builds/build-101");
    expect(result.manifest.buildId).toBe("build-101");
    expect(result.manifest.storefrontId).toBe("store-1");
    expect(result.manifest.themeId).toBe("theme-1");
    expect(result.manifest.inputHash).toBe("hash-12345");
    expect(result.manifest.filesCount).toBe(4);
    expect(result.manifest.files).toHaveLength(4);
    expect(result.manifest.cssChunks).toEqual(["assets/index.css"]);
    expect(result.manifest.jsChunks).toEqual(["assets/index.js"]);
    expect(result.manifest.createdAt).toBe("2026-08-17T00:00:00.000Z");

    // Verify R2 objects
    const prefix = "storefronts/store-1/themes/theme-1/builds/build-101";
    expect(storage.has(`${prefix}/index.html`)).toBe(true);
    expect(storage.has(`${prefix}/assets/index.js`)).toBe(true);
    expect(storage.has(`${prefix}/assets/index.css`)).toBe(true);
    expect(storage.has(`${prefix}/assets/logo.png`)).toBe(true);
    expect(storage.has(`${prefix}/manifest.json`)).toBe(true);

    // Verify SHA-256 consistency in manifest
    const htmlEntry = result.manifest.files.find((f) => f.path === "index.html");
    expect(htmlEntry?.sha256).toBe(calculateArtifactSha256(artifacts[0].content));

    const pngEntry = result.manifest.files.find((f) => f.path === "assets/logo.png");
    expect(pngEntry?.sha256).toBe(calculateArtifactSha256(artifacts[3].content));
  });

  it("preserves the runner-selected preview entry and Cloudflare Worker runtime contract", async () => {
    const { r2Bucket } = createMockR2();
    const store = storeTakingBytes(r2Bucket);
    const result = await store.persistBuildArtifacts({
      build: createDummyBuild(),
      buildInput: createDummyBuildInput(),
      artifacts: [
        {
          path: "preview/index.html",
          content: "<html></html>",
          mimeType: "text/html",
        },
        {
          path: "runtime/server/index.js",
          content: "export default { fetch() {} }",
          mimeType: "application/javascript",
        },
        {
          path: "runtime/client/assets/app.js",
          content: "export {};",
          mimeType: "application/javascript",
        },
      ],
      runnerManifest: {
        artifactEntry: "preview/index.html",
        metadata: {
          runtime: "cloudflare-worker",
          workerEntry: "runtime/server/index.js",
          clientAssetsDirectory: "runtime/client",
          previewEntry: "preview/index.html",
        },
      },
    });

    expect(result.manifest.artifactEntry).toBe("preview/index.html");
    expect(result.manifest.runtime).toEqual({
      kind: "cloudflare-worker",
      workerEntry: "runtime/server/index.js",
      clientAssetsDirectory: "runtime/client",
      previewEntry: "preview/index.html",
    });
  });

  describe("a native Start build's proof", () => {
    const NATIVE = "tanstack-start-native";
    const proof = {
      version: "np-2",
      sdk: {
        environments: [
          { name: "client", output: "client", specifiers: [], edges: 0, sentinelFiles: [] },
          {
            name: "ssr",
            output: "server",
            specifiers: ["@morph/sdk/start"],
            edges: 1,
            sentinelFiles: ["runtime/server/index.js"],
          },
        ],
      },
      toolchain: { vite: "8.3.3" },
      html: [],
    };
    const persist = (compilerId: string, nativeProof: unknown) => {
      const { r2Bucket } = createMockR2();
      const store = storeTakingBytes(r2Bucket);
      return store.persistBuildArtifacts({
        build: createDummyBuild({ compilerId }),
        buildInput: { ...createDummyBuildInput(), compilerId },
        artifacts: [
          {
            path: "runtime/server/index.js",
            content: "export default { fetch() {} }",
            mimeType: "application/javascript",
          },
          {
            path: "runtime/client/assets/app.js",
            content: "export {};",
            mimeType: "application/javascript",
          },
        ],
        runnerManifest: {
          artifactEntry: "runtime/server/index.js",
          metadata: {
            runtime: "cloudflare-worker",
            build: "native",
            workerEntry: "runtime/server/index.js",
            clientAssetsDirectory: "runtime/client",
            ...(nativeProof === undefined ? {} : { nativeProof }),
          },
        },
      });
    };

    it("is kept in the canonical runtime, as the collector wrote it", async () => {
      const result = await persist(NATIVE, proof);
      expect(result.manifest.runtime).toEqual({
        kind: "cloudflare-worker",
        workerEntry: "runtime/server/index.js",
        clientAssetsDirectory: "runtime/client",
        previewEntry: undefined,
        nativeProof: proof,
      });
    });

    it("is required of a native Start build, and absent from every other build's runtime", async () => {
      await expect(persist(NATIVE, undefined)).rejects.toThrow(
        "INVALID_NATIVE_PROOF: The native Start build reported no SDK resolution proof.",
      );
      const platform = await persist("tailwind-v4-build", undefined);
      expect(platform.manifest.runtime).not.toHaveProperty("nativeProof");
    });

    it("is refused from another compiler, in another shape, inconsistent, or naming a file the artifact lacks", async () => {
      await expect(persist("tailwind-v4-build", proof)).rejects.toThrow(
        "INVALID_NATIVE_PROOF: A tailwind-v4-build build reported a native Start proof.",
      );
      for (const inconsistent of [
        { ...proof, version: "np-0" },
        { ...proof, toolchain: { vite: "8.0.0" } },
        // A tuple only a sealed release may carry (the react-start 1.168.61
        // toolchain, until 2026-12-10): never a build stored today.
        { ...proof, version: "np-1", toolchain: { vite: "7.3.5" } },
        { ...proof, toolchain: { vite: "7.3.5" } },
        {
          ...proof,
          sdk: {
            environments: [
              proof.sdk.environments[0],
              { ...proof.sdk.environments[1], sentinelFiles: [] },
            ],
          },
        },
        {
          ...proof,
          sdk: {
            environments: [
              proof.sdk.environments[0],
              {
                ...proof.sdk.environments[1],
                sentinelFiles: ["runtime/client/assets/app.js"],
              },
            ],
          },
        },
      ]) {
        await expect(persist(NATIVE, inconsistent)).rejects.toThrow(
          "INVALID_NATIVE_PROOF: The runner's native proof is not a consistent one this Morph writes.",
        );
      }
      await expect(
        persist(NATIVE, {
          ...proof,
          html: [{ path: "runtime/client/x.html", source: "public" }],
        }),
      ).rejects.toThrow(
        'INVALID_NATIVE_PROOF: The native proof names "runtime/client/x.html", which is not in the immutable artifact set.',
      );
    });
  });

  it("rejects a runner-selected entry that is absent from the immutable artifact set", async () => {
    const { r2Bucket } = createMockR2();
    const store = storeTakingBytes(r2Bucket);
    await expect(
      store.persistBuildArtifacts({
        build: createDummyBuild(),
        buildInput: createDummyBuildInput(),
        artifacts: [
          {
            path: "runtime/server/index.js",
            content: "export default {}",
            mimeType: "application/javascript",
          },
        ],
        runnerManifest: { artifactEntry: "preview/index.html" },
      }),
    ).rejects.toThrow(/INVALID_ARTIFACT_ENTRY/);
  });

  it("fails closed on incomplete Cloudflare Worker runtime metadata", async () => {
    const { r2Bucket } = createMockR2();
    const store = storeTakingBytes(r2Bucket);
    await expect(
      store.persistBuildArtifacts({
        build: createDummyBuild(),
        buildInput: createDummyBuildInput(),
        artifacts: [
          {
            path: "preview/index.html",
            content: "<html></html>",
            mimeType: "text/html",
          },
        ],
        runnerManifest: {
          artifactEntry: "preview/index.html",
          metadata: { runtime: "cloudflare-worker" },
        },
      }),
    ).rejects.toThrow(/INVALID_WORKER_ENTRY/);
  });

  it("blocks path traversal in artifact paths with specific errors", () => {
    const invalidPaths = [
      "../secret.txt",
      "/index.html",
      "assets/../../secret.js",
      "assets\\index.js",
      "assets/..\\evil.js",
      "%2e%2e/secret.js",
      "manifest.json",
      "MANIFEST.JSON",
      "assets/\0null.js",
    ];

    for (const invalid of invalidPaths) {
      expect(() => validateAndCanonicalizeArtifactPath(invalid)).toThrow();
    }
  });

  it("enforces immutability: rejects overwriting existing artifact with different SHA-256 via conditional write", async () => {
    const { r2Bucket } = createMockR2();
    const store = storeTakingBytes(r2Bucket);

    const build = createDummyBuild();
    const buildInput = createDummyBuildInput();

    const artifacts1: ArtifactBytes[] = [
      { path: "index.html", content: "version 1", mimeType: "text/html" },
    ];

    await store.persistBuildArtifacts({
      build,
      buildInput,
      artifacts: artifacts1,
    });

    const artifacts2: ArtifactBytes[] = [
      { path: "index.html", content: "version 2 with DIFFERENT bytes", mimeType: "text/html" },
    ];

    await expect(
      store.persistBuildArtifacts({
        build,
        buildInput,
        artifacts: artifacts2,
      }),
    ).rejects.toThrow(/IMMUTABLE_ARTIFACT_OVERWRITE_FORBIDDEN/);
  });

  it("allows idempotent retry when artifact SHA-256 is identical via conditional write collision", async () => {
    const { r2Bucket } = createMockR2();
    const store = storeTakingBytes(r2Bucket);

    const build = createDummyBuild();
    const buildInput = createDummyBuildInput();

    const artifacts: ArtifactBytes[] = [
      { path: "index.html", content: "deterministic content", mimeType: "text/html" },
    ];

    const result1 = await store.persistBuildArtifacts({
      build,
      buildInput,
      artifacts,
    });

    // Second call with identical content (triggers onlyIf precondition failure, then verifies identical SHA-256)
    const result2 = await store.persistBuildArtifacts({
      build,
      buildInput,
      artifacts,
    });

    expect(result1.manifest.files[0].sha256).toBe(result2.manifest.files[0].sha256);
    expect(result1.manifest.createdAt).toBe(result2.manifest.createdAt);
  });

  it("verifies full content bytes when existing R2 object has no customMetadata.sha256", async () => {
    const { r2Bucket, storage } = createMockR2();
    const store = storeTakingBytes(r2Bucket);

    const build = createDummyBuild();
    const buildInput = createDummyBuildInput();

    const key = "storefronts/store-1/themes/theme-1/builds/build-101/index.html";
    const existingBytes = new TextEncoder().encode("pre-existing content without metadata");
    storage.set(key, {
      body: existingBytes.buffer,
      httpMetadata: { contentType: "text/html" },
      customMetadata: undefined, // Missing sha256!
      httpEtag: "pre-existing-etag",
    });

    // Attempt to write DIFFERENT content -> MUST download and reject
    await expect(
      store.persistBuildArtifacts({
        build,
        buildInput,
        artifacts: [{ path: "index.html", content: "different incoming content", mimeType: "text/html" }],
      }),
    ).rejects.toThrow(/IMMUTABLE_ARTIFACT_OVERWRITE_FORBIDDEN/);

    // Attempt to write IDENTICAL content -> MUST download, verify matching hash, and accept idempotently
    const result = await store.persistBuildArtifacts({
      build,
      buildInput,
      artifacts: [{ path: "index.html", content: "pre-existing content without metadata", mimeType: "text/html" }],
    });

    expect(result.manifest.files[0].sha256).toBe(calculateArtifactSha256(existingBytes));
  });

  it("rejects when runner declares a mismatched size", async () => {
    const { r2Bucket, storage } = createMockR2();
    const store = new CloudflareR2ThemeBuildArtifactStore({ r2Bucket });

    const build = createDummyBuild();
    const buildInput = createDummyBuildInput();

    await expect(
      store.persistBuildArtifacts({
        build,
        buildInput,
        artifacts: [
          {
            ...themeBuildArtifactFromBytes({
              path: "index.html",
              content: "1234567890", // 10 bytes
              mimeType: "text/html",
            }),
            size: 5, // Conflicting runner declaration
          },
        ],
      }),
    ).rejects.toThrow(/ARTIFACT_SIZE_MISMATCH/);
    expect(storage.size).toBe(0);
  });

  describe("a build larger than the process that stores it", () => {
    const sha = (bytes: Uint8Array) => calculateArtifactSha256(bytes);
    /** File `index`'s bytes, made again on every read: nothing keeps them. */
    const bytesOf = (index: number, size: number) => {
      const bytes = new Uint8Array(size);
      bytes.fill(index % 251);
      new DataView(bytes.buffer).setUint32(0, index);
      return bytes;
    };

    /**
     * Files that give their bytes only when read, and a bucket, both counting
     * the bytes in flight: read from a file and not yet answered by its put.
     */
    const lazyBuild = (sizes: readonly number[]) => {
      const { r2Bucket, storage } = createMockR2();
      const prefix = "storefronts/store-1/themes/theme-1/builds/build-101/";
      let held = 0;
      let peakHeld = 0;
      let reads = 0;
      const inFlight = new Map<string, number>();
      const artifacts: ThemeBuildArtifactFile[] = sizes.map((size, index) => {
        const path = `runtime/client/assets/file-${index}.bin`;
        return {
          path,
          mimeType: "application/octet-stream",
          size,
          sha256: sha(bytesOf(index, size)),
          read: async () => {
            reads += 1;
            held += size;
            inFlight.set(prefix + path, size);
            peakHeld = Math.max(peakHeld, held);
            return bytesOf(index, size);
          },
        };
      });
      const put = r2Bucket.put;
      r2Bucket.put = vi.fn(async (key, value, options) => {
        const result = await put(key, value, options);
        held -= inFlight.get(key) ?? 0;
        inFlight.delete(key);
        return result;
      });
      return {
        r2Bucket,
        storage,
        artifacts,
        measured: () => ({ peakHeld, reads }),
      };
    };

    // Six is what one invocation may have waiting for an answer at once.
    it("overlaps at most six small files within the largest file budget and keeps manifest order", async () => {
      const { r2Bucket, artifacts, measured } = lazyBuild([10, 10, 10, 10, 10, 10, 10, 10, 100]);
      const store = new CloudflareR2ThemeBuildArtifactStore({ r2Bucket });
      const put = r2Bucket.put;
      let active = 0;
      let peak = 0;
      r2Bucket.put = vi.fn(async (key, value, options) => {
        peak = Math.max(peak, ++active);
        if (key.endsWith("file-0.bin")) await new Promise((resolve) => setTimeout(resolve, 5));
        const result = await put(key, value, options);
        active--;
        return result;
      });
      const result = await store.persistBuildArtifacts({
        build: createDummyBuild(),
        buildInput: createDummyBuildInput(),
        artifacts,
      });
      expect(peak).toBe(6);
      expect(measured().peakHeld).toBe(100);
      expect(result.manifest.files.map((file) => file.path)).toEqual(artifacts.map((file) => file.path));
    });

    it("fills a free slot while an earlier upload is still pending", async () => {
      const { r2Bucket, artifacts, measured } = lazyBuild([20, 20, 20, 20, 20, 100]);
      const store = new CloudflareR2ThemeBuildArtifactStore({ r2Bucket });
      let release!: () => void;
      const slow = new Promise<void>((resolve) => { release = resolve; });
      const put = r2Bucket.put;
      const started: string[] = [];
      r2Bucket.put = vi.fn(async (key, value, options) => {
        started.push(key.split("/").pop()!);
        if (key.endsWith("file-0.bin")) await slow;
        return put(key, value, options);
      });
      const writing = store.persistBuildArtifacts({
        build: createDummyBuild(),
        buildInput: createDummyBuildInput(),
        artifacts,
      });
      try {
        await vi.waitFor(() => expect(started).toContain("file-4.bin"), { timeout: 1000 });
        expect(started).not.toContain("file-5.bin");
      } finally {
        release();
        await writing;
      }
      expect(measured().peakHeld).toBe(100);
    });

    it("drains the failed batch before returning and never starts the next batch or manifest", async () => {
      const { r2Bucket, artifacts, storage, measured } = lazyBuild([20, 20, 20, 100]);
      const store = new CloudflareR2ThemeBuildArtifactStore({ r2Bucket });
      const put = r2Bucket.put;
      let pending = 0;
      r2Bucket.put = vi.fn(async (key, value, options) => {
        if (key.endsWith("file-1.bin")) throw new Error("write failed");
        pending++;
        await new Promise((resolve) => setTimeout(resolve, 5));
        const result = await put(key, value, options);
        pending--;
        return result;
      });
      await expect(store.persistBuildArtifacts({
        build: createDummyBuild(),
        buildInput: createDummyBuildInput(),
        artifacts,
      })).rejects.toThrow("write failed");
      expect(pending).toBe(0);
      expect(measured().reads).toBe(3);
      expect([...storage.keys()].some((key) => key.endsWith("manifest.json"))).toBe(false);
    });

    it("stores 5000 files, never holding more than one file's bytes", async () => {
      const LARGEST = 512 * 1024;
      const sizes = Array.from({ length: 5000 }, (_, index) =>
        index === 2500 ? LARGEST : 256 + (index % 64),
      );
      const total = sizes.reduce((sum, size) => sum + size, 0);
      const { r2Bucket, storage, artifacts, measured } = lazyBuild(sizes);
      const store = new CloudflareR2ThemeBuildArtifactStore({ r2Bucket });

      const result = await store.persistBuildArtifacts({
        build: createDummyBuild(),
        buildInput: createDummyBuildInput(),
        artifacts,
      });

      expect(result.manifest.filesCount).toBe(5000);
      expect(result.manifest.totalSizeBytes).toBe(total);
      // 5000 files and the manifest.
      expect(storage.size).toBe(5001);
      expect(measured().reads).toBe(5000);
      // The most ever in flight is the largest file, of
      // a build nearly four times its size. Twice the largest is the budget.
      expect(total).toBeGreaterThan(3 * LARGEST);
      expect(measured().peakHeld).toBe(LARGEST);
      expect(measured().peakHeld).toBeLessThanOrEqual(2 * LARGEST);
      // What was stored is what each file said it was.
      const stored = storage.get(
        "storefronts/store-1/themes/theme-1/builds/build-101/runtime/client/assets/file-2500.bin",
      )!;
      expect(sha(new Uint8Array(stored.body))).toBe(artifacts[2500]!.sha256);
      expect(stored.customMetadata?.sha256).toBe(artifacts[2500]!.sha256);
      expect(result.manifest.files[2500]!.sha256).toBe(artifacts[2500]!.sha256);
    });

    // A build whose files are already stored (a retry after the manifest's
    // write failed, or a second delivery of the same build) finds every put
    // refused. Asking for each object's record beside its put was 10,000
    // requests for 5000 files, which is all one invocation may make.
    it("stores a build of 5000 files again without asking for each object", async () => {
      const sizes = Array.from({ length: 5000 }, (_, index) => 64 + (index % 7));
      const { r2Bucket, artifacts } = lazyBuild(sizes);
      const store = new CloudflareR2ThemeBuildArtifactStore({ r2Bucket });
      const first = await store.persistBuildArtifacts({
        build: createDummyBuild(),
        buildInput: createDummyBuildInput(),
        artifacts,
      });
      const count = (fn: unknown) =>
        (fn as { mock: { calls: unknown[] } }).mock.calls.length;
      const putsBefore = count(r2Bucket.put);
      const headsBefore = count(r2Bucket.head);
      const getsBefore = count(r2Bucket.get);
      const listsBefore = count(r2Bucket.list);

      const second = await store.persistBuildArtifacts({
        build: createDummyBuild(),
        buildInput: createDummyBuildInput(),
        artifacts,
      });

      expect(second.manifest).toEqual(first.manifest);
      const puts = count(r2Bucket.put) - putsBefore;
      const heads = count(r2Bucket.head) - headsBefore;
      const gets = count(r2Bucket.get) - getsBefore;
      const lists = count(r2Bucket.list) - listsBefore;
      expect(puts).toBe(5001);
      expect(heads).toBe(0);
      // The manifest, compared with the one already there.
      expect(gets).toBe(1);
      // 5000 files and the manifest, 1000 to a page.
      expect(lists).toBe(6);
      expect(puts + heads + gets + lists).toBeLessThanOrEqual(5010);
    });

    it("still refuses a different file under a stored build's path, from the listing", async () => {
      const { r2Bucket, artifacts } = lazyBuild([10, 20, 30]);
      const store = new CloudflareR2ThemeBuildArtifactStore({ r2Bucket });
      await store.persistBuildArtifacts({
        build: createDummyBuild(),
        buildInput: createDummyBuildInput(),
        artifacts,
      });
      const other = lazyBuild([10, 21, 30]).artifacts;
      await expect(
        store.persistBuildArtifacts({
          build: createDummyBuild(),
          buildInput: createDummyBuildInput(),
          artifacts: other,
        }),
      ).rejects.toThrow(/IMMUTABLE_ARTIFACT_OVERWRITE_FORBIDDEN/);
    });

    it("gives R2 each file's sha256 to check what it received", async () => {
      const { r2Bucket, artifacts } = lazyBuild([10, 20, 30]);
      const store = new CloudflareR2ThemeBuildArtifactStore({ r2Bucket });
      const { manifest } = await store.persistBuildArtifacts({
        build: createDummyBuild(),
        buildInput: createDummyBuildInput(),
        artifacts,
      });
      const puts = vi.mocked(r2Bucket.put).mock.calls;
      for (const file of manifest.files) {
        const call = puts.find(([key]) => key.endsWith(`/${file.path}`));
        expect(call?.[2]?.sha256, file.path).toBe(file.sha256);
      }
    });

    // Cloudflare documents the checksum option as a check of the received
    // object, not what a mismatch does. Core's own check above does not
    // depend on the answer; this records that it is still to be observed.
    it.todo(
      "real R2 refuses a put whose sha256 option does not match the body (staging, owner-gated)",
    );

    it("refuses a file whose bytes are not its sha256, and commits nothing", async () => {
      const { r2Bucket, storage, artifacts } = lazyBuild([100, 200, 300]);
      const honest = artifacts[1]!;
      // Same size, other bytes: only the hash can tell.
      artifacts[1] = { ...honest, read: async () => bytesOf(99, 200) };
      const store = new CloudflareR2ThemeBuildArtifactStore({ r2Bucket });

      await expect(
        store.persistBuildArtifacts({
          build: createDummyBuild(),
          buildInput: createDummyBuildInput(),
          artifacts,
        }),
      ).rejects.toThrow(/ARTIFACT_HASH_MISMATCH.*file-1\.bin/);

      const keys = [...storage.keys()];
      // The refused bytes were never put, nothing after them was read or
      // put, and the build has no manifest: it does not exist as an artifact.
      expect(keys.some((key) => key.endsWith("file-1.bin"))).toBe(false);
      expect(keys.some((key) => key.endsWith("file-2.bin"))).toBe(false);
      expect(keys.some((key) => key.endsWith("manifest.json"))).toBe(false);
    });

    it("refuses a file that declares no usable sha256 before reading anything", async () => {
      const { r2Bucket, artifacts, measured } = lazyBuild([100, 200]);
      artifacts[1] = { ...artifacts[1]!, sha256: "not-a-hash" };
      const store = new CloudflareR2ThemeBuildArtifactStore({ r2Bucket });
      await expect(
        store.persistBuildArtifacts({
          build: createDummyBuild(),
          buildInput: createDummyBuildInput(),
          artifacts,
        }),
      ).rejects.toThrow(/ARTIFACT_HASH_MISMATCH/);
      expect(measured().reads).toBe(0);
      expect(r2Bucket.put).not.toHaveBeenCalled();
    });
  });

  it("enforces provenance: rejects non-building status or mismatched identity", async () => {
    const { r2Bucket } = createMockR2();
    const store = storeTakingBytes(r2Bucket);

    const buildInput = createDummyBuildInput();

    // 1. Rejects queued build
    const queuedBuild = createDummyBuild({ status: "queued" });
    await expect(
      store.persistBuildArtifacts({
        build: queuedBuild,
        buildInput,
        artifacts: [{ path: "index.html", content: "hello", mimeType: "text/html" }],
      }),
    ).rejects.toThrow(/BUILD_PROVENANCE_MISMATCH/);

    // 2. Rejects mismatched inputHash
    const mismatchedHashBuild = createDummyBuild({ inputHash: "wrong-hash" });
    await expect(
      store.persistBuildArtifacts({
        build: mismatchedHashBuild,
        buildInput,
        artifacts: [{ path: "index.html", content: "hello", mimeType: "text/html" }],
      }),
    ).rejects.toThrow(/BUILD_PROVENANCE_MISMATCH/);
  });

  it("retrieves stored artifact via getArtifact", async () => {
    const { r2Bucket } = createMockR2();
    const store = storeTakingBytes(r2Bucket);

    const build = createDummyBuild();
    const buildInput = createDummyBuildInput();

    await store.persistBuildArtifacts({
      build,
      buildInput,
      artifacts: [
        { path: "index.html", content: "<h1>Home</h1>", mimeType: "text/html" },
        { path: "assets/binary.dat", content: new Uint8Array([1, 2, 3, 4]), mimeType: "application/octet-stream" },
      ],
    });

    const textArtifact = await store.getArtifact({
      storefrontId: "store-1",
      themeId: "theme-1",
      buildId: "build-101",
      path: "index.html",
    });

    // Described without its bytes; they are fetched when asked for.
    expect(r2Bucket.get).not.toHaveBeenCalled();
    expect(textArtifact?.size).toBe(13);
    expect(textArtifact?.sha256).toBe(calculateArtifactSha256("<h1>Home</h1>"));
    expect(new TextDecoder().decode(await textArtifact!.read())).toBe(
      "<h1>Home</h1>",
    );
    expect(textArtifact?.mimeType).toBe("text/html");

    const binaryArtifact = await store.getArtifact({
      storefrontId: "store-1",
      themeId: "theme-1",
      buildId: "build-101",
      path: "assets/binary.dat",
    });

    expect(Array.from(await binaryArtifact!.read())).toEqual([1, 2, 3, 4]);
  });

  describe("registered static pages", () => {
    const HOME_HTML = "<!doctype html><h1>Home A</h1>";
    const starterInput = (
      renderPolicy: { mode: "ssg" } | { mode: "ssr" },
      templateType = "index",
    ): StorefrontThemeBuildInput => ({
      ...createDummyBuildInput(),
      files: starterThemeWorkspaceFiles().map((file) => ({
        path: file.path,
        content: file.content,
      })),
      entry: "src/routes/index.tsx",
      framework: "tanstack-start",
      contentSnapshot: {
        publicationId: "pub-1",
        storefrontId: "store-1",
        themeId: "theme-1",
        documents: [
          {
            item: {
              id: "item-1",
              publicationId: "pub-1",
              itemType: "template",
              contentId: "tpl-1",
              revisionId: "tpl-rev-1",
              metadata: {
                templateType,
                ...(templateType === "account" ? { routePath: "/account" } : {}),
              },
            },
            document: { version: 1, sections: [], renderPolicy },
          },
        ],
      } as NonNullable<StorefrontThemeBuildInput["contentSnapshot"]>,
    });
    const startArtifacts = (): ArtifactBytes[] => [
      { path: "preview/index.html", content: "<html></html>", mimeType: "text/html" },
      {
        path: "runtime/server/index.js",
        content: "export default { fetch() {} }",
        mimeType: "application/javascript",
      },
      { path: "runtime/client/index.html", content: HOME_HTML, mimeType: "text/html" },
      {
        path: "runtime/client/account/index.html",
        content: "<h1>account</h1>",
        mimeType: "text/html",
      },
      {
        path: "runtime/client/assets/app.js",
        content: "export {};",
        mimeType: "application/javascript",
      },
    ];
    const runnerManifest = {
      artifactEntry: "preview/index.html",
      metadata: {
        runtime: "cloudflare-worker",
        workerEntry: "runtime/server/index.js",
        clientAssetsDirectory: "runtime/client",
        previewEntry: "preview/index.html",
        // A runner cannot register pages: the store derives them itself.
        staticPages: [
          {
            path: "/account",
            artifactPath: "runtime/client/account/index.html",
            sha256: "0".repeat(64),
          },
        ],
      },
    };

    it("freezes the server-registered page list, with the uploaded HTML's hash, in the canonical manifest", async () => {
      const { r2Bucket } = createMockR2();
      const store = storeTakingBytes(r2Bucket);
      const result = await store.persistBuildArtifacts({
        build: createDummyBuild(),
        buildInput: starterInput({ mode: "ssg" }),
        artifacts: startArtifacts(),
        runnerManifest,
      });
      expect(result.manifest.runtime?.staticPages).toEqual([
        {
          path: "/",
          artifactPath: "runtime/client/index.html",
          sha256: calculateArtifactSha256(HOME_HTML),
        },
      ]);
    });

    it("keeps a manifest without SSG pages exactly as before", async () => {
      const { r2Bucket } = createMockR2();
      const store = storeTakingBytes(r2Bucket);
      const result = await store.persistBuildArtifacts({
        build: createDummyBuild(),
        buildInput: starterInput({ mode: "ssr" }),
        artifacts: startArtifacts(),
        runnerManifest,
      });
      expect(result.manifest.runtime).toEqual({
        kind: "cloudflare-worker",
        workerEntry: "runtime/server/index.js",
        clientAssetsDirectory: "runtime/client",
        previewEntry: "preview/index.html",
      });
    });

    it("persists an Astro build that claims SSG exactly as before, registering nothing", async () => {
      const { r2Bucket, storage } = createMockR2();
      const store = storeTakingBytes(r2Bucket);
      const result = await store.persistBuildArtifacts({
        build: createDummyBuild(),
        buildInput: { ...starterInput({ mode: "ssg" }, "account"), framework: "astro" },
        artifacts: startArtifacts(),
        runnerManifest,
      });
      expect(result.manifest.runtime).toEqual({
        kind: "cloudflare-worker",
        workerEntry: "runtime/server/index.js",
        clientAssetsDirectory: "runtime/client",
        previewEntry: "preview/index.html",
      });
      expect(storage.size).toBe(startArtifacts().length + 1);
    });

    it("refuses an ineligible SSG claim before writing anything", async () => {
      const { r2Bucket, storage } = createMockR2();
      const store = storeTakingBytes(r2Bucket);
      await expect(
        store.persistBuildArtifacts({
          build: createDummyBuild(),
          buildInput: starterInput({ mode: "ssg" }, "account"),
          artifacts: startArtifacts(),
          runnerManifest,
        }),
      ).rejects.toThrow(/SSG_PAGE_NOT_ELIGIBLE/);
      expect(storage.size).toBe(0);
    });

    it("records independent public HTML but refuses public or SPA output at the prerender URL", async () => {
      const ssgViteConfig = `import { defineConfig } from "vite";
import { cloudflare } from "@cloudflare/vite-plugin";
import { tanstackStart } from "@tanstack/react-start/plugin/vite";
import react from "@vitejs/plugin-react";
export default defineConfig({
  plugins: [
    cloudflare({ viteEnvironment: { name: "ssr" } }),
    tanstackStart({
      prerender: { enabled: true, crawlLinks: false, autoStaticPathsDiscovery: false },
      pages: [{ path: "/" }],
    }),
    react(),
  ],
});`;
      for (const source of ["public", "spa-shell", "prerender"] as const) {
        const { r2Bucket, storage } = createMockR2();
        const store = storeTakingBytes(r2Bucket);
        const input = starterInput({ mode: "ssg" }, "index");
        const verification = "runtime/client/google1234.html";
        const pending = store.persistBuildArtifacts({
            build: {
              ...createDummyBuild(),
              compilerId: "tanstack-start-native",
            },
            buildInput: {
              ...input,
              compilerId: "tanstack-start-native",
              buildMode: "native",
              files: [
                ...input.files.filter((f) => !f.path.startsWith("vite.config.")),
                { path: "vite.config.ts", content: ssgViteConfig },
              ],
            },
            artifacts: [
              { path: verification, content: "verify", mimeType: "text/html" },
              { path: "runtime/server/index.js", content: "export default { fetch() {} }", mimeType: "application/javascript" },
              { path: "runtime/client/index.html", content: HOME_HTML, mimeType: "text/html" },
              { path: "runtime/client/assets/app.js", content: "export {};", mimeType: "application/javascript" },
            ],
            runnerManifest: {
              metadata: {
                runtime: "cloudflare-worker",
                workerEntry: "runtime/server/index.js",
                clientAssetsDirectory: "runtime/client",
                nativeProof: {
                  version: "np-2",
                  toolchain: { vite: "8.3.3" },
                  sdk: {
                    environments: [
                      { name: "client", output: "client", specifiers: [], edges: 0, sentinelFiles: [] },
                      { name: "ssr", output: "server", specifiers: [], edges: 0, sentinelFiles: [] },
                    ],
                  },
                  html: [{ path: "runtime/client/index.html", source }, { path: verification, source:"public" }],
                },
              },
            },
          });
        if (source === "prerender") {
          const result = await pending;
          expect(result.manifest.runtime?.publicHtml).toEqual([verification]);
          continue;
        }
        await expect(pending).rejects.toThrow(
          new RegExp(`SSG_PAGE_NOT_ELIGIBLE:.*${source}.*runtime/client/index\\.html.*/`),
        );
        expect(storage.size).toBe(0);
      }
    });
  });
});
