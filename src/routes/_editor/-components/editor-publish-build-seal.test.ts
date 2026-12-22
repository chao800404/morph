import { describe, expect, it } from "vitest";
import { isBuildContentCurrentForPublish, requiresSealedContentBuild } from "./editor-publish-build-seal";

const STATIC_VITE_CONFIG = `import { defineConfig } from "vite";
import { cloudflare } from "@cloudflare/vite-plugin";
import { tanstackStart } from "@tanstack/react-start/plugin/vite";
import react from "@vitejs/plugin-react";
export default defineConfig({
  plugins: [
    cloudflare({ viteEnvironment: { name: "ssr" } }),
    tanstackStart({
      prerender: { enabled: true, crawlLinks: false, autoStaticPathsDiscovery: false },
      pages: [{ path: "/about" }],
    }),
    react(),
  ],
});`;

const SSR_VITE_CONFIG = STATIC_VITE_CONFIG.replace(
  /tanstackStart\([\s\S]*?\),/,
  "tanstackStart(),",
);

const sealedManifest = (compilerId: string) => ({
  runtime: {
    staticPages: [{ path: "/about", artifactPath: "runtime/client/about/index.html", sha256: "a".repeat(64) }],
  },
  compilerId,
});

describe("isBuildContentCurrentForPublish (W8 content seal for Start SSG)", () => {
  const baseArgs = {
    publishTemplateId: "tpl_about",
    publishDraftRevisionId: "rev_about_1",
    layoutDraftRevisionId: "rev_layout_1",
    currentReleaseGeneration: 3,
    seal: {
      buildId: "bld_1",
      templateId: "tpl_about",
      draftRevisionId: "rev_about_1",
      layoutDraftRevisionId: "rev_layout_1",
      releaseGeneration: 3,
    },
  };

  it("reuses a matching sealed Start SSG build when nothing changed", () => {
    expect(
      isBuildContentCurrentForPublish({
        ...baseArgs,
        files: [{ path: "vite.config.ts", content: STATIC_VITE_CONFIG }],
        activeBuildPreview: {
          id: "bld_1",
          compilerId: "tanstack-start-native",
          contentPublicationId: "pub_1",
          contentDependency: "dependent",
          manifestJson: sealedManifest("tanstack-start-native"),
        },
      }),
    ).toBe(true);
  });

  it("forces a fresh sealed build on content-only sibling change (releaseGeneration advanced) for Start SSG", () => {
    expect(
      isBuildContentCurrentForPublish({
        ...baseArgs,
        currentReleaseGeneration: 4,
        files: [{ path: "vite.config.ts", content: STATIC_VITE_CONFIG }],
        activeBuildPreview: {
          id: "bld_1",
          compilerId: "tanstack-start-native",
          contentPublicationId: "pub_1",
          contentDependency: "dependent",
          manifestJson: sealedManifest("tanstack-start-native"),
        },
      }),
    ).toBe(false);
  });

  it("forces a fresh sealed build when Start SSG build lacks contentPublicationId or dependent proof", () => {
    for (const build of [
      { id: "bld_1", compilerId: "tanstack-start-native", contentPublicationId: null, contentDependency: null, manifestJson: null },
      { id: "bld_1", compilerId: "tanstack-start-native", contentPublicationId: "pub_1", contentDependency: "independent", manifestJson: sealedManifest("tanstack-start-native") },
    ]) {
      expect(
        isBuildContentCurrentForPublish({
          ...baseArgs,
          files: [{ path: "vite.config.ts", content: STATIC_VITE_CONFIG }],
          activeBuildPreview: build,
        }),
      ).toBe(false);
    }
  });

  it("still refuses reuse for an independent Start SSG build detected via manifest staticPages even after vite.config was switched", () => {
    expect(
      isBuildContentCurrentForPublish({
        ...baseArgs,
        currentReleaseGeneration: 4,
        files: [{ path: "vite.config.ts", content: SSR_VITE_CONFIG }],
        activeBuildPreview: {
          id: "bld_1",
          compilerId: "tanstack-start-native",
          contentPublicationId: "pub_1",
          contentDependency: "dependent",
          manifestJson: sealedManifest("tanstack-start-native"),
        },
      }),
    ).toBe(false);
  });

  it("keeps allowing SSR native Start builds without static pages when sibling releaseGeneration changed", () => {
    expect(
      isBuildContentCurrentForPublish({
        ...baseArgs,
        currentReleaseGeneration: 4,
        files: [{ path: "vite.config.ts", content: SSR_VITE_CONFIG }],
        activeBuildPreview: {
          id: "bld_1",
          compilerId: "tanstack-start-native",
          contentPublicationId: null,
          contentDependency: "independent",
          manifestJson: { runtime: { kind: "cloudflare-worker" } },
        },
      }),
    ).toBe(true);
  });
});

