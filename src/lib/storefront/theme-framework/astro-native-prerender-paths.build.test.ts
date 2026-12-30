// @vitest-environment node
import { describe, expect, it } from "vitest";
import { createNativePrerenderContent } from "../compiler/theme-prerender-content";
import {
  astroPrerenderRecordsFailure,
  astroRouteRegistry,
} from "./astro-native-prerender";
import {
  DYNAMIC_READING_PAGE,
  READING_PAGES,
  VALUE_DEFAULT,
  VALUE_SEALED,
  astroConfig,
  astroThemeFiles,
  sealedSnapshot,
} from "./astro-native-prerender.fixtures";
import {
  astroToolchainInstalled,
  runAstroPrerenderBuild,
  text,
} from "./astro-native-prerender.test-support";

/**
 * Path and content key agreement for Astro prerendering
 * (docs/astro-theme-plan.md 4.3, 路徑與內容鍵的對應): whatever Astro's
 * `trailingSlash` and `build.format`, the path a page reads with, the sealed
 * content's key and Core's runtime key are one, through Core's own
 * `normalizeRoutePath`. The toolchain check is the other build test file's.
 */
const BUILD = { timeout: 240_000 };

async function build(files: ReturnType<typeof astroThemeFiles>) {
  const registry = astroRouteRegistry(files);
  const run = await runAstroPrerenderBuild({
    files,
    prerenderContent: await createNativePrerenderContent(
      sealedSnapshot(
        registry.routes
          .filter((route) => !route.dynamic && route.path !== "/")
          .map((route) => route.path),
      ),
      registry,
    ),
  });
  return {
    ...run,
    failure:
      run.exitCode === 0
        ? (await astroPrerenderRecordsFailure(run.outputs, run.nonce))
        : null,
  };
}

const ALL_PAGES = Object.values(READING_PAGES);
const CHINESE = encodeURIComponent("關於");

