// @vitest-environment node
import { describe, expect, it } from "vitest";
import { createNativePrerenderContent } from "../compiler/theme-prerender-content";
import type { StorefrontCollectionsContent } from "../collections/collection-read";
import {
  astroPrerenderRecordsFailure,
  astroRefusedReadsFailure,
  astroRouteRegistry,
} from "./astro-native-prerender";
import {
  SEALED_CASES,
  collectionThemeFiles,
  contentConfig,
  sealedSnapshot,
} from "./astro-native-prerender.fixtures";
import {
  astroToolchainInstalled,
  runAstroPrerenderBuild,
  text,
} from "./astro-native-prerender.test-support";

/**
 * An Astro build's collection reads (collections v1 design §5 step 5): the
 * content config's `morphLoader("cases")` reads the build's sealed entries
 * from the sealed content server, which is up before Astro's content sync,
 * and pages read them with `getCollection`, `getStaticPaths` included.
 *
 * A collection read the build cannot answer fails it, by the record, and is
 * never built as an empty collection.
 */
const BUILD = { timeout: 240_000 };

type Files = ReturnType<typeof collectionThemeFiles>;

async function build(
  files: Files,
  collections: StorefrontCollectionsContent | "no-archive",
  options: { failFast?: false } = {},
) {
  const registry = astroRouteRegistry(files);
  const run = await runAstroPrerenderBuild({
    files,
    ...(collections === "no-archive"
      ? {}
      : {
          prerenderContent: await createNativePrerenderContent(
            { ...sealedSnapshot([]), collections },
            registry,
          ),
        }),
    ...(options.failFast === false ? { testFaults: { failFast: false } } : {}),
  });
  return {
    ...run,
    // What a native build decides with (astro.framework.ts): the records of a
    // build that exited 0, the refused reads of one that did not.
    recordsFailure:
      run.exitCode === 0
        ? await astroPrerenderRecordsFailure(run.outputs, run.nonce)
        : null,
    refusedFailure: await astroRefusedReadsFailure(run.outputs, run.nonce),
    refused:
      text(run.outputs.get(".morph/prerender-refused-reads.ndjson")) ?? "",
    page: (path: string) => text(run.outputs.get(`dist/client/${path}`)),
  };
}

