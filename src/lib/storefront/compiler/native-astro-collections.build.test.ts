// @vitest-environment node
import {
  heldThemeBuildResult,
  type HeldThemeBuildRunnerResult,
} from "./theme-build-artifact-file.test-support";
import { describe, expect, it } from "vitest";
import type { StorefrontCollectionsContent } from "../collections/collection-read";
import type { StorefrontThemeBuildDTO } from "../dto/storefront-theme-build.dto";
import type { StorefrontThemeRevisionDTO } from "../dto/storefront-theme-file.dto";
import {
  SEALED_CASES,
  astroThemeFiles,
  collectionThemeFiles,
  sealedSnapshot,
} from "../theme-framework/astro-native-prerender.fixtures";
import { astroToolchainInstalled } from "../theme-framework/astro-native-prerender.test-support";
import { themeToolchainForFramework } from "../theme-framework/theme-toolchains";
import { LocalViteThemeBuildRunner } from "./local-vite-theme-build-runner";
import { materializeThemeBuildInput } from "./theme-build-materializer";

/**
 * Collection reads through the build runner, for real (collections v1 design
 * §3, "dependent 的判定"): the two passes that prove whether an artifact
 * depends on content. A build whose content config loads a collection fails
 * its first pass, which has no sealed content, on the refused read's record
 * (stage `prerender-content`), passes its second with the sealed entries, and
 * is recorded `dependent`, so a publish holds it to the content it was built
 * with (W8).
 */
const BUILD = { timeout: 300_000 };

type Files = ReturnType<typeof astroThemeFiles>;

function astroInput(
  id: string,
  files: Files,
  collections: StorefrontCollectionsContent | null,
) {
  const snapshot = collections
    ? { ...sealedSnapshot([]), collections }
    : undefined;
  return materializeThemeBuildInput({
    build: {
      id,
      storefrontId: "store",
      themeId: "theme",
      sourceRevisionId: "rev",
      status: "queued",
      inputHash: null,
      compilerId: null,
      compilerVersion: null,
      contentPublicationId: snapshot?.publicationId ?? null,
      framework: "astro",
      inputHashFormat: 2,
      toolchainId: themeToolchainForFramework("astro").id,
    } as StorefrontThemeBuildDTO,
    revision: {
      id: "rev",
      storefrontId: "store",
      themeId: "theme",
      revisionNumber: 1,
      snapshot: files.map((file) => ({
        path: file.path,
        content: file.content,
      })),
    } as unknown as StorefrontThemeRevisionDTO,
    ...(snapshot
      ? {
          contentSnapshot: {
            ...snapshot,
            storefrontId: "store",
            themeId: "theme",
          },
        }
      : {}),
    astroThemes: true,
  });
}

const run = (input: ReturnType<typeof astroInput>) =>
  heldThemeBuildResult(
    new LocalViteThemeBuildRunner({
      maxDurationMs: 240_000,
      astroThemes: true,
    }).run(input),
  );

const text = (content: string | Uint8Array | undefined) =>
  content === undefined
    ? undefined
    : typeof content === "string"
      ? content
      : new TextDecoder().decode(content);

const file = (result: HeldThemeBuildRunnerResult, path: string) => {
  if (!result.success) throw new Error(result.errorMessage);
  return text(
    result.artifacts.find((artifact) => artifact.path === path)?.content,
  );
};

/** A page that reads the collection itself, and swallows a failed read. */
const CATCHING_PAGE = `---
import { morph } from "@morph/sdk/astro";
export const prerender = true;
let titles = "CATCH-DEFAULT";
try {
  titles = (await morph.collections.list("cases")).map((item) => item.data.title).join("|");
} catch {
  // A Theme's own fallback.
}
---
<html><body><p data-direct>{titles}</p></body></html>
`;

