// @vitest-environment node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import sharp from "sharp";
import { unstable_startWorker } from "wrangler";
import { heldThemeBuildOutputFiles } from "../compiler/theme-build-artifact-file.test-support";
import { noisyPng } from "../theme-image.test-support";
import { collectNativeAstroArtifact } from "./astro-native-build";
import {
  astroArtifactLeaks,
  astroPrerenderRecordsFailure,
} from "./astro-native-prerender";
import {
  ASTRO_75_TOOLCHAIN_NODE_MODULES,
  ASTRO_TOOLCHAIN_NODE_MODULES,
  astro75ToolchainInstalled,
  astroToolchainInstalled,
  runAstroPrerenderBuild,
  text,
} from "./astro-native-prerender.test-support";

/**
 * An Astro project that names `@astrojs/cloudflare`, keeps Astro's default
 * `output: "static"`, and sets anything else besides (`site`, an integration):
 * the config `astro add cloudflare` leaves behind.
 *
 * With every page prerendered the adapter writes files and no Worker, which
 * Morph publishes only for a config it can read as a literal
 * (astro-static-output.ts). For every other one the build is given one route
 * of Morph's that is rendered on demand, Astro's own mixed mode, so the
 * adapter writes the Worker a Theme is deployed as. The project's pages,
 * `output` and integrations are as they were.
 */
const BUILD = { timeout: 240_000 };

const TOOLCHAINS = [
  ["7.4", ASTRO_TOOLCHAIN_NODE_MODULES, astroToolchainInstalled],
  ["7.5", ASTRO_75_TOOLCHAIN_NODE_MODULES, astro75ToolchainInstalled],
] as const;

const config = (extra = "") => `import { defineConfig } from "astro/config";
import cloudflare from "@astrojs/cloudflare";
import react from "@astrojs/react";
const live = {
  name: "site-live",
  hooks: {
    "astro:config:setup": ({ injectRoute }) => {
      injectRoute({ pattern: "/live", entrypoint: "./src/live.ts", prerender: false });
    },
  },
};
export default defineConfig({
  site: "https://shop.example",
  adapter: cloudflare(),
  integrations: [react()${extra}],
  redirects: {
    "/old": "/about",
    "/works/old/[slug]": "/works/[slug]",
    "/away": "https://elsewhere.example/there",
  },
});
`;

const files = (configSource = config()) => [
  {
    path: "package.json",
    content: JSON.stringify({
      name: "static-adapter",
      type: "module",
      private: true,
    }),
  },
  { path: "astro.config.mjs", content: configSource },
  {
    path: "src/pages/index.astro",
    content: `---
import { Image } from "astro:assets";
import mark from "../mark.svg";
---
<html><body><h1>STATIC-HOME {Astro.site?.href}</h1><Image src={mark} alt="mark" /></body></html>
`,
  },
  {
    path: "src/mark.svg",
    content:
      '<svg xmlns="http://www.w3.org/2000/svg" width="8" height="8"><path d="M0 0h8v8H0z"/></svg>',
  },
  {
    path: "src/pages/about.astro",
    content: "<html><body><p>STATIC-ABOUT</p></body></html>\n",
  },
  {
    path: "src/pages/404.astro",
    content: "<html><body><p>STATIC-NOT-FOUND</p></body></html>\n",
  },
  {
    path: "src/pages/works/[slug].astro",
    content: `---
export const getStaticPaths = () => [{ params: { slug: "oak" } }, { params: { slug: "案例" } }];
---
<html><body><p>WORK {Astro.params.slug}</p></body></html>
`,
  },
  {
    path: "src/pages/feed.xml.ts",
    content:
      'export const GET = () => new Response("<feed>STATIC-FEED</feed>");\n',
  },
  {
    path: "src/live.ts",
    content: 'export const GET = () => new Response("LIVE");\n',
  },
];

const workerOf = (held: ReadonlyMap<string, Uint8Array | string>) =>
  JSON.parse(text(held.get("runtime/server/wrangler.json")) ?? "{}") as Record<
    string,
    unknown
  >;

