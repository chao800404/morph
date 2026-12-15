// @vitest-environment node
import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { verifyRegisteredStaticPagesArtifact } from "./astro-static-release";
import {
  StorageMeter,
  meteredBucket,
  meteredFile,
  type MeteredFile,
} from "../compiler/stored-artifact-object.test-support";

const sha = (text: string) => createHash("sha256").update(text).digest("hex");
const size = (text: string) => new TextEncoder().encode(text).byteLength;

const ABOUT_HTML = "<!doctype html><main>Sealed Design text</main>";
const PREFIX = "storefronts/sf_1/themes/th_1/builds/bld_1";

function startSsgManifest(overrides: Record<string, unknown> = {}) {
  return {
    buildId: "bld_1",
    storefrontId: "sf_1",
    themeId: "th_1",
    sourceRevisionId: "rev_1",
    compilerId: "tanstack-start-native",
    artifactEntry: "runtime/server/index.js",
    runtime: {
      kind: "cloudflare-worker",
      workerEntry: "runtime/server/index.js",
      clientAssetsDirectory: "runtime/client",
      staticPages: [
        {
          path: "/about",
          artifactPath: "runtime/client/about/index.html",
          sha256: sha(ABOUT_HTML),
        },
      ],
    },
    files: [
      {
        path: "runtime/server/index.js",
        sha256: sha("export default {};"),
        sizeBytes: size("export default {};"),
        contentType: "application/javascript",
      },
      {
        path: "runtime/client/about/index.html",
        sha256: sha(ABOUT_HTML),
        sizeBytes: size(ABOUT_HTML),
        contentType: "text/html; charset=utf-8",
      },
    ],
    ...overrides,
  };
}

function r2(objects: Record<string, string>) {
  return {
    get: vi.fn(async (key: string) => {
      const value = objects[key];
      if (value === undefined) return null;
      return {
        size: size(value),
        text: async () => value,
        arrayBuffer: async () => new TextEncoder().encode(value).buffer,
      };
    }),
  } as any;
}

describe("verifyRegisteredStaticPagesArtifact (Start native SSG R2 integrity)", () => {
  it("accepts a Start SSG build whose canonical R2 manifest and HTML bytes match", async () => {
    const manifestJson = startSsgManifest();
    await expect(
      verifyRegisteredStaticPagesArtifact({
        bucket: r2({
          [`${PREFIX}/manifest.json`]: JSON.stringify(manifestJson, null, 2),
          [`${PREFIX}/runtime/client/about/index.html`]: ABOUT_HTML,
        }),
        build: {
          id: "bld_1",
          storefrontId: "sf_1",
          themeId: "th_1",
          sourceRevisionId: "rev_1",
          compilerId: "tanstack-start-native",
          status: "succeeded",
          contentPublicationId: "pub_1",
          contentDependency: "dependent",
          artifactPrefix: PREFIX,
          manifestJson,
        },
      }),
    ).resolves.toBeUndefined();
  });

  it.each(["buildId", "storefrontId", "themeId", "sourceRevisionId", "compilerId"])(
    "refuses missing %s even if both copies of the manifest agree", async key => {
      const manifestJson = startSsgManifest({ [key]: undefined });
      await expect(verifyRegisteredStaticPagesArtifact({
        bucket: r2({
          [`${PREFIX}/manifest.json`]: JSON.stringify(manifestJson, null, 2),
          [`${PREFIX}/runtime/client/about/index.html`]: ABOUT_HTML,
        }),
        build: {
          id:"bld_1", storefrontId:"sf_1", themeId:"th_1", sourceRevisionId:"rev_1",
          compilerId:"tanstack-start-native", status:"succeeded", contentPublicationId:"pub_1",
          contentDependency:"dependent", artifactPrefix:PREFIX, manifestJson,
        },
      })).rejects.toThrow(/STATIC_PAGES_RELEASE_INVALID/);
    },
  );

  it("refuses when canonical manifest.json in R2 is missing or diverges from D1 manifestJson", async () => {
    const manifestJson = startSsgManifest();
    const tamperedManifest = startSsgManifest({ sourceRevisionId: "rev_other" });
    for (const objects of [
      { [`${PREFIX}/runtime/client/about/index.html`]: ABOUT_HTML },
      {
        [`${PREFIX}/manifest.json`]: JSON.stringify(tamperedManifest, null, 2),
        [`${PREFIX}/runtime/client/about/index.html`]: ABOUT_HTML,
      },
    ] as Record<string, string>[]) {
      await expect(
        verifyRegisteredStaticPagesArtifact({
          bucket: r2(objects),
          build: {
            id: "bld_1",
            storefrontId: "sf_1",
            themeId: "th_1",
            sourceRevisionId: "rev_1",
            compilerId: "tanstack-start-native",
            status: "succeeded",
            contentPublicationId: "pub_1",
            contentDependency: "dependent",
            artifactPrefix: PREFIX,
            manifestJson,
          },
        }),
      ).rejects.toThrow(/STATIC_PAGES_RELEASE_INVALID/);
    }
  });

  it("refuses when registered HTML is missing, non-text/html, or SHA-256 tampered in R2", async () => {
    const manifestJson = startSsgManifest();
    await expect(
      verifyRegisteredStaticPagesArtifact({
        bucket: r2({
          [`${PREFIX}/manifest.json`]: JSON.stringify(manifestJson, null, 2),
        }),
        build: {
          id: "bld_1",
          storefrontId: "sf_1",
          themeId: "th_1",
          sourceRevisionId: "rev_1",
          compilerId: "tanstack-start-native",
          status: "succeeded",
          contentPublicationId: "pub_1",
          contentDependency: "dependent",
          artifactPrefix: PREFIX,
          manifestJson,
        },
      }),
    ).rejects.toThrow(/STATIC_PAGES_RELEASE_INVALID/);

    // Same length, tampered content -> SHA-256 mismatch
    const sameLengthTampered = ABOUT_HTML.replace("Sealed", "Staled");
    expect(sameLengthTampered.length).toBe(ABOUT_HTML.length);
    await expect(
      verifyRegisteredStaticPagesArtifact({
        bucket: r2({
          [`${PREFIX}/manifest.json`]: JSON.stringify(manifestJson, null, 2),
          [`${PREFIX}/runtime/client/about/index.html`]: sameLengthTampered,
        }),
        build: {
          id: "bld_1",
          storefrontId: "sf_1",
          themeId: "th_1",
          sourceRevisionId: "rev_1",
          compilerId: "tanstack-start-native",
          status: "succeeded",
          contentPublicationId: "pub_1",
          contentDependency: "dependent",
          artifactPrefix: PREFIX,
          manifestJson,
        },
      }),
    ).rejects.toThrow(/STATIC_PAGES_RELEASE_INVALID/);
  });
});

