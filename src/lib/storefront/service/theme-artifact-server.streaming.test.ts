// @vitest-environment node
import { describe, expect, it } from "vitest";
import type { CanonicalThemeBuildManifest } from "../compiler/theme-build-artifact-store.types";
import {
  StorageMeter,
  meteredBucket,
  meteredFile,
  type MeteredFile,
} from "../compiler/stored-artifact-object.test-support";
import {
  PRODUCTION_ARTIFACT_POLICY,
  serveThemeArtifact,
} from "./theme-artifact-server";

/**
 * Serving a file whose integrity is checked (a static page, a sealed static
 * site's file) must not read the file to check it: the largest file a build
 * may hold is 25 MiB, a build 5000 files, and the isolate has 128 MB for
 * every request it is answering at once.
 */

const MIB = 1024 * 1024;
const LARGEST = 25 * MIB;
const PREFIX = "storefronts/sf/themes/th/builds/b1";

function build(files: Record<string, MeteredFile>) {
  const meter = new StorageMeter();
  const manifest = {
    artifactEntry: "runtime/client/index.html",
    files: Object.entries(files).map(([path, file]) => ({
      path,
      contentType: file.contentType ?? "application/octet-stream",
      sizeBytes: file.size,
      sha256: file.sha256,
    })),
  } as unknown as CanonicalThemeBuildManifest;
  const stored = meteredBucket(
    meter,
    new Map(
      Object.entries(files).map(([path, file]) => [`${PREFIX}/${path}`, file]),
    ),
  );
  const serve = (
    path: string,
    init: RequestInit = {},
    verify: { verifySha256?: boolean; verifySize?: boolean } = {
      verifySha256: true,
      verifySize: true,
    },
    etagScope: string | undefined = "ssg:rel_1",
  ) =>
    serveThemeArtifact({
      request: new Request("https://shop.example/", init),
      artifactPrefix: PREFIX,
      manifest,
      artifactPath: path,
      r2Bucket: stored.bucket,
      policy: PRODUCTION_ARTIFACT_POLICY,
      ...(etagScope ? { etagScope } : {}),
      ...verify,
    });
  return { meter, serve, ...stored };
}

async function drain(response: Response, meter: StorageMeter) {
  let received = 0;
  const reader = response.body!.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    received += value.byteLength;
    meter.sink(value.byteLength);
  }
  return received;
}