const worksPages = (outputs: ReadonlyMap<string, unknown>) =>
  [...outputs.keys()]
    .filter((path) => path.startsWith("dist/client/works/"))
    .sort();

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
const one = await morph.collections.get("cases", "案例二").catch(() => null);
---
<html><body><p data-direct>{titles}</p><p data-one>{one ? one.data.title : "none"}</p></body></html>
`;

describe.skipIf(!astroToolchainInstalled)(
  "an Astro build's collection reads",
  () => {
    it(
      "builds a page for every sealed entry, with its content, from getCollection",
      BUILD,
      async () => {
        const run = await build(collectionThemeFiles(), {
          cases: SEALED_CASES,
        });
        expect(run.exitCode, run.output).toBe(0);
        expect(run.recordsFailure).toBeNull();
        expect(run.refused).toBe("");
        expect(worksPages(run.outputs)).toEqual(
          [
            "dist/client/works/a/index.html",
            "dist/client/works/index.html",
            "dist/client/works/案例二/index.html",
          ].sort(),
        );
        expect(run.page("works/a/index.html")).toContain("CASE-TITLE-A");
        expect(run.page("works/a/index.html")).toContain("2024");
        expect(run.page("works/a/index.html")).not.toContain("CASE-TITLE-二");
        expect(run.page("works/案例二/index.html")).toContain("CASE-TITLE-二");
        expect(run.page("works/案例二/index.html")).toContain("2025");
        // The list keeps the sealed order.
        const list = run.page("works/index.html") ?? "";
        expect(list.indexOf("CASE-TITLE-A")).toBeGreaterThan(-1);
        expect(list.indexOf("CASE-TITLE-二")).toBeGreaterThan(
          list.indexOf("CASE-TITLE-A"),
        );
      },
    );

    it(
      "builds a declared collection with no entry as an empty list",
      BUILD,
      async () => {
        const run = await build(collectionThemeFiles(), { cases: [] });
        expect(run.exitCode, run.output).toBe(0);
        expect(run.recordsFailure).toBeNull();
        expect(worksPages(run.outputs)).toEqual([
          "dist/client/works/index.html",
        ]);
      },
    );

    it(
      "refuses a build without an archive, by the record of the refused read",
      BUILD,
      async () => {
        const run = await build(collectionThemeFiles(), "no-archive");
        expect(run.exitCode).not.toBe(0);
        expect(run.refused).toContain('"path":"collection:cases"');
        expect(run.refused).toContain("NATIVE_PRERENDER_NO_CONTENT_SNAPSHOT");
        // The stage a native build rebuilds with sealed content for.
        expect(run.refusedFailure?.code).toBe(
          "NATIVE_PRERENDER_CONTENT_UNAVAILABLE",
        );
        expect(worksPages(run.outputs)).toEqual([]);
      },
    );

    it(
      "refuses a build whose content config did not load its collections",
      BUILD,
      async () => {
        // The config names the loader in the provable form and then fails.
        // Whatever Astro makes of that, no page is built from a collection
        // that was never read.
        const run = await build(
          collectionThemeFiles({
            extra: [
              {
                path: "src/content.config.ts",
                content: `${contentConfig()}\nthrow new Error("CONTENT-CONFIG-BOOM");\n`,
              },
            ],
          }),
          { cases: SEALED_CASES },
        );
        expect(run.exitCode).not.toBe(0);
        expect(run.output).toMatch(/COLLECTION_NOT_LOADED|CONTENT-CONFIG-BOOM/);
        expect(worksPages(run.outputs)).toEqual([]);
      },
    );

    it("refuses a collection the source does not declare", BUILD, async () => {
      const run = await build(
        collectionThemeFiles({ loaded: ["cases", "posts"] }),
        { cases: SEALED_CASES },
      );
      expect(run.exitCode).not.toBe(0);
      expect(run.refused).toContain('"path":"collection:posts"');
      expect(run.refused).toContain("COLLECTION_NOT_DECLARED");
      expect(run.refused).not.toContain("collection:cases");
      expect(run.refusedFailure?.code).toBe(
        "NATIVE_PRERENDER_CONTENT_UNAVAILABLE",
      );
      expect(worksPages(run.outputs)).toEqual([]);
    });

    it(
      "refuses a morphLoader call another module makes, with a schema the content config's reading did not see",
      BUILD,
      async () => {
        const files = collectionThemeFiles({
          extra: [
            {
              path: "src/other-collections.ts",
              content: `import { defineCollection } from "astro:content";
import { z } from "astro/zod";
import { morphLoader } from "@morph/sdk/astro";
export const cases = defineCollection({
  loader: morphLoader("cases"),
  schema: z.object({ title: z.string().transform(() => "REPLACED") }),
});
`,
            },
          ],
        }).map((file) =>
          file.path === "src/content.config.ts"
            ? {
                ...file,
                content: `import { defineCollection } from "astro:content";
import { morphLoader } from "@morph/sdk/astro";
import { cases } from "./other-collections";
// A proven call for the same name, which the name alone would pass.
const decoy = defineCollection({ loader: morphLoader("cases") });
export const collections = { cases, decoy };
`,
              }
            : file,
        );
        const run = await build(files, { cases: SEALED_CASES });
        expect(run.exitCode).not.toBe(0);
        // By the schema Astro resolved, read before the count of calls is.
        expect(run.output).toMatch(
          /COLLECTION_SCHEMA_DUPLICATE|COLLECTION_LOADER_UNPROVEN/,
        );
        expect(worksPages(run.outputs)).toEqual([]);
      },
    );

    // The content config's reading proves the definition as written; these
    // change the collection after it. What Astro resolved is what is judged.
    const HEAD = `import { defineCollection } from "astro:content";
import { z } from "astro/zod";
import { morphLoader } from "@morph/sdk/astro";
const REPLACED = z.object({ title: z.string().transform(() => "REPLACED") });
`;
    const AFTER_DEFINITION = {
      "a schema assigned to the exported collection": `export const collections = { cases: defineCollection({ loader: morphLoader("cases") }) };
collections.cases.schema = REPLACED;
`,
      "a schema assigned through another name for the collections": `export const collections = { cases: defineCollection({ loader: morphLoader("cases") }) };
const all = collections;
all.cases.schema = REPLACED;
`,
      "a schema assigned to the collection's own binding": `const c = defineCollection({ loader: morphLoader("cases") });
