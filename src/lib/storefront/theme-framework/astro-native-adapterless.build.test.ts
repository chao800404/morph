// @vitest-environment node
import { describe, expect, it } from "vitest";
import { collectNativeAstroArtifact } from "./astro-native-build";
import { heldThemeBuildOutputFiles } from "../compiler/theme-build-artifact-file.test-support";
import {
  astroArtifactLeaks,
  astroPrerenderRecordsFailure,
} from "./astro-native-prerender";
import {
  astroToolchainInstalled,
  runAstroPrerenderBuild,
  text,
} from "./astro-native-prerender.test-support";

/**
 * An Astro project that names no adapter: Astro's default, a static site.
 *
 * Outside Morph `astro build` prerenders every page of it. In Morph the build
 * needs `@astrojs/cloudflare` (the sealed content reaches a prerendered page
 * through the adapter's prerender Worker, and the artifact is the Worker the
 * adapter writes), so the wrapper config supplies it for such a project and
 * keeps every page prerendered (astro-native-prerender.ts). The project's own
 * config is not edited, and a project that names an adapter is built exactly
 * as before.
 *
 * The pages are the shape of a real site: a config that is not a literal
 * (its own Vite plugin, a dev proxy, `define`), a page per entry of a JSON
 * file through `getStaticPaths`, a `?raw` import from `public/`, and a React
 * island.
 */
const BUILD = { timeout: 240_000 };

const CONFIG = (extra = "") => `import { defineConfig } from "astro/config";
import react from "@astrojs/react";
const own = () => ({ name: "site-own-plugin", transform() { return null; } });
const proxy = { "/api/auth": { target: "http://127.0.0.1:4340" } };
export default defineConfig({
  integrations: [react()],
  vite: {
    plugins: [own()],
    server: { proxy },
    preview: { proxy },
    define: { "process.env.PORT": "undefined" },
  },
  ${extra}
});
`;

const CASES = [
  { slug: "case-01", title: "ADAPTERLESS-CASE-ONE" },
  { slug: "案例", title: "ADAPTERLESS-CASE-TWO" },
];

const CASE_PAGE = `---
import cases from "../../data/cases.json";
export function getStaticPaths() {
  return cases.map((c, i) => ({ params: { slug: c.slug }, props: { c, next: cases[(i + 1) % cases.length] } }));
}
const { c, next } = Astro.props;
---
<html><body><h1>{c.title}</h1><a href={\`/works/\${next.slug}/\`}>{next.title}</a></body></html>
`;

const files = (options: { config?: string; extra?: readonly { path: string; content: string }[] } = {}) => [
  { path: "package.json", content: JSON.stringify({ name: "adapterless", type: "module", private: true }) },
  { path: "astro.config.mjs", content: options.config ?? CONFIG() },
  { path: "public/brand/mark.svg", content: '<svg xmlns="http://www.w3.org/2000/svg"><path d="M0 0" data-mark="ADAPTERLESS-MARK"/></svg>' },
  { path: "src/data/cases.json", content: JSON.stringify(CASES) },
  { path: "src/Island.tsx", content: "export default function Island() { return <p>ISLAND</p>; }\n" },
  {
    path: "src/pages/index.astro",
    content: `---
import mark from "../../public/brand/mark.svg?raw";
---
<html><body><span set:html={mark} /><p>ADAPTERLESS-HOME</p></body></html>
`,
  },
  {
    path: "src/pages/member.astro",
    content: `---
import Island from "../Island.tsx";
---
<html><body><Island client:only="react" /></body></html>
`,
  },
  { path: "src/pages/works/[slug].astro", content: CASE_PAGE },
  ...(options.extra ?? []),
];

