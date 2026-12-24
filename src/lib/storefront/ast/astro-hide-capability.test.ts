// @vitest-environment node
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  startCoreAstroParser,
  type CoreAstroParser,
} from "@/lib/test-utils/local-astro-parser";
import {
  D3_HERO,
  D3_HERO_FIELDS_PATH,
  D3_HERO_PATH,
  d3HeroFields,
} from "@/lib/test-utils/astro-d3-cases";

import { readAstroRoute } from "../source-language/astro-route-bindings";
import { classifyAstroHideCapability } from "./astro-hide-capability";

/**
 * D3 (M3b): Core's proof that guarding one mount hides a section of an
 * `.astro` page (category D2 design §2.1, Codex review finding 6), on the
 * real `.astro` parser. Each rule has a supported case and its refusals.
 */
let parser: CoreAstroParser;
beforeAll(async () => {
  parser = await startCoreAstroParser();
}, 60_000);
afterAll(() => parser?.dispose());

const INDEX = "src/pages/index.astro";

const page = (frontmatter: string, body: string) => `---
import { morph } from "@morph/sdk/astro";
import Hero from "../components/Hero.astro";
${frontmatter}
---
<html><body>${body}</body></html>
`;

const BASE = page(
  `const home = await morph.pages.get("/");
const { hero, other } = home;`,
  `<Hero {...hero} /><Hero {...other} />`,
);

async function classify(
  index: string,
  extra: readonly { path: string; content: string }[] = [],
  sectionId = "hero",
) {
  const files = [
    { path: D3_HERO_PATH, content: D3_HERO },
    { path: D3_HERO_FIELDS_PATH, content: d3HeroFields() },
    { path: INDEX, content: index },
    ...extra,
  ];
  const reading = await readAstroRoute({
    binding: parser.bound,
    files,
    route: { path: "/", sourcePath: INDEX, dynamic: false },
  });
  if (!reading.ok) throw new Error(`${reading.reason}: ${reading.detail}`);
  return classifyAstroHideCapability({ reading, files, sectionId });
}