async function collected(
  source: ReturnType<typeof files>,
  toolchainModules: string,
) {
  const run = await runAstroPrerenderBuild({
    files: source,
    inspectorHook: true,
    toolchainModules,
  });
  expect(run.exitCode, run.output).toBe(0);
  expect(await astroPrerenderRecordsFailure(run.outputs, run.nonce)).toBeNull();
  const artifact = await collectNativeAstroArtifact(
    run.outputs,
    run.nonce,
    source,
  );
  return { artifact, held: await heldThemeBuildOutputFiles(artifact.files) };
}

/** Runs the collected Worker with its assets, as the artifact describes it. */
async function withWorker<T>(
  held: ReadonlyMap<string, Uint8Array | string>,
  use: (
    request: (path: string, init?: RequestInit) => Promise<Response>,
  ) => Promise<T>,
): Promise<T> {
  const directory = fs.mkdtempSync(
    path.join(os.tmpdir(), "astro-static-adapter-"),
  );
  let worker: Awaited<ReturnType<typeof unstable_startWorker>> | null = null;
  try {
    for (const [name, content] of held) {
      if (/^runtime\/client\/_/.test(name) && !name.includes("/_astro/"))
        continue;
      const target = path.join(directory, name);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, content);
    }
    const own = workerOf(held);
    fs.writeFileSync(
      path.join(directory, "runtime/server/wrangler.json"),
      JSON.stringify({
        name: "static-adapter",
        main: "entry.mjs",
        no_bundle: true,
        rules: [{ type: "ESModule", globs: ["**/*.mjs", "**/*.js"] }],
        compatibility_date: own.compatibility_date,
        compatibility_flags: own.compatibility_flags,
        assets: { directory: "../client", binding: "ASSETS" },
        ...(own.images ? { images: own.images } : {}),
      }),
    );
    worker = await unstable_startWorker({
      config: path.join(directory, "runtime/server/wrangler.json"),
      dev: { server: { port: 0 }, inspector: false, logLevel: "error" },
    });
    await worker.ready;
    const url = await worker.url;
    return await use((name, init) =>
      fetch(new URL(name, url), { redirect: "manual", ...init }),
    );
  } finally {
    await worker?.dispose();
    fs.rmSync(directory, { recursive: true, force: true });
  }
}