describe("serving a verified artifact file", () => {
  it("streams a 25 MiB file from storage, holding a piece of it", async () => {
    const page = meteredFile(1, LARGEST, { contentType: "text/html" });
    const { meter, serve } = build({ "runtime/client/index.html": page });

    const result = await serve("runtime/client/index.html");
    if (!result.success) throw new Error(result.failure.kind);
    // Verified and ready to answer before any byte left storage.
    expect(meter.pulled).toBe(0);
    expect(result.response.status).toBe(200);
    expect(result.response.headers.get("etag")).toBe(
      `"ssg:rel_1:${page.sha256}"`,
    );

    expect(await drain(result.response, meter)).toBe(LARGEST);
    expect(meter.readWhole).toEqual([]);
    expect(meter.maxInFlight).toBeLessThanOrEqual(MIB);
  });

  it("answers every one of 5000 files without the build ever being held", async () => {
    const files: Record<string, MeteredFile> = {};
    for (let index = 0; index < 5000; index += 1) {
      files[`runtime/client/p/${index}.html`] = meteredFile(index, 2048, {
        contentType: "text/html",
      });
    }
    const { meter, serve } = build(files);
    for (const path of Object.keys(files)) {
      const result = await serve(path);
      if (!result.success) throw new Error(result.failure.kind);
      expect(await drain(result.response, meter)).toBe(2048);
    }
    expect(meter.readWhole).toEqual([]);
    expect(meter.maxInFlight).toBeLessThanOrEqual(2048);
  });

  it("refuses a file the storage recorded another SHA-256 for, and does not read it to make sure", async () => {
    const page = meteredFile(1, 4096, {
      contentType: "text/html",
      recordedSha256: "cd".repeat(32),
    });
    const { meter, serve, calls } = build({ "runtime/client/index.html": page });

    const result = await serve("runtime/client/index.html");
    expect(result).toMatchObject({
      success: false,
      failure: { kind: "OBJECT_MISMATCH", status: 500 },
    });
    expect(meter.pulled).toBe(0);
    expect(calls.cancelled).toBe(1);
  });

  it("does not acknowledge a cached copy of a file whose record is not the manifest's", async () => {
    const page = meteredFile(1, 4096, {
      contentType: "text/html",
      recordedSha256: "cd".repeat(32),
    });
    const { serve } = build({ "runtime/client/index.html": page });
    const result = await serve("runtime/client/index.html", {
      headers: { "if-none-match": `"ssg:rel_1:${page.sha256}"` },
    });
    expect(result).toMatchObject({
      success: false,
      failure: { kind: "OBJECT_MISMATCH" },
    });
  });

  it("still hashes an object stored without a recorded SHA-256", async () => {
    const page = meteredFile(1, 4096, {
      contentType: "text/html",
      recordedSha256: null,
    });
    const { meter, serve } = build({ "runtime/client/index.html": page });
    const result = await serve("runtime/client/index.html");
    if (!result.success) throw new Error(result.failure.kind);
    expect(new Uint8Array(await result.response.arrayBuffer()).byteLength).toBe(
      4096,
    );
    expect(meter.readWhole).toHaveLength(1);

    // ...and refuses it when the bytes are not the manifest's.
    const other = build({
      "runtime/client/index.html": { ...page, sha256: "0".repeat(64) },
    });
    expect(await other.serve("runtime/client/index.html")).toMatchObject({
      success: false,
      failure: { kind: "OBJECT_MISMATCH" },
    });
  });

  it("answers 304 with the same validator and without reading the file", async () => {
    const page = meteredFile(1, LARGEST, { contentType: "text/html" });
    const { meter, serve, calls } = build({ "runtime/client/index.html": page });
    const etag = `"ssg:rel_1:${page.sha256}"`;
    for (const header of [etag, `W/${etag}`, `"other", ${etag}`, "*"]) {
      const result = await serve("runtime/client/index.html", {
        headers: { "if-none-match": header },
      });
      if (!result.success) throw new Error(result.failure.kind);
      expect(result.response.status).toBe(304);
      expect(result.response.headers.get("etag")).toBe(etag);
      expect(result.response.body).toBeNull();
    }
    expect(meter.pulled).toBe(0);
    // The storage's stream is let go of, not left open.
    expect(calls.cancelled).toBe(4);
  });

  it("answers HEAD with the headers of GET and no body, without reading the file", async () => {
    const page = meteredFile(1, LARGEST, { contentType: "text/html" });
    const { meter, serve, calls } = build({ "runtime/client/index.html": page });
    const get = await serve("runtime/client/index.html");
    const head = await serve("runtime/client/index.html", { method: "HEAD" });
    if (!get.success || !head.success) throw new Error("not served");
    expect(head.response.status).toBe(200);
    expect(head.response.body).toBeNull();
    expect([...head.response.headers]).toEqual([...get.response.headers]);
    expect(meter.pulled).toBe(0);
    expect(calls.cancelled).toBe(1);
    await get.response.body?.cancel();
  });

  it("streams an unverified client asset as before, with the storage's ETag", async () => {
    const asset = meteredFile(2, LARGEST, { contentType: "model/gltf-binary" });
    const { meter, serve } = build({ "runtime/client/scene.glb": asset });
    const result = await serve("runtime/client/scene.glb", {}, {}, undefined);
    if (!result.success) throw new Error(result.failure.kind);
    expect(result.response.headers.get("etag")).toBe(
      `"etag-${asset.sha256.slice(0, 8)}"`,
    );
    expect(result.response.headers.get("cache-control")).toBe(
      "public, max-age=31536000, immutable",
    );
    expect(await drain(result.response, meter)).toBe(LARGEST);
    expect(meter.readWhole).toEqual([]);
    expect(meter.maxInFlight).toBeLessThanOrEqual(MIB);
  });
});