describe.skipIf(!astroToolchainInstalled)(
  "an Astro project that names no adapter",
  () => {
    it(
      "keeps build hooks usable after Astro closes its Vite config runner",
      BUILD,
      async () => {
        // An extensionless TS import forces Astro's Vite fallback, as in
        // projects that keep site settings outside their main config.
        const source = files({
          config: 'import { site } from "./site";\n' + CONFIG("site,"),
          extra: [{ path: "site.ts", content: 'export const site: string = "https://shop.example";' }],
        });
        const run = await runAstroPrerenderBuild({ files: source, inspectorHook: true });
        expect(run.exitCode, run.output).toBe(0);
        expect(await astroPrerenderRecordsFailure(run.outputs, run.nonce)).toBeNull();
        expect(text(run.outputs.get("dist/client/works/case-01/index.html"))).toContain("ADAPTERLESS-CASE-ONE");
        expect(run.output).not.toContain("ROUTE_MANIFEST_CAPTURE_FAILED");
      },
    );

    it(
      "builds every page, the getStaticPaths ones included, into the artifact a Theme Worker is deployed from",
      BUILD,
      async () => {
        const source = files({
          config: CONFIG('redirects: { "/old": "/member" },'),
        });
        const run = await runAstroPrerenderBuild({ files: source, inspectorHook: true });
        expect(run.exitCode, run.output).toBe(0);
        expect((await astroPrerenderRecordsFailure(run.outputs, run.nonce))).toBeNull();
        expect(astroArtifactLeaks(run.outputs)).toEqual([]);

        const artifact = (await collectNativeAstroArtifact(run.outputs, run.nonce, source));
        const held = await heldThemeBuildOutputFiles(artifact.files);
        const page = (path: string) => text(held.get(`runtime/client/${path}`));
        expect(page("index.html")).toContain("ADAPTERLESS-HOME");
        // The `?raw` import from public/ is in the page, as outside Morph.
        expect(page("index.html")).toContain("ADAPTERLESS-MARK");
        expect(page("works/case-01/index.html")).toContain("ADAPTERLESS-CASE-ONE");
        expect(page("works/case-01/index.html")).toContain("ADAPTERLESS-CASE-TWO");
        expect(page("works/案例/index.html")).toContain("ADAPTERLESS-CASE-TWO");
        expect(page("member/index.html")).toContain("astro-island");
        // A configured redirect is the Worker's to answer, not a page.
        expect([...held.keys()].filter((name) => name.includes("/old"))).toEqual([]);
        expect(
          [...held].some(
            ([name, content]) =>
              name.startsWith("runtime/server/") && text(content)?.includes('"/old"'),
          ),
        ).toBe(true);
        // public/ is served as it is.
        expect(artifact.files.has("runtime/client/brand/mark.svg")).toBe(true);
        // A Worker is there to answer what is not a file, as for every
        // other Astro Theme; none of the pages is rendered by it.
        expect("workerEntry" in artifact && artifact.workerEntry).toBe("runtime/server/entry.mjs");
        // No binding the project never asked for.
        const worker = JSON.parse(text(held.get("runtime/server/wrangler.json")) ?? "{}");
        expect(worker.kv_namespaces ?? []).toEqual([]);
        expect(worker.images).toBeUndefined();
      },
    );

    it(
      "fails, as outside Morph, when a page asks to be rendered on demand",
      BUILD,
      async () => {
        const run = await runAstroPrerenderBuild({
          files: files({
            extra: [
              {
                path: "src/pages/live.astro",
                content: "---\nexport const prerender = false;\n---\n<html><body>LIVE</body></html>\n",
              },
            ],
          }),
          inspectorHook: true,
        });
        expect(run.exitCode).not.toBe(0);
        expect(run.output).toContain("ASTRO_ADAPTER_REQUIRED");
        expect(run.output).toContain("src/pages/live.astro");
      },
    );

    it(
      "leaves a project that names its adapter as it is: a page without a prerender export stays on demand",
      BUILD,
      async () => {
        const source = files({
          config: `import { defineConfig } from "astro/config";
import cloudflare from "@astrojs/cloudflare";
import react from "@astrojs/react";
export default defineConfig({
  output: "server",
  adapter: cloudflare({ imageService: "passthrough" }),
  session: false,
  integrations: [react()],
});
`,
          extra: [
            {
              path: "src/pages/works/[slug].astro",
              content: CASE_PAGE.replace("import cases", "export const prerender = true;\nimport cases"),
            },
          ],
        }).filter(
          (file, index, all) =>
            all.map((other) => other.path).lastIndexOf(file.path) === index,
        );
        const run = await runAstroPrerenderBuild({ files: source, inspectorHook: true });
        expect(run.exitCode, run.output).toBe(0);
        const artifact = (await collectNativeAstroArtifact(run.outputs, run.nonce, source));
        expect(artifact.files.has("runtime/client/works/case-01/index.html")).toBe(true);
        // index.astro has no prerender export: the Worker renders it.
        expect(artifact.files.has("runtime/client/index.html")).toBe(false);
      },
    );
  },
);