describe.skipIf(!astroToolchainInstalled)(
  "an Astro build's content paths",
  () => {
    const layouts = [
      {
        name: 'trailingSlash "ignore" (the default)',
        config: astroConfig(),
        files: ["index.html", "about/index.html", `${"關於"}/index.html`],
      },
      {
        name: 'trailingSlash "always"',
        config: astroConfig('trailingSlash: "always",'),
        files: ["index.html", "about/index.html", `${"關於"}/index.html`],
      },
      {
        name: 'trailingSlash "never"',
        config: astroConfig('trailingSlash: "never",'),
        files: ["index.html", "about/index.html", `${"關於"}/index.html`],
      },
    ];

    for (const layout of layouts) {
      it(
        `gives every page its sealed content with ${layout.name}`,
        BUILD,
        async () => {
          const run = await build(
            astroThemeFiles({ config: layout.config, pages: ALL_PAGES }),
          );
          expect(run.exitCode, run.output).toBe(0);
          expect(run.failure).toBeNull();
          for (const file of layout.files) {
            const html = text(run.outputs.get(`dist/client/${file}`));
            expect(html, file).toContain(VALUE_SEALED);
            expect(html, file).not.toContain(VALUE_DEFAULT);
          }
          const stamped = (
            text(run.outputs.get(".morph/prerender-stamped.ndjson")) ?? ""
          )
            .split("\n")
            .filter(Boolean)
            .map((line) => (JSON.parse(line) as { path: string }).path)
            .sort();
          expect(stamped).toEqual(["/", `/${CHINESE}`, "/about"].sort());
        },
      );
    }

    for (const format of ["file", "preserve"]) {
      it(
        `gives every page its sealed content with build.format "${format}", whose pages Astro renders at "<page>.html"`,
        BUILD,
        async () => {
          const run = await build(
            astroThemeFiles({
              config: astroConfig(`build: { format: "${format}" },`),
              pages: ALL_PAGES,
              extra: [
                // Both ways a page reads: its own fetch, and the SDK's.
                {
                  path: "src/pages/sdk.astro",
                  content: `---
import { morph } from "@morph/sdk/astro";
export const prerender = true;
const page = await morph.pages.get(Astro.url.pathname);
---
<html><body><p id="read">{JSON.stringify(page)}</p><i id="url">{Astro.url.pathname}</i></body></html>
`,
                },
                {
                  path: "src/pages/team/index.astro",
                  content: `---
import { morph } from "@morph/sdk/astro";
export const prerender = true;
const page = await morph.pages.get(Astro.url.pathname);
---
<html><body><p id="read">{JSON.stringify(page)}</p></body></html>
`,
                },
                // An endpoint is written under its own name, nothing added.
                {
                  path: "src/pages/note.html.ts",
                  content: `export const prerender = true;
export const GET = () => new Response("NOTE-ENDPOINT", { headers: { "content-type": "text/html" } });
`,
                },
              ],
            }),
          );
          expect(run.exitCode, run.output).toBe(0);
          expect(run.failure).toBeNull();
          const team = format === "file" ? "team.html" : "team/index.html";
          for (const file of ["index.html", "about.html", "關於.html", "sdk.html", team]) {
            const html = text(run.outputs.get(`dist/client/${file}`));
            expect(html, file).toContain(VALUE_SEALED);
            expect(html, file).not.toContain(VALUE_DEFAULT);
          }
          // Astro's own address is left as Astro gives it.
          expect(text(run.outputs.get("dist/client/sdk.html"))).toContain(
            '<i id="url">/sdk.html</i>',
          );
          expect(text(run.outputs.get("dist/client/note.html"))).toContain("NOTE-ENDPOINT");
          const stamped = (text(run.outputs.get(".morph/prerender-stamped.ndjson")) ?? "")
            .split("\n")
            .filter(Boolean)
            .map((line) => (JSON.parse(line) as { path: string }).path)
            .sort();
          expect(stamped).toEqual(
            ["/", `/${CHINESE}`, "/about", "/note.html", "/sdk", "/team"].sort(),
          );
        },
      );
    }

    it(
      "keeps /about and /about.html apart with build.format \"file\"",
      BUILD,
      async () => {
        const page = `---
import { morph } from "@morph/sdk/astro";
export const prerender = true;
const page = await morph.pages.get(Astro.url.pathname);
---
<html><body>{JSON.stringify(page)}</body></html>
`;
        const run = await build(
          astroThemeFiles({
            config: astroConfig('build: { format: "file" },'),
            extra: [
              { path: "src/pages/about.astro", content: page },
              { path: "src/pages/about.html.astro", content: page },
            ],
          }),
        );
        expect(run.exitCode, run.output).toBe(0);
        expect(run.failure).toBeNull();
        const reads = (text(run.outputs.get(".morph/prerender-stamped.ndjson")) ?? "")
          .split("\n")
          .filter(Boolean)
          .map((line) => (JSON.parse(line) as { path: string }).path);
        expect(reads).toEqual(expect.arrayContaining(["/about", "/about.html"]));
        expect(run.outputs.has("dist/client/about.html")).toBe(true);
        expect(run.outputs.has("dist/client/about.html.html")).toBe(true);
      },
    );

    it(
      "prerenders a dynamic page whose paths come from imported JSON and which reads no content",
      BUILD,
      async () => {
        const run = await build(
          astroThemeFiles({
            extra: [
              {
                path: "src/data/cases.json",
                content: JSON.stringify([
                  { slug: "first-case", title: "CASE-TITLE-FIRST" },
                  { slug: "第二個案例", title: "CASE-TITLE-SECOND" },
                ]),
              },
              {
                path: "src/pages/works/[slug].astro",
                content: `---
import cases from "../../data/cases.json";
export const prerender = true;
export function getStaticPaths() {
  return cases.map((item) => ({
    params: { slug: item.slug },
    props: { title: item.title },
  }));
}
const { title } = Astro.props;
---
<html><body><h1>{title}</h1></body></html>
`,
              },
            ],
          }),
        );
        expect(run.exitCode, run.output).toBe(0);
        expect(run.failure).toBeNull();
        const page = (slug: string) =>
          text(run.outputs.get(`dist/client/works/${slug}/index.html`));
        expect(page("first-case")).toContain("CASE-TITLE-FIRST");
        expect(page("第二個案例")).toContain("CASE-TITLE-SECOND");
      },
    );

    it(
      "refuses a dynamic page that reads page content, which no build seals",
      BUILD,
      async () => {
        // getStaticPaths paths are not known before the build, so no page
        // content is sealed for them (docs/astro-theme-plan.md 4.3): the page
        // cannot prerender with it, and the build says why. A dynamic page
        // reads a collection instead
        // (astro-native-prerender-collections.build.test.ts).
        const run = await build(
          astroThemeFiles({
            extra: [
              {
                path: "src/pages/blog/[slug].astro",
                content: DYNAMIC_READING_PAGE,
              },
            ],
          }),
        );
        expect(run.exitCode).not.toBe(0);
        expect(run.output).toContain("refused for /blog/first");
        const refused = text(
          run.outputs.get(".morph/prerender-refused-reads.ndjson"),
        );
        expect(refused).toContain("NATIVE_PRERENDER_PATH_NOT_SEALED");
      },
    );
  },
);