describe("an Astro build and a content-only publish", () => {
  const publish = (build: { contentDependency: string | null; manifestJson: unknown }, moved = true) =>
    isBuildContentCurrentForPublish({
      files: [],
      activeBuildPreview: {
        id: "bld_1", compilerId: "astro-native", contentPublicationId: "pub_1", ...build,
      },
      seal: {
        buildId: "bld_1", templateId: "tpl", draftRevisionId: "rev_1",
        layoutDraftRevisionId: null, releaseGeneration: 3,
      },
      publishTemplateId: "tpl",
      publishDraftRevisionId: moved ? "rev_2" : "rev_1",
      layoutDraftRevisionId: null,
      currentReleaseGeneration: moved ? 4 : 3,
    });
  const worker = { compilerId: "astro-native", runtime: { kind: "cloudflare-worker" } };

  it("reuses a Worker build that was proven to hold no content", () => {
    expect(publish({ contentDependency: "independent", manifestJson: worker })).toBe(true);
    expect(publish({ contentDependency: "independent", manifestJson: worker }, false)).toBe(true);
  });

  it("builds again when the build holds content, or nobody recorded that it does not", () => {
    expect(publish({ contentDependency: "dependent", manifestJson: worker })).toBe(false);
    expect(publish({ contentDependency: "dependent", manifestJson: worker }, false)).toBe(true);
    expect(publish({ contentDependency: null, manifestJson: worker })).toBe(false);
  });

  it("builds a static site again, whatever its record says, and one with registered pages", () => {
    for (const manifestJson of [
      null,
      { compilerId: "astro-native", runtime: { kind: "static" } },
      { ...sealedManifest("astro-native"), runtime: { ...sealedManifest("astro-native").runtime, kind: "cloudflare-worker" } },
    ]) {
      expect(publish({ contentDependency: "independent", manifestJson })).toBe(false);
    }
  });
});

it("requires a sealed build for an SPA even without fixed page registrations", () => {
  const content = SSR_VITE_CONFIG.replace("tanstackStart()", "tanstackStart({spa:{}})");
  expect(requiresSealedContentBuild([{path:"vite.config.ts", content}], {
    compilerId: "tanstack-start-native", manifestJson: {runtime:{}},
  })).toBe(true);
});

describe("a sealed build and the collection items it read", () => {
  const args = {
    files: [{ path: "vite.config.ts", content: STATIC_VITE_CONFIG }],
    activeBuildPreview: {
      id: "bld_1",
      compilerId: "tanstack-start-native",
      contentPublicationId: "pub_1",
      contentDependency: "dependent",
      manifestJson: sealedManifest("tanstack-start-native"),
    },
    publishTemplateId: "tpl_about",
    publishDraftRevisionId: "rev_about_1",
    layoutDraftRevisionId: "rev_layout_1",
    currentReleaseGeneration: 3,
  } as const;
  const seal = {
    buildId: "bld_1",
    templateId: "tpl_about",
    draftRevisionId: "rev_about_1",
    layoutDraftRevisionId: "rev_layout_1",
    releaseGeneration: 3,
  } as const;

  it("is reused while the items the next publish serves are the ones it was sealed with", () => {
    expect(
      isBuildContentCurrentForPublish({
        ...args,
        seal: { ...seal, collectionsFingerprint: "f1" },
        collectionsFingerprint: "f1",
      }),
    ).toBe(true);
  });

  it("is rebuilt once an item was published, unpublished or deleted since", () => {
    expect(
      isBuildContentCurrentForPublish({
        ...args,
        seal: { ...seal, collectionsFingerprint: "f1" },
        collectionsFingerprint: "f2",
      }),
    ).toBe(false);
  });

  it("is judged as before when either reading is missing: the publish checks the content itself", () => {
    expect(
      isBuildContentCurrentForPublish({
        ...args,
        seal: { ...seal, collectionsFingerprint: null },
        collectionsFingerprint: "f2",
      }),
    ).toBe(true);
    expect(
      isBuildContentCurrentForPublish({
        ...args,
        seal: { ...seal, collectionsFingerprint: "f1" },
        collectionsFingerprint: null,
      }),
    ).toBe(true);
    expect(isBuildContentCurrentForPublish({ ...args, seal })).toBe(true);
  });
});