describe("classifyAstroHideCapability (D3 design §2.1)", () => {
  it("supports a spread mount read once from this route's page, and names its exact range", async () => {
    const result = await classify(BASE);
    const mount = "<Hero {...hero} />";
    const start = BASE.indexOf(mount);
    expect(result).toEqual({
      kind: "supported",
      site: {
        routeFile: INDEX,
        routePath: "/",
        start,
        end: start + mount.length,
        slot: "hero",
      },
    });
  });

  it("supports a mount in a layout component's default slot, and a member read inside the mount", async () => {
    const wrapped = page(
      `import Shell from "../components/Shell.astro";
const home = await morph.pages.get("/");`,
      `<Shell><Hero title={home.hero.title} /></Shell>`,
    );
    const shell = {
      path: "src/components/Shell.astro",
      content: "<main><slot /></main>\n",
    };
    expect(await classify(wrapped, [shell])).toMatchObject({
      kind: "supported",
    });
  });

  it("refuses a section nothing renders, and one rendered twice", async () => {
    expect(await classify(BASE, [], "missing")).toMatchObject({
      kind: "unsupported",
      reason: "no-call-site",
    });
    const twice = page(
      `const home = await morph.pages.get("/");
const { hero } = home;`,
      `<Hero {...hero} /><Hero {...hero} />`,
    );
    expect(await classify(twice)).toMatchObject({
      kind: "unsupported",
      reason: "unguarded-mount",
    });
  });

  it("refuses a mount inside a .map and a server island", async () => {
    const mapped = page(
      `const home = await morph.pages.get("/");
const { hero } = home;`,
      `{[1].map(() => <Hero {...hero} />)}`,
    );
    expect(await classify(mapped)).toMatchObject({ kind: "unsupported" });
    const island = page(
      `const home = await morph.pages.get("/");
const { hero } = home;`,
      `<Hero server:defer {...hero} />`,
    );
    expect(await classify(island)).toMatchObject({ kind: "unsupported" });
  });

  it("refuses a frontmatter use of the section (it would still run while hidden)", async () => {
    const early = page(
      `const home = await morph.pages.get("/");
const { hero } = home;
const heading = hero.title.toUpperCase();`,
      `<h2>{heading}</h2><Hero {...hero} />`,
    );
    // B1 already gives up on the spread of a value the page computes on;
    // either refusal keeps the guard away from it.
    expect(["early-computation", "untraced-spread"]).toContain(
      (await classify(early) as { reason?: string }).reason,
    );
    const member = page(
      `const home = await morph.pages.get("/");
const t = home.hero.title;`,
      `<h2>{t}</h2><Hero {...home.hero} />`,
    );
    expect(await classify(member)).toMatchObject({ kind: "unsupported" });
  });

  it("refuses a write to the hidden list, a rest pattern, and the page object passed on", async () => {
    for (const frontmatter of [
      `const home = await morph.pages.get("/");
home._hidden.length = 0;
const { hero } = home;`,
      `const home = await morph.pages.get("/");
const { _hidden, hero } = home;`,
      `const home = await morph.pages.get("/");
const { other, ...rest } = home;
const hero = home.hero;`,
      `const home = await morph.pages.get("/");
const copy = home;
const { hero } = home;`,
    ]) {
      expect(
        await classify(page(frontmatter, `<Hero {...hero} />`)),
        frontmatter,
      ).toMatchObject({ kind: "unsupported", reason: "untraced-use" });
    }
  });

  it("refuses a page object bound with let", async () => {
    expect(
      await classify(
        page(
          `let home = await morph.pages.get("/");
const { hero } = home;`,
          `<Hero {...hero} />`,
        ),
      ),
    ).toMatchObject({ kind: "unsupported", reason: "unsupported-shape" });
  });

  it("refuses when another file anywhere in the Theme can read this page's content", async () => {
    const readers = [
      // A page outside the route's import graph reading this route.
      {
        path: "src/pages/mirror.astro",
        content: page(
          `const home = await morph.pages.get("/");`,
          `<Hero {...home.hero} />`,
        ),
      },
      // A page reading whatever path it is served at.
      {
        path: "src/pages/any.astro",
        content: page(
          `const p = await morph.pages.get(Astro.url.pathname);`,
          `<Hero {...p.hero} />`,
        ),
      },
      // A component reading the content itself.
      {
        path: "src/components/Reader.astro",
        content: `---\nimport { morph } from "@morph/sdk/astro";\nconst p = await morph.pages.get("/about");\n---\n<p>{p.x}</p>\n`,
      },
      // A script module reading the content endpoint.
      {
        path: "src/lib/read.ts",
        content: `export const read = (o: string) => fetch(o + "/_morph/content?path=/");\n`,
      },
    ];
    for (const reader of readers) {
      expect(await classify(BASE, [reader]), reader.path).toMatchObject({
        kind: "unsupported",
        reason: "component-reads-content",
      });
    }
    // Another page that reads only its own route is not a reader of this one.
    expect(
      await classify(BASE, [
        {
          path: "src/pages/about.astro",
          content: page(
            `const about = await morph.pages.get("/about");
const { hero } = about;`,
            `<Hero {...hero} />`,
          ),
        },
      ]),
    ).toMatchObject({ kind: "supported" });
  });

  it("lets a component and the page itself take the SDK's picture helper, which reads nothing", async () => {
    const picture = {
      path: "src/components/Picture.astro",
      content: `---\nimport { morphImage } from "@morph/sdk";\nconst { image } = Astro.props;\n---\n<img {...morphImage(image)} alt="" />\n`,
    };
    const withHelper = page(
      `import { morphImage } from "@morph/sdk";
const home = await morph.pages.get("/");
const { hero } = home;
const logo = morphImage("/logo.png");`,
      `<Hero {...hero} /><img {...logo} alt="" />`,
    );
    expect(await classify(BASE, [picture])).toMatchObject({ kind: "supported" });
    expect(await classify(withHelper, [picture])).toMatchObject({
      kind: "supported",
    });
    expect(
      await classify(BASE, [
        {
          ...picture,
          content: picture.content.replace("{ morphImage }", "{ morphImage, createMorph }"),
        },
      ]),
    ).toMatchObject({ kind: "unsupported", reason: "component-reads-content" });
  });

  it("canonicalizes another page's read as Core's content read does (query, hash, dot segments)", async () => {
    for (const target of ["/?preview=1", "/#top", "/./", "/index/..", "/?"]) {
      const mirror = {
        path: "src/pages/mirror.astro",
        content: page(
          `const home = await morph.pages.get(${JSON.stringify(target)});`,
          `<Hero {...home.hero} />`,
        ),
      };
      expect(await classify(BASE, [mirror]), target).toMatchObject({
        kind: "unsupported",
        reason: "component-reads-content",
      });
    }
    const aboutPage = (target: string) => ({
      path: "src/pages/about.astro",
      content: page(
        `const about = await morph.pages.get(${JSON.stringify(target)});`,
        `<Hero {...about.hero} />`,
      ),
    });
    // A target Core would refuse (bad escape, not a path) is not established.
    for (const target of ["/%E0%A4%A", "about"]) {
      expect(await classify(BASE, [aboutPage(target)]), target).toMatchObject({
        kind: "unsupported",
        reason: "component-reads-content",
      });
    }
    // A different page's own path, with a query, is still another page.
    expect(await classify(BASE, [aboutPage("/about?x=1")])).toMatchObject({
      kind: "supported",
    });
  });

  it("canonicalizes the page's own reads too, so a second page object cannot escape the analysis", async () => {
    const second = page(
      `const home = await morph.pages.get("/");
const again = await morph.pages.get("/?again");
const { hero } = home;
const early = again.hero.title;`,
      `<h2>{early}</h2><Hero {...hero} />`,
    );
    expect(await classify(second)).toMatchObject({ kind: "unsupported" });
  });

  it("refuses when the Theme's Astro config cannot be proven to keep the default src/pages tree", async () => {
    const config = (content: string, path = "astro.config.mjs") => ({ path, content });
    const PLAIN = `import { defineConfig } from "astro/config";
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
    for (const accepted of [[], [config("export default {};\n")], [config(PLAIN)]]) {
      expect(await classify(BASE, accepted)).toMatchObject({ kind: "supported" });
    }
    const refused = [
      [config(`export default { srcDir: "./site" };\n`)],
      [config(PLAIN.replace(`output: "server",`, `output: "server", srcDir: "./site",`))],
      [config(`export default { ["src" + "Dir"]: "./site" };\n`)],
      [config(`import base from "./base.mjs";\nexport default { ...base };\n`)],
      [config(`import base from "some-preset";\nexport default base;\n`)],
      [config(`import { defineConfig } from "astro/config";\nimport custom from "astro-custom-pages";\nexport default defineConfig({ integrations: [custom()] });\n`)],
      [config(`const dir = "./site";\nexport default { srcDir: dir };\n`)],
      [config(`export default {};\n`), config(`export default {};\n`, "astro.config.ts")],
      [config(`export default {`)],
    ];
    for (const files of refused) {
      expect(await classify(BASE, files), files.map((f) => f.content).join("|")).toMatchObject({
        kind: "unsupported",
        reason: "custom-build",
      });
    }
  });
});