describe.skipIf(!astroToolchainInstalled)(
  "a native Astro build that reads a collection",
  () => {
    it(
      "is rebuilt with its sealed entries and recorded dependent",
      BUILD,
      async () => {
        const result = await run(
          astroInput("astro-collections", collectionThemeFiles(), {
            cases: SEALED_CASES,
          }),
        );
        if (!result.success) throw new Error(result.errorMessage);
        expect(result.contentDependency).toBe("dependent");
        expect(file(result, "runtime/client/works/a/index.html")).toContain(
          "CASE-TITLE-A",
        );
        expect(
          file(result, "runtime/client/works/案例二/index.html"),
        ).toContain("CASE-TITLE-二");
        const list = file(result, "runtime/client/works/index.html") ?? "";
        expect(list).toContain("CASE-TITLE-A");
        expect(list).toContain("CASE-TITLE-二");
      },
    );

    it(
      "fails without sealed content at the stage a rebuild answers, never with an empty collection",
      BUILD,
      async () => {
        const result = await run(
          astroInput(
            "astro-collections-unsealed",
            collectionThemeFiles(),
            null,
          ),
        );
        expect(result.success).toBe(false);
        if (result.success) return;
        expect(result.diagnosticsJson?.stage).toBe("prerender-content");
        expect(result.errorMessage).toContain(
          "NATIVE_PRERENDER_CONTENT_UNAVAILABLE",
        );
        expect(result.errorMessage).toContain("collection:cases");
      },
    );

    it(
      "is recorded dependent when the Theme catches its own refused collection read",
      BUILD,
      async () => {
        const files = astroThemeFiles({
          pages: [],
          plain: true,
          extra: [
            {
              path: "src/morph/collections.ts",
              content: collectionThemeFiles().find(
                (entry) => entry.path === "src/morph/collections.ts",
              )!.content,
            },
            { path: "src/pages/direct.astro", content: CATCHING_PAGE },
          ],
        });
        const result = await run(
          astroInput("astro-collections-caught", files, {
            cases: SEALED_CASES,
          }),
        );
        if (!result.success) throw new Error(result.errorMessage);
        expect(result.contentDependency).toBe("dependent");
        const page = file(result, "runtime/client/direct/index.html");
        expect(page).toContain("CASE-TITLE-A|CASE-TITLE-二");
        expect(page).not.toContain("CATCH-DEFAULT");
      },
    );

    it(
      "leaves a Theme that reads no collection independent",
      BUILD,
      async () => {
        const result = await run(
          astroInput(
            "astro-no-collections",
            astroThemeFiles({ pages: [], plain: true }),
            { cases: SEALED_CASES },
          ),
        );
        if (!result.success) throw new Error(result.errorMessage);
        expect(result.contentDependency).toBe("independent");
      },
    );

    it(
      "keeps two builds running at once to their own entries",
      BUILD,
      async () => {
        // Astro keeps a build's loaded entries in a store under its cache
        // directory; builds that share one (the toolchain's) bake each
        // other's entries, or none, into their pages.
        const entriesOf = (name: string) =>
          Array.from({ length: 12 }, (_, index) => ({
            slug: `${name}-${index + 1}`,
            data: { title: `${name.toUpperCase()}-${index + 1}`, year: 2024 },
          }));
        const names = ["first", "second", "third"];
        const results = await Promise.all(
          names.map((name) =>
            run(
              astroInput(`astro-collections-${name}`, collectionThemeFiles(), {
                cases: entriesOf(name),
              }),
            ),
          ),
        );
        results.forEach((result, index) => {
          if (!result.success) throw new Error(result.errorMessage);
          const pages = result.artifacts
            .map((artifact) => artifact.path)
            .filter(
              (path) =>
                path.startsWith("runtime/client/works/") &&
                path.endsWith("/index.html") &&
                path !== "runtime/client/works/index.html",
            )
            .sort();
          expect(pages, names[index]).toEqual(
            entriesOf(names[index]!)
              .map((entry) => `runtime/client/works/${entry.slug}/index.html`)
              .sort(),
          );
        });
      },
    );

    it(
      "builds a page for each of 100 entries within a build's limits",
      BUILD,
      async () => {
        // The most one collection may publish (design §10 decision 5).
        const entries = Array.from({ length: 100 }, (_, index) => ({
          slug: `case-${String(index + 1).padStart(3, "0")}`,
          data: { title: `CASE-${index + 1}-TITLE`, year: 2000 + (index % 30) },
        }));
        const started = Date.now();
        const result = await run(
          astroInput("astro-collections-100", collectionThemeFiles(), {
            cases: entries,
          }),
        );
        const seconds = (Date.now() - started) / 1000;
        if (!result.success) throw new Error(result.errorMessage);
        const pages = result.artifacts.filter(
          (artifact) =>
            artifact.path.startsWith("runtime/client/works/case-") &&
            artifact.path.endsWith("/index.html"),
        );
        const bytes = result.artifacts.reduce(
          (total, artifact) =>
            total +
            (typeof artifact.content === "string"
              ? new TextEncoder().encode(artifact.content).length
              : artifact.content.byteLength),
          0,
        );
        // The measurement the report quotes; both passes are in `seconds`.
        console.info(
          `COLLECTIONS_100_ITEM_BUILD files=${result.artifacts.length} itemPages=${pages.length} bytes=${bytes} seconds=${seconds.toFixed(1)}`,
        );
        expect(result.contentDependency).toBe("dependent");
        expect(pages).toHaveLength(100);
        expect(
          file(result, "runtime/client/works/case-100/index.html"),
        ).toContain("CASE-100-TITLE");
        expect(seconds).toBeLessThan(120);
      },
    );
  },
);