describe.each(TOOLCHAINS)(
  "a static Astro %s project with the Cloudflare adapter and options of its own",
  (_version, modules, installed) => {
    it.skipIf(!installed)(
      "is collected as a Worker with every page a file, and its redirects answer",
      BUILD,
      async () => {
        const { artifact, held } = await collected(files(), modules);
        expect(astroArtifactLeaks(held)).toEqual([]);
        const page = (name: string) => text(held.get(`runtime/client/${name}`));
        expect(page("index.html")).toContain(
          "STATIC-HOME https://shop.example/",
        );
        expect(page("about/index.html")).toContain("STATIC-ABOUT");
        expect(page("works/oak/index.html")).toContain("WORK oak");
        expect(page("works/案例/index.html")).toContain("WORK 案例");
        expect(page("feed.xml")).toContain("STATIC-FEED");
        // Images are files too: no page asks the Worker for one.
        expect(page("index.html")).not.toContain("/_image");
        expect("workerEntry" in artifact && artifact.workerEntry).toBe(
          "runtime/server/entry.mjs",
        );
        // The adapter's defaults for a site that renders on demand, which
        // this one never does.
        const worker = workerOf(held);
        expect(worker.kv_namespaces ?? []).toEqual([]);
        expect(worker.images).toBeUndefined();

        await withWorker(held, async (request) => {
          expect(await (await request("/about/")).text()).toContain(
            "STATIC-ABOUT",
          );
          const old = await request("/old");
          expect([old.status, old.headers.get("location")]).toEqual([
            301,
            "/about",
          ]);
          const work = await request("/works/old/oak");
          expect([work.status, work.headers.get("location")]).toEqual([
            301,
            "/works/oak",
          ]);
          // Astro's own page for a redirect it prerenders.
          expect(await (await request("/away/")).text()).toContain(
            "https://elsewhere.example/there",
          );
          const missing = await request("/nothing-here");
          expect(missing.status).toBe(404);
          expect(await missing.text()).toContain("STATIC-NOT-FOUND");
        });
      },
    );

    it.skipIf(!installed)(
      "keeps the adapter's Images binding when only an integration's route is rendered on demand",
      BUILD,
      async () => {
        const { held } = await collected(files(config(", live")), modules);
        expect(workerOf(held).images).toEqual({ binding: "IMAGES" });
      },
    );

    it.skipIf(!installed)(
      "keeps the adapter's Images binding for a page rendered on demand, and resizes its picture through it",
      BUILD,
      async () => {
        const page = (rendering: string) => `---
import { Image } from "astro:assets";
import photo from "../photo.png";
${rendering}
---
<html><body><Image src={photo} width={40} alt="photo" /></body></html>
`;
        const source = [
          ...files(),
          {
            path: "src/pages/shop.astro",
            content: page("export const prerender = false;"),
          },
          { path: "src/pages/built.astro", content: page("") },
        ];
        const run = await runAstroPrerenderBuild({
          files: source,
          before: [{ path: "src/photo.png", content: noisyPng(160, 80) }],
          inspectorHook: true,
          toolchainModules: modules,
        });
        expect(run.exitCode, run.output).toBe(0);
        const artifact = await collectNativeAstroArtifact(
          run.outputs,
          run.nonce,
          source,
        );
        const held = await heldThemeBuildOutputFiles(artifact.files);
        expect(workerOf(held).images).toEqual({ binding: "IMAGES" });

        const picture = async (response: Response) => {
          expect(response.status).toBe(200);
          const { format, width, height } = await sharp(
            await response.arrayBuffer(),
          ).metadata();
          return { format, width, height };
        };
        const small = { format: "webp", width: 40, height: 20 };
        await withWorker(held, async (request) => {
          for (const [name, address] of [
            ["/shop", /src="(\/_image\?[^"]+)"/],
            // A page made at build time names a picture made then.
            ["/built/", /src="(\/_astro\/[^"]+\.webp)"/],
          ] as const) {
            const html = await (await request(name)).text();
            const src = html
              .match(address)?.[1]
              ?.replaceAll("&#38;", "&")
              .replaceAll("&amp;", "&");
            expect(src, html).toBeTruthy();
            expect(await picture(await request(src!)), name).toEqual(small);
          }
        });
      },
    );

    it.skipIf(!installed).each(["rewrite", "redirect"])(
      "keeps a locale's fallback pages (%s)",
      BUILD,
      async (fallbackType) => {
        const page = (body: string) => `<html><body>${body}</body></html>\n`;
        const { held } = await collected(
          [
            {
              path: "package.json",
              content: '{ "name": "locales", "type": "module" }',
            },
            {
              path: "astro.config.mjs",
              content: `import { defineConfig } from "astro/config";
import cloudflare from "@astrojs/cloudflare";
export default defineConfig({
  adapter: cloudflare(),
  i18n: {
    locales: ["zh", "en"],
    defaultLocale: "zh",
    fallback: { en: "zh" },
    routing: { fallbackType: ${JSON.stringify(fallbackType)} },
  },
});
`,
            },
            { path: "src/pages/index.astro", content: page("ZH-HOME") },
            { path: "src/pages/關於.astro", content: page("ZH-ABOUT") },
            {
              path: "src/pages/works/[slug].astro",
              content: `---
export const getStaticPaths = () => [{ params: { slug: "oak" } }];
---
${page("ZH-{Astro.params.slug}")}`,
            },
            { path: "src/pages/en/index.astro", content: page("EN-HOME") },
          ],
          modules,
        );
        const html = (name: string) =>
          text(held.get(`runtime/client/${name}/index.html`));
        expect(html("en")).toContain("EN-HOME");
        if (fallbackType === "rewrite") {
          expect(html("en/關於")).toContain("ZH-ABOUT");
          expect(html("en/works/oak")).toContain("ZH-oak");
        } else {
          expect(html("en/關於")).toMatch(/http-equiv="refresh"/);
          expect(html("en/works/oak")).toMatch(/http-equiv="refresh"/);
        }
      },
    );
  },
);
