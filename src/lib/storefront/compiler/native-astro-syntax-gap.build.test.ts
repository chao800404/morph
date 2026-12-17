// @vitest-environment node
import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import type { StorefrontThemeBuildDTO } from "../dto/storefront-theme-build.dto";
import type { StorefrontThemeRevisionDTO } from "../dto/storefront-theme-file.dto";
import { noisyPng } from "../theme-image.test-support";
import {
  astroConfig,
  astroThemeFiles,
} from "../theme-framework/astro-native-prerender.fixtures";
import { astroToolchainInstalled } from "../theme-framework/astro-native-prerender.test-support";
import { themeToolchainForFramework } from "../theme-framework/theme-toolchains";
import { LocalViteThemeBuildRunner } from "./local-vite-theme-build-runner";
import {
  heldThemeBuildResult,
  type HeldThemeBuildRunnerResult,
} from "./theme-build-artifact-file.test-support";
import { materializeThemeBuildInput } from "./theme-build-materializer";

/**
 * Native Astro syntax gap probe, round 2 (~/handoff/2026-12-17/native-syntax-gap-round2-spec.md).
 *
 * Measures eight native Astro patterns through the real `LocalViteThemeBuildRunner`
 * without changing product code. Each passing case asserts the built HTML or
 * artifact output.
 */
const BUILD = { timeout: 300_000 };

type Files = ReturnType<typeof astroThemeFiles>;

function binarySnapshot(
  binaries: readonly { path: string; bytes: Uint8Array }[],
) {
  const byDigest = new Map<string, Uint8Array>();
  const entries = binaries.map(({ path, bytes }) => {
    const digest = createHash("sha256").update(bytes).digest("hex");
    byDigest.set(digest, bytes);
    return {
      path,
      encoding: "binary",
      blobDigest: digest,
      sizeBytes: bytes.byteLength,
      mimeType: "image/png",
      isEntry: false,
    };
  });
  return {
    entries,
    readBinaryFile: async (digest: string) => byDigest.get(digest)!,
  };
}

function astroInput(
  id: string,
  files: Files,
  binaries: readonly { path: string; bytes: Uint8Array }[] = [],
) {
  const binary = binarySnapshot(binaries);
  const input = materializeThemeBuildInput({
    build: {
      id,
      storefrontId: "store",
      themeId: "theme",
      sourceRevisionId: "rev",
      status: "queued",
      inputHash: null,
      compilerId: null,
      compilerVersion: null,
      contentPublicationId: null,
      framework: "astro",
      inputHashFormat: 2,
      toolchainId: themeToolchainForFramework("astro").id,
    } as StorefrontThemeBuildDTO,
    revision: {
      id: "rev",
      storefrontId: "store",
      themeId: "theme",
      revisionNumber: 1,
      snapshot: [
        ...files.map((file) => ({ path: file.path, content: file.content })),
        ...binary.entries,
      ],
    } as unknown as StorefrontThemeRevisionDTO,
    astroThemes: true,
  });
  return { ...input, readBinaryFile: binary.readBinaryFile };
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
  return text(result.artifacts.find((artifact) => artifact.path === path)?.content);
};