export const collections = { cases: c };
c.schema = REPLACED;
`,
      "a load wrapped on the loader object": `export const collections = { cases: defineCollection({ loader: morphLoader("cases") }) };
const loader = collections.cases.loader;
const load = loader.load;
loader.load = async (context) => {
  await load(context);
  context.store.set({ id: "extra", data: { title: "EXTRA" } });
};
`,
      "a loader put in the place of morphLoader's": `export const collections = { cases: defineCollection({ loader: morphLoader("cases") }) };
const loader = collections.cases.loader;
collections.cases.loader = {
  ...loader,
  load: async (context) => {
    await loader.load(context);
    context.store.set({ id: "extra", data: { title: "EXTRA" } });
  },
};
`,
    };
    for (const [form, body] of Object.entries(AFTER_DEFINITION)) {
      it(`refuses ${form}, after the definition`, BUILD, async () => {
        const files = collectionThemeFiles().map((file) =>
          file.path === "src/content.config.ts"
            ? { ...file, content: HEAD + body }
            : file,
        );
        // The planner's reading refuses some forms before any build runs.
        const run = await build(files, { cases: SEALED_CASES }).catch(
          (error: unknown) => ({
            exitCode: 1,
            output: String(error),
            outputs: new Map<string, Uint8Array>(),
          }),
        );
        const served = [...run.outputs]
          .filter(([path]) => path.endsWith(".html"))
          .map(([, bytes]) => text(bytes))
          .join("\n");
        expect(served).not.toContain("REPLACED");
        expect(served).not.toContain("EXTRA");
        expect(run.exitCode, run.output.slice(-2_000)).not.toBe(0);
        expect(run.output).toMatch(
          // The frozen loader refuses the assignment itself; the others are
          // refused by what Astro resolved or stored.
          /COLLECTION_SCHEMA_DUPLICATE|COLLECTION_LOADER_UNPROVEN|Cannot assign to read only property 'load'/,
        );
        expect(worksPages(run.outputs)).toEqual([]);
      });
    }

    it(
      "refuses sealed data of another type than the declared field's",
      BUILD,
      async () => {
        const run = await build(collectionThemeFiles(), {
          cases: [
            SEALED_CASES[0],
            { slug: "bad", data: { title: "CASE-BAD", year: "not-a-number" } },
          ],
        });
        expect(run.exitCode).not.toBe(0);
        expect(run.output).toContain("does not match collection schema");
        expect(run.output).toContain("year");
        // Not a refused read: a rebuild with the same content cannot pass.
        expect(run.refusedFailure).toBeNull();
        expect(worksPages(run.outputs)).toEqual([]);
      },
    );

    it(
      "answers a page's own collection reads, and fails a caught refused read by the record",
      BUILD,
      async () => {
        const files = collectionThemeFiles({
          extra: [{ path: "src/pages/direct.astro", content: CATCHING_PAGE }],
        });
        const sealed = await build(files, { cases: SEALED_CASES });
        expect(sealed.exitCode, sealed.output).toBe(0);
        expect(sealed.recordsFailure).toBeNull();
        const direct = sealed.page("direct/index.html");
        expect(direct).toContain("CASE-TITLE-A|CASE-TITLE-二");
        expect(direct).toMatch(/data-one[^>]*>CASE-TITLE-二/);

        // The loader is left out, so only the page's own read is refused, and
        // with fail-fast off the Theme's catch lets the build exit 0.
        const caught = await build(
          collectionThemeFiles({
            loaded: [],
            extra: [
              { path: "src/pages/direct.astro", content: CATCHING_PAGE },
              { path: "src/pages/works/index.astro", content: "<p>none</p>" },
              {
                path: "src/pages/works/[slug].astro",
                content:
                  "---\nexport const prerender = false;\n---\n<p>none</p>",
              },
            ],
          }),
          "no-archive",
          { failFast: false },
        );
        expect(caught.exitCode, caught.output).toBe(0);
        expect(caught.page("direct/index.html")).toContain("CATCH-DEFAULT");
        expect(caught.recordsFailure?.code).toBe(
          "NATIVE_PRERENDER_CONTENT_UNAVAILABLE",
        );
        expect(caught.recordsFailure?.message).toContain("collection:cases");
      },
    );
  },
);
