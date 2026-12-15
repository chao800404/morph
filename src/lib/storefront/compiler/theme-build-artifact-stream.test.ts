// @vitest-environment node
import { describe, expect, it } from "vitest";
import {
  CloudflareR2ThemeBuildArtifactStore,
  buildThemeArtifactPrefix,
} from "./cloudflare-r2-theme-build-artifact-store";
import { FakeThemeBuildArtifactStore } from "./fake-theme-build-artifact-store";
import { readStoredArtifactBody } from "./stored-artifact-object";
import {
  StorageMeter,
  meteredBucket,
  meteredFile,
} from "./stored-artifact-object.test-support";
import { themeBuildArtifactFromBytes } from "./theme-build-artifact-file";

const MIB = 1024 * 1024;
const scope = { storefrontId: "sf", themeId: "th", buildId: "b1" };
const PREFIX = buildThemeArtifactPrefix("sf", "th", "b1");

describe("the artifact store's streaming read", () => {
  it("opens a 25 MiB file for serving without reading it", async () => {
    const meter = new StorageMeter();
    const file = meteredFile(5, 25 * MIB);
    const { bucket } = meteredBucket(
      meter,
      new Map([[`${PREFIX}/runtime/client/scene.glb`, file]]),
    );
    const store = new CloudflareR2ThemeBuildArtifactStore({ r2Bucket: bucket });

    const opened = await store.openArtifactStream({
      ...scope,
      path: "runtime/client/scene.glb",
      expected: { sizeBytes: file.size, sha256: file.sha256 },
    });
    if (!opened.ok) throw new Error(opened.reason);
    expect(opened.body).toBeInstanceOf(ReadableStream);
    expect(meter.pulled).toBe(0);

    let received = 0;
    const reader = (opened.body as ReadableStream<Uint8Array>).getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      received += value.byteLength;
      meter.sink(value.byteLength);
    }
    expect(received).toBe(file.size);
    expect(meter.readWhole).toEqual([]);
    expect(meter.maxInFlight).toBeLessThanOrEqual(MIB);
  });

  it("refuses a file the storage recorded another SHA-256 for", async () => {
    const meter = new StorageMeter();
    const file = meteredFile(5, 1024, { recordedSha256: "ab".repeat(32) });
    const { bucket } = meteredBucket(meter, new Map([[`${PREFIX}/a.js`, file]]));
    const store = new CloudflareR2ThemeBuildArtifactStore({ r2Bucket: bucket });
    expect(
      await store.openArtifactStream({
        ...scope,
        path: "a.js",
        expected: { sizeBytes: file.size, sha256: file.sha256 },
      }),
    ).toEqual({ ok: false, reason: "MISMATCH" });
    expect(meter.pulled).toBe(0);
  });

  it("says a file is missing, and refuses a path that leaves the build", async () => {
    const { bucket } = meteredBucket(new StorageMeter(), new Map());
    const store = new CloudflareR2ThemeBuildArtifactStore({ r2Bucket: bucket });
    const expected = { sizeBytes: 1, sha256: "0".repeat(64) };
    expect(
      await store.openArtifactStream({ ...scope, path: "a.js", expected }),
    ).toEqual({ ok: false, reason: "MISSING" });
    await expect(
      store.openArtifactStream({ ...scope, path: "../b2/a.js", expected }),
    ).rejects.toThrow(/ARTIFACT_PATH_TRAVERSAL/);
  });

  it("is answered by the in-memory store the same way", async () => {
    const store = new FakeThemeBuildArtifactStore();
    const artifact = themeBuildArtifactFromBytes({
      path: "index.html",
      content: "<h1>hi</h1>",
      mimeType: "text/html",
    });
    store.storedObjects.set(`${PREFIX}/index.html`, {
      content: "<h1>hi</h1>",
      mimeType: "text/html",
      sha256: artifact.sha256,
      sizeBytes: artifact.size,
    });
    const expected = { sizeBytes: artifact.size, sha256: artifact.sha256 };
    const opened = await store.openArtifactStream({
      ...scope,
      path: "index.html",
      expected,
    });
    if (!opened.ok) throw new Error(opened.reason);
    expect(
      new TextDecoder().decode(await readStoredArtifactBody(opened.body)),
    ).toBe("<h1>hi</h1>");
    expect(
      await store.openArtifactStream({
        ...scope,
        path: "index.html",
        expected: { ...expected, sha256: "0".repeat(64) },
      }),
    ).toEqual({ ok: false, reason: "MISMATCH" });
    expect(
      await store.openArtifactStream({ ...scope, path: "nope.html", expected }),
    ).toEqual({ ok: false, reason: "MISSING" });
  });
});
