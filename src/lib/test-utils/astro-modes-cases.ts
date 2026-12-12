/**
 * The `astro-modes` fixture Theme (category D2 design §4, §6): one real
 * Astro Theme with every render mode an Astro author writes, read by the
 * container spec (`e2e/astro-render-modes.spec.ts`) and by the DAL test that
 * holds Core's binding view and write of these very pages
 * (`storefront-theme.dal.astro-modes.test.ts`), so a fixture that does not
 * bind the way the spec assumes fails in Vitest, not after a container run.
 *
 * - `/` pure static (`prerender = true`): a sourced heading, the time it was
 *   rendered (equal on every public request: built once), and two links the
 *   Live Preview follows (the SSR page with a query, the dynamic path);
 * - `/ssr` on demand (`prerender = false`): a sourced heading and the
 *   request's own `?probe=` value and id;
 * - `/blog/[slug]` dynamic, on demand: `Astro.params.slug`, no Document;
 * - `/island` a React Client Island (`client:load`) beside a sourced heading;
 * - `/server-island` a Server Island (`<Clock server:defer>`, with a
 *   fallback) beside a sourced heading, `<Hero {...content.hero} />`.
 *
 * Every page's heading is the D3 `Hero` (`astro-d3-cases.ts`), mounted as
 * `<Hero {...content.hero} />`: a section Core claims on its call site.
 */
import { D3_HERO, D3_HERO_FIELDS_PATH, D3_HERO_PATH, d3HeroFields } from "./astro-d3-cases";

export type AstroModesFile = Readonly<{ path: string; content: string }>;

export const MODES_CLOCK_PATH = "src/components/Clock.astro";
export const MODES_COUNTER_PATH = "src/islands/Counter.jsx";
export const MODES_ISLAND_MARKER = "MODES-SERVER-ISLAND";
export const MODES_FALLBACK_MARKER = "MODES-ISLAND-FALLBACK";
export const MODES_COUNTER_LABEL = "modes count";
/** The query value the static page's link sends to the SSR page. */
export const MODES_LINK_PROBE = "from-static-link";
/** The slug the static page's link opens. */
export const MODES_LINK_SLUG = "first-post";

/** The pages, by route path, and their files. */
export const MODES_PAGES = {
  "/": "src/pages/index.astro",
  "/ssr": "src/pages/ssr.astro",
  "/blog/[slug]": "src/pages/blog/[slug].astro",
  "/island": "src/pages/island.astro",
  "/server-island": "src/pages/server-island.astro",
} as const;
/** The pages with a Document of their own (every fixed one). */
export const MODES_DOCUMENT_ROUTES = [
  "/",
  "/ssr",
  "/island",
  "/server-island",
] as const;

/** The author's own config: the adapter, React for the Client Island. */
export const MODES_CONFIG = `import { defineConfig } from "astro/config";
import cloudflare from "@astrojs/cloudflare";
import react from "@astrojs/react";

export default defineConfig({
  output: "server",
  adapter: cloudflare({ imageService: "passthrough", inspectorPort: false }),
  integrations: [react()],
  session: false,
  devToolbar: { enabled: false },
  telemetry: false,
});
`;

/** The Server Island: rendered on its own request, after the page. */
export const MODES_CLOCK = `---
const servedAt = new Date().toISOString();
const requestId = crypto.randomUUID();
---
<p data-server-island data-request-id={requestId}>${MODES_ISLAND_MARKER} {servedAt}</p>
`;

/** The Client Island: a React counter. */
export const MODES_COUNTER = `import { useState } from "react";

export default function Counter() {
  const [count, setCount] = useState(0);
  return (
    <button data-modes-counter type="button" onClick={() => setCount(count + 1)}>
      ${MODES_COUNTER_LABEL} {count}
    </button>
  );
}
`;

const page = (args: {
  frontmatter: string;
  imports?: string;
  routePath: string;
  title: string;
  body: string;
}) => `---
import { morph } from "@morph/sdk/astro";
import Hero from "../components/Hero.astro";
${args.imports ?? ""}${args.frontmatter}const content = await morph.pages.get("${args.routePath}");
---
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <title>${args.title}</title>
  </head>
  <body>
    <main style="display:flex;flex-direction:column;align-items:center;padding:48px">
      <div data-d3-case="hero"><Hero {...content.hero} /></div>
${args.body}
    </main>
  </body>
</html>
`;

export const modesStaticPage = () =>
  page({
    routePath: "/",
    title: "Modes static",
    frontmatter: "export const prerender = true;\nconst renderedAt = String(Date.now());\n",
    body: [
      `      <p data-modes-kind="static" data-rendered-at={renderedAt}>static</p>`,
      `      <a data-modes-link="ssr" href="/ssr?probe=${MODES_LINK_PROBE}">SSR page</a>`,
      `      <a data-modes-link="blog" href="/blog/${MODES_LINK_SLUG}">A post</a>`,
    ].join("\n"),
  });

export const modesSsrPage = () =>
  page({
    routePath: "/ssr",
    title: "Modes SSR",
    frontmatter:
      'export const prerender = false;\nconst probe = Astro.url.searchParams.get("probe") ?? "none";\nconst requestId = crypto.randomUUID();\n',
    body: `      <p data-modes-kind="ssr" data-modes-probe={probe} data-request-id={requestId}>{probe}</p>`,
  });

/** No Document: a dynamic route has none (`dynamic-route`). */
export const MODES_BLOG_PAGE = `---
export const prerender = false;
const { slug } = Astro.params;
---
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <title>Modes post</title>
  </head>
  <body>
    <main>
      <p data-modes-kind="dynamic" data-modes-slug={slug}>{slug}</p>
    </main>
  </body>
</html>
`;

export const modesIslandPage = () =>
  page({
    routePath: "/island",
    title: "Modes Client Island",
    imports: 'import Counter from "../islands/Counter.jsx";\n',
    frontmatter: "",
    body: `      <div data-d3-case="counter"><Counter client:load /></div>`,
  });

export const modesServerIslandPage = () =>
  page({
    routePath: "/server-island",
    title: "Modes Server Island",
    imports: 'import Clock from "../components/Clock.astro";\n',
    frontmatter: "",
    body: [
      `      <div data-d3-case="clock">`,
      `        <Clock server:defer>`,
      `          <p slot="fallback" data-server-island-fallback>${MODES_FALLBACK_MARKER}</p>`,
      `        </Clock>`,
      `      </div>`,
    ].join("\n"),
  });

/** Every file of the Theme. */
export function astroModesFiles(): readonly AstroModesFile[] {
  return [
    { path: "astro.config.mjs", content: MODES_CONFIG },
    { path: D3_HERO_PATH, content: D3_HERO },
    { path: D3_HERO_FIELDS_PATH, content: d3HeroFields() },
    { path: MODES_CLOCK_PATH, content: MODES_CLOCK },
    { path: MODES_COUNTER_PATH, content: MODES_COUNTER },
    { path: MODES_PAGES["/"], content: modesStaticPage() },
    { path: MODES_PAGES["/ssr"], content: modesSsrPage() },
    { path: MODES_PAGES["/blog/[slug]"], content: MODES_BLOG_PAGE },
    { path: MODES_PAGES["/island"], content: modesIslandPage() },
    { path: MODES_PAGES["/server-island"], content: modesServerIslandPage() },
  ];
}