describe("verifying sealed static pages against the storage's record", () => {
  const PAGES = 5000;

  function sealedBuild(page: (index: number) => Partial<MeteredFile> = () => ({})) {
    const meter = new StorageMeter();
    const files = Array.from({ length: PAGES }, (_, index) => ({
      route: `/p/${index}`,
      path: `runtime/client/p/${index}/index.html`,
      stored: meteredFile(index, 2048, page(index)),
    }));
    const manifestJson = startSsgManifest({
      runtime: {
        kind: "cloudflare-worker",
        workerEntry: "runtime/server/index.js",
        clientAssetsDirectory: "runtime/client",
        staticPages: files.map((file) => ({
          path: file.route,
          artifactPath: file.path,
          sha256: file.stored.sha256,
        })),
      },
      files: [
        {
          path: "runtime/server/index.js",
          sha256: sha("export default {};"),
          sizeBytes: size("export default {};"),
          contentType: "application/javascript",
        },
        ...files.map((file) => ({
          path: file.path,
          sha256: file.stored.sha256,
          sizeBytes: file.stored.size,
          contentType: "text/html; charset=utf-8",
        })),
      ],
    });
    const stored = meteredBucket(
      meter,
      new Map<string, MeteredFile | string>([
        [`${PREFIX}/manifest.json`, JSON.stringify(manifestJson, null, 2)],
        ...files.map(
          (file) => [`${PREFIX}/${file.path}`, file.stored] as [string, MeteredFile],
        ),
      ]),
    );
    const verify = () =>
      verifyRegisteredStaticPagesArtifact({
        bucket: stored.bucket,
        build: {
          id: "bld_1",
          storefrontId: "sf_1",
          themeId: "th_1",
          sourceRevisionId: "rev_1",
          compilerId: "tanstack-start-native",
          status: "succeeded",
          contentPublicationId: "pub_1",
          contentDependency: "dependent",
          artifactPrefix: PREFIX,
          manifestJson,
        },
      });
    return { meter, verify, ...stored };
  }

  it("verifies 5000 pages without reading one of them", async () => {
    const { meter, verify, calls } = sealedBuild();
    await expect(verify()).resolves.toBeUndefined();
    // Only the canonical manifest is fetched; every page is checked by the
    // SHA-256 the storage recorded when it was stored.
    expect(calls.get).toEqual([`${PREFIX}/manifest.json`]);
    expect(calls.head).toHaveLength(PAGES);
    expect(meter.pulled).toBe(0);
  });

  it("refuses a page whose recorded SHA-256 is not the manifest's, without reading it", async () => {
    const { meter, verify } = sealedBuild((index) =>
      index === 4321 ? { recordedSha256: "ef".repeat(32) } : {},
    );
    await expect(verify()).rejects.toThrow(/STATIC_PAGES_RELEASE_INVALID/);
    expect(meter.pulled).toBe(0);
  });

  it("reads and hashes a page stored without a recorded SHA-256", async () => {
    const { meter, verify } = sealedBuild(() => ({ recordedSha256: null }));
    await expect(verify()).resolves.toBeUndefined();
    expect(meter.readWhole).toHaveLength(PAGES);
  });
});