describe.skipIf(!astroToolchainInstalled)(
  "native Astro syntax gaps (round 2)",
  () => {
    it(
      "1. import.meta.glob over local files in a page",
      BUILD,
      async () => {
        const result = await run(
          astroInput(
            "gap-r2-import-meta-glob",
            astroThemeFiles({
              pages: [],
              extra: [
                {
                  path: "src/data/notes/first.json",
                  content: JSON.stringify({ title: "GLOB-NOTE-ALPHA" }),
                },
                {
                  path: "src/data/notes/second.json",
                  content: JSON.stringify({ title: "GLOB-NOTE-BETA" }),
                },
                {
                  path: "src/pages/notes.astro",
                  content: `---
export const prerender = true;
const modules = import.meta.glob<{ default: { title: string } }>(
  "../data/notes/*.json",
  { eager: true },
);
const titles = Object.values(modules)
  .map((mod) => mod.default.title)
  .sort();
---
<html><body><ul>{titles.map((t) => <li>{t}</li>)}</ul></body></html>
`,
                },
              ],
            }),
          ),
        );
        const html = file(result, "runtime/client/notes/index.html");
        expect(html).toContain("<li>GLOB-NOTE-ALPHA</li>");
        expect(html).toContain("<li>GLOB-NOTE-BETA</li>");
      },
    );

    it(
      "2. Content Layer file() loader (single JSON file) plus getCollection",
      BUILD,
      async () => {
        const result = await run(
          astroInput(
            "gap-r2-file-loader",
            astroThemeFiles({
              pages: [],
              extra: [
                {
                  path: "src/data/catalog.json",
                  content: JSON.stringify([
                    { id: "chair", name: "FILE-LOADER-CHAIR" },
                    { id: "lamp", name: "FILE-LOADER-LAMP" },
                  ]),
                },
                {
                  path: "src/content.config.ts",
                  content: `import { defineCollection } from "astro:content";
import { file } from "astro/loaders";
import { z } from "astro/zod";

const catalog = defineCollection({
  loader: file("src/data/catalog.json"),
  schema: z.object({ name: z.string() }),
});

export const collections = { catalog };
`,
                },
                {
                  path: "src/pages/catalog.astro",
                  content: `---
import { getCollection } from "astro:content";
export const prerender = true;
const items = await getCollection("catalog");
---
<html><body>{items.map((item) => <p data-id={item.id}>{item.data.name}</p>)}</body></html>
`,
                },
              ],
            }),
          ),
        );
        const html = file(result, "runtime/client/catalog/index.html");
        expect(html).toContain("FILE-LOADER-CHAIR");
        expect(html).toContain("FILE-LOADER-LAMP");
      },
    );

    it(
      "3. Markdown entry with render(entry) and <Content />",
      BUILD,
      async () => {
        const result = await run(
          astroInput(
            "gap-r2-markdown-render",
            astroThemeFiles({
              pages: [],
              extra: [
                {
                  path: "src/content/posts/hello.md",
                  content: `---
title: MARKDOWN-POST-TITLE
---

Hello **MARKDOWN-BOLD-BODY** from Astro Content Layer.
`,
                },
                {
                  path: "src/content.config.ts",
                  content: `import { defineCollection } from "astro:content";
import { glob } from "astro/loaders";
import { z } from "astro/zod";

const posts = defineCollection({
  loader: glob({ pattern: "**/*.md", base: "./src/content/posts" }),
  schema: z.object({ title: z.string() }),
});

export const collections = { posts };
`,
                },
                {
                  path: "src/pages/posts/[id].astro",
                  content: `---
import { getCollection, render } from "astro:content";
export const prerender = true;
export async function getStaticPaths() {
  const posts = await getCollection("posts");
  return posts.map((entry) => ({
    params: { id: entry.id },
    props: { entry },
  }));
}
const { entry } = Astro.props;
const { Content } = await render(entry);
---
<html><body><h1>{entry.data.title}</h1><article><Content /></article></body></html>
`,
                },
              ],
            }),
          ),
        );
        const html = file(result, "runtime/client/posts/hello/index.html");
        expect(html).toContain("<h1>MARKDOWN-POST-TITLE</h1>");
        expect(html).toContain("<strong>MARKDOWN-BOLD-BODY</strong>");
      },
    );

    it(
      "4. Astro.redirect and export const prerender = false on one page",
      BUILD,
      async () => {
        const result = await run(
          astroInput(
            "gap-r2-redirect-ssr",
            astroThemeFiles({
              pages: [],
              extra: [
                {
                  path: "src/pages/target.astro",
                  content: `---
export const prerender = true;
---
<html><body><p>REDIRECT-TARGET-OK</p></body></html>
`,
                },
                {
                  path: "src/pages/go.astro",
                  content: `---
export const prerender = false;
return Astro.redirect("/target/", 302);
---
`,
                },
              ],
            }),
          ),
        );
        if (!result.success) throw new Error(result.errorMessage);
        expect(file(result, "runtime/client/target/index.html")).toContain(
          "REDIRECT-TARGET-OK",
        );
        // The SSR redirect route stays on the Worker, not as a static HTML file.
        expect(
          result.artifacts.some(
            (a) => a.path === "runtime/client/go/index.html",
          ),
        ).toBe(false);
        const serverBundle = result.artifacts
          .filter((a) => a.path.startsWith("runtime/server/"))
          .map((a) => text(a.content) ?? "")
          .join("\n");
        expect(serverBundle).toContain("/target/");
      },
    );

    it(
      "5. src/middleware.ts with defineMiddleware and context.locals",
      BUILD,
      async () => {
        const result = await run(
          astroInput(
            "gap-r2-middleware-locals",
            astroThemeFiles({
              pages: [],
              extra: [
                {
                  path: "src/middleware.ts",
                  content: `import { defineMiddleware } from "astro:middleware";

export const onRequest = defineMiddleware((context, next) => {
  (context.locals as Record<string, string>).greeting = "MIDDLEWARE-LOCALS-HELLO";
  return next();
});
`,
                },
                {
                  path: "src/pages/greet.astro",
                  content: `---
export const prerender = true;
const greeting = (Astro.locals as Record<string, string>).greeting ?? "MISSING";
---
<html><body><p>{greeting}</p></body></html>
`,
                },
              ],
            }),
          ),
        );
        const html = file(result, "runtime/client/greet/index.html");
        expect(html).toContain("<p>MIDDLEWARE-LOCALS-HELLO</p>");
      },
    );

    it(
      "6. astro:assets <Image> with a local image",
      BUILD,
      async () => {
        const config = astroConfig().replace(
          'imageService: "passthrough"',
          'imageService: "compile"',
        );
        const result = await run(
          astroInput(
            "gap-r2-astro-image",
            astroThemeFiles({
              config,
              pages: [],
              extra: [
                {
                  path: "src/pages/gallery.astro",
                  content: `---
import { Image } from "astro:assets";
import photo from "../assets/photo.png";
export const prerender = true;
---
<html><body><Image src={photo} alt="LOCAL-IMAGE-ALT" width={32} height={32} /></body></html>
`,
                },
              ],
            }),
            [{ path: "src/assets/photo.png", bytes: noisyPng(64, 64) }],
          ),
        );
        if (!result.success) throw new Error(result.errorMessage);
        const html = file(result, "runtime/client/gallery/index.html");
        expect(html).toContain('alt="LOCAL-IMAGE-ALT"');
        const match = html?.match(/src="(\/_astro\/[^"]+)"/);
        expect(match?.[1]).toBeTruthy();
        expect(
          result.artifacts.some(
            (a) => a.path === `runtime/client${match![1]}`,
          ),
        ).toBe(true);
      },
    );

    it(
      "7. layout with named slots (<slot name=...>) and Astro.slots.has",
      BUILD,
      async () => {
        const result = await run(
          astroInput(
            "gap-r2-named-slots",
            astroThemeFiles({
              pages: [],
              extra: [
                {
                  path: "src/layouts/Frame.astro",
                  content: `---
const hasHeader = Astro.slots.has("header");
const hasFooter = Astro.slots.has("footer");
---
<html>
  <body>
    <header data-has-header={String(hasHeader)}><slot name="header" /></header>
    <main><slot /></main>
    {hasFooter ? <footer><slot name="footer" /></footer> : <p>NO-FOOTER-FALLBACK</p>}
  </body>
</html>
`,
                },
                {
                  path: "src/pages/framed.astro",
                  content: `---
import Frame from "../layouts/Frame.astro";
export const prerender = true;
---
<Frame>
  <span slot="header">SLOT-HEADER-TEXT</span>
  <p>SLOT-DEFAULT-BODY</p>
</Frame>
`,
                },
              ],
            }),
          ),
        );
        const html = file(result, "runtime/client/framed/index.html");
        expect(html).toContain('data-has-header="true"');
        expect(html).toContain("SLOT-HEADER-TEXT");
        expect(html).toContain("SLOT-DEFAULT-BODY");
        expect(html).toContain("NO-FOOTER-FALLBACK");
      },
    );

    it(
      "8. Astro.props on a dynamic route fed by getStaticPaths props",
      BUILD,
      async () => {
        const result = await run(
          astroInput(
            "gap-r2-static-paths-props",
            astroThemeFiles({
              pages: [],
              extra: [
                {
                  path: "src/pages/cases/[slug].astro",
                  content: `---
export const prerender = true;
export function getStaticPaths() {
  return [
    { params: { slug: "oak-house" }, props: { title: "PROPS-OAK-HOUSE", area: 42 } },
    { params: { slug: "清水模" }, props: { title: "PROPS-CONCRETE", area: 68 } },
  ];
}
const { title, area } = Astro.props;
---
<html><body><h1>{title}</h1><p data-area={String(area)}>{area}坪</p></body></html>
`,
                },
              ],
            }),
          ),
        );
        const oak = file(result, "runtime/client/cases/oak-house/index.html");
        expect(oak).toContain("<h1>PROPS-OAK-HOUSE</h1>");
        expect(oak).toContain('data-area="42"');
        const chinese = file(result, "runtime/client/cases/清水模/index.html");
        expect(chinese).toContain("<h1>PROPS-CONCRETE</h1>");
        expect(chinese).toContain('data-area="68"');
      },
    );
  },
);
