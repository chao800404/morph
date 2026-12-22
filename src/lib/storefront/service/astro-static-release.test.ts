// @vitest-environment node
import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import {
  verifyRegisteredStaticPagesArtifact,
  verifyStaticAstroRelease,
} from "./astro-static-release";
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

  it("verifies a registered page whose bytes are referenced from an earlier immutable build", async () => {
    const manifestJson = startSsgManifest();
    manifestJson.files[1] = Object.assign({}, manifestJson.files[1]!, {
      storedBuildId: "bld_origin",
    });
    const originPrefix = "storefronts/sf_1/themes/th_1/builds/bld_origin";
    await expect(
      verifyRegisteredStaticPagesArtifact({
        bucket: r2({
          [`${PREFIX}/manifest.json`]: JSON.stringify(manifestJson, null, 2),
          [`${originPrefix}/runtime/client/about/index.html`]: ABOUT_HTML,
        }),
        build: {
          id: "bld_1", storefrontId: "sf_1", themeId: "th_1",
          sourceRevisionId: "rev_1", compilerId: "tanstack-start-native",
          status: "succeeded", contentPublicationId: "pub_1",
          contentDependency: "dependent", artifactPrefix: PREFIX, manifestJson,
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

  function sealedBuild(
    page: (index: number) => Partial<MeteredFile> = () => ({}),
    bucketOptions: Parameters<typeof meteredBucket>[2] = {},
  ) {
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
      bucketOptions,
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
    // This used to expect one request per page for its record (5000). That
    // is half of what one invocation may ask for, spent before the publish
    // does anything else; the records are now read as a listing of the
    // build's prefix, 1000 objects to a page (5000 pages and the manifest).
    expect(calls.head).toEqual([]);
    expect(calls.list).toHaveLength(6);
    expect(meter.pulled).toBe(0);
  });

  it("verifies pages by the SHA-256 the store wrote beside each, when the listing carries no other", async () => {
    const { meter, verify, calls } = sealedBuild(() => ({}), {
      listChecksums: false,
    });
    await expect(verify()).resolves.toBeUndefined();
    expect(calls.head).toEqual([]);
    expect(meter.pulled).toBe(0);
  });

  it("refuses a page the listing names another SHA-256 beside, without reading it", async () => {
    const { meter, verify } = sealedBuild(
      (index) => (index === 4321 ? { metadataSha256: "ef".repeat(32) } : {}),
      { listChecksums: false },
    );
    await expect(verify()).rejects.toThrow(/STATIC_PAGES_RELEASE_INVALID/);
    expect(meter.pulled).toBe(0);
  });

  it("refuses a page whose two recorded SHA-256 disagree, though one is the manifest's", async () => {
    // The store's own record says the manifest's hash; the storage's says
    // another. Neither is taken: the page is asked for on its own, and the
    // storage's record refuses it.
    const { meter, verify, calls } = sealedBuild((index) =>
      index === 7 ? { recordedSha256: "ab".repeat(32) } : {},
    );
    await expect(verify()).rejects.toThrow(/STATIC_PAGES_RELEASE_INVALID/);
    expect(calls.head).toHaveLength(1);
    expect(meter.pulled).toBe(0);
  });

  it("refuses a page that is not in the listing", async () => {
    const { verify, bucket } = sealedBuild();
    const list = bucket.list!.bind(bucket);
    bucket.list = (async (options) => {
      const page = await list(options);
      return {
        ...page,
        objects: page.objects.filter(
          (object) => !object.key.endsWith("/p/99/index.html"),
        ),
      };
    }) as NonNullable<typeof bucket.list>;
    await expect(verify()).rejects.toThrow(/STATIC_PAGES_RELEASE_INVALID/);
  });

  it("refuses a listing that does not end", async () => {
    const { verify, bucket } = sealedBuild();
    bucket.list = (async () => ({
      objects: [],
      truncated: true,
      cursor: "again",
    })) as NonNullable<typeof bucket.list>;
    await expect(verify()).rejects.toThrow(/STORED_ARTIFACT_LISTING/);
  });

  it("checks one page at a time on a bucket that cannot list, as before", async () => {
    const { meter, verify, calls } = sealedBuild(() => ({}), { list: false });
    await expect(verify()).resolves.toBeUndefined();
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
    // A page with no record at all: neither the storage's checksum nor the
    // SHA-256 the store writes beside an object.
    const { meter, verify } = sealedBuild(() => ({
      recordedSha256: null,
      metadataSha256: null,
    }));
    await expect(verify()).resolves.toBeUndefined();
    expect(meter.readWhole).toHaveLength(PAGES);
  });
});

describe("verifying a static Astro release of 5000 files", () => {
  const FILES = 5000;
  const INDEX = "<!doctype html><main>Home</main>";

  function sealedSite(
    asset: (index: number) => Partial<MeteredFile> = () => ({}),
  ) {
    const meter = new StorageMeter();
    const assets = Array.from({ length: FILES - 1 }, (_, index) => ({
      path: `runtime/client/_astro/${index}.bin`,
      stored: meteredFile(index, 1024, asset(index)),
    }));
    const manifestJson = {
      buildId: "bld_1",
      storefrontId: "sf_1",
      themeId: "th_1",
      sourceRevisionId: "rev_1",
      compilerId: "astro-native",
      artifactEntry: "runtime/client/index.html",
      runtime: {
        kind: "static",
        clientAssetsDirectory: "runtime/client",
        staticPages: [
          {
            path: "/",
            artifactPath: "runtime/client/index.html",
            sha256: sha(INDEX),
          },
        ],
      },
      files: [
        {
          path: "runtime/client/index.html",
          sha256: sha(INDEX),
          sizeBytes: size(INDEX),
          contentType: "text/html; charset=utf-8",
        },
        ...assets.map((file) => ({
          path: file.path,
          sha256: file.stored.sha256,
          sizeBytes: file.stored.size,
          contentType: "application/octet-stream",
        })),
      ],
    };
    const index: MeteredFile = { size: size(INDEX), seed: 0, sha256: sha(INDEX) };
    const stored = meteredBucket(
      meter,
      new Map<string, MeteredFile | string>([
        [`${PREFIX}/manifest.json`, JSON.stringify(manifestJson, null, 2)],
        [`${PREFIX}/runtime/client/index.html`, index],
        ...assets.map(
          (file) => [`${PREFIX}/${file.path}`, file.stored] as [string, MeteredFile],
        ),
      ]),
    );
    const verify = () =>
      verifyStaticAstroRelease({
        enabled: true,
        bucket: stored.bucket,
        build: {
          id: "bld_1",
          storefrontId: "sf_1",
          themeId: "th_1",
          sourceRevisionId: "rev_1",
          compilerId: "astro-native",
          status: "succeeded",
          contentPublicationId: "pub_1",
          contentDependency: "dependent",
          artifactPrefix: PREFIX,
          manifestJson,
        },
        release: {
          storefrontId: "sf_1",
          themeId: "th_1",
          sourceRevisionId: "rev_1",
          themeBuildId: "bld_1",
          contentPublicationId: "pub_1",
        },
      });
    return { meter, verify, ...stored };
  }

  // A publish or a rollback verifies the whole sealed site in one
  // invocation, which may make 10,000 requests by default. One request per
  // file for its record was 5000 of them before anything else was done.
  it("asks storage a handful of times, not once per file", async () => {
    const { meter, verify, calls } = sealedSite();
    await expect(verify()).resolves.toBeUndefined();
    expect(calls.get).toEqual([`${PREFIX}/manifest.json`]);
    expect(calls.head).toEqual([]);
    // 5000 files and the manifest, 1000 to a page.
    expect(calls.list).toHaveLength(6);
    expect(
      calls.get.length + calls.head.length + calls.list.length,
    ).toBeLessThanOrEqual(10);
    expect(meter.pulled).toBe(0);
  });

  it("refuses the site when one file's recorded SHA-256 is not the manifest's", async () => {
    const { meter, verify } = sealedSite((index) =>
      index === 3210
        ? { recordedSha256: "cd".repeat(32), metadataSha256: "cd".repeat(32) }
        : {},
    );
    await expect(verify()).rejects.toThrow(/ASTRO_STATIC_RELEASE_INVALID/);
    expect(meter.pulled).toBe(0);
  });

  it("refuses the site when one file is not the size the manifest records", async () => {
    const { verify, bucket } = sealedSite();
    const list = bucket.list!.bind(bucket);
    bucket.list = (async (options) => {
      const page = await list(options);
      return {
        ...page,
        objects: page.objects.map((object) =>
          object.key.endsWith("/_astro/42.bin")
            ? { ...object, size: 1023 }
            : object,
        ),
      };
    }) as NonNullable<typeof bucket.list>;
    await expect(verify()).rejects.toThrow(/ASTRO_STATIC_RELEASE_INVALID/);
  });
});

describe("static Astro XML assets", () => {
  const INDEX = "<!doctype html><main>Home</main>";

  function makeInput(extraFiles: Array<{ path: string; body: string; contentType: string }>) {
    const manifestJson = {
      buildId: "bld_1",
      storefrontId: "sf_1",
      themeId: "th_1",
      sourceRevisionId: "rev_1",
      compilerId: "astro-native",
      artifactEntry: "runtime/client/index.html",
      runtime: {
        kind: "static",
        clientAssetsDirectory: "runtime/client",
        staticPages: [
          {
            path: "/",
            artifactPath: "runtime/client/index.html",
            sha256: sha(INDEX),
          },
        ],
      },
      files: [
        {
          path: "runtime/client/index.html",
          sha256: sha(INDEX),
          sizeBytes: size(INDEX),
          contentType: "text/html; charset=utf-8",
        },
        ...extraFiles.map((file) => ({
          path: file.path,
          sha256: sha(file.body),
          sizeBytes: size(file.body),
          contentType: file.contentType,
        })),
      ],
    };
    const objects: Record<string, string> = {
      [`${PREFIX}/manifest.json`]: JSON.stringify(manifestJson, null, 2),
      [`${PREFIX}/runtime/client/index.html`]: INDEX,
    };
    for (const file of extraFiles) {
      objects[`${PREFIX}/${file.path}`] = file.body;
    }
    return {
      enabled: true,
      bucket: r2(objects),
      build: {
        id: "bld_1",
        storefrontId: "sf_1",
        themeId: "th_1",
        sourceRevisionId: "rev_1",
        compilerId: "astro-native",
        status: "succeeded",
        contentPublicationId: "pub_1",
        contentDependency: "dependent",
        artifactPrefix: PREFIX,
        manifestJson,
      },
      release: {
        storefrontId: "sf_1",
        themeId: "th_1",
        sourceRevisionId: "rev_1",
        themeBuildId: "bld_1",
        contentPublicationId: "pub_1",
      },
    };
  }

  it("accepts allowed static XML feeds and sitemaps during release verification", async () => {
    await expect(
      verifyStaticAstroRelease(
        makeInput([
          { path: "runtime/client/sitemap.xml", body: "<urlset/>", contentType: "application/xml" },
          { path: "runtime/client/rss.xml", body: "<rss/>", contentType: "application/rss+xml; charset=utf-8" },
          { path: "runtime/client/atom.xml", body: "<feed/>", contentType: "application/atom+xml" },
          { path: "runtime/client/feeds/news.xml", body: "<news/>", contentType: "text/xml" },
        ]),
      ),
    ).resolves.toBeUndefined();
  });

  it.each([
    { path: "runtime/client/xhtml.xml", body: "<html/>", contentType: "application/xhtml+xml" },
    { path: "runtime/client/fake.js", body: "<rss/>", contentType: "application/xml" },
    { path: "runtime/client/weird.xml", body: "<math/>", contentType: "application/mathml+xml" },
    { path: "runtime/client/extra.html", body: "<main/>", contentType: "text/html" },
  ])("still rejects $path ($contentType)", async (file) => {
    await expect(verifyStaticAstroRelease(makeInput([file]))).rejects.toThrow(
      /ASTRO_STATIC_RELEASE_INVALID/,
    );
  });
});
