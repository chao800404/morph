#!/usr/bin/env node
/**
 * Bundles the route manifest's capture runtimes into the source set a Theme
 * workspace is laid out from: Start's and Astro's.
 *
 * The capture runs beside `@tanstack/router-generator`, in a container that
 * holds the pinned toolchain and no Morph code, and before Vite exists (it is
 * loaded by Node's module hook and as the build's pre-pass). So it travels
 * with the workspace as one plain JavaScript module, like the preview bridge
 * and the SDK (generate-preview-bridge-sources.mjs,
 * generate-morph-sdk-sources.mjs). One source of truth: each module is
 * its capture's TypeScript (`route-manifest-start-capture.ts`, and
 * `route-manifest-astro-capture.ts`, which Morph's Astro integrations import
 * from their `astro:routes:resolved` hook) and what it imports, as tested,
 * never a second version restated for the container.
 *
 * Run by hand (`pnpm generate:route-manifest-runtime`); its output is
 * committed. It is not a pre-step of typecheck, test or build, so a stale
 * committed copy cannot be repaired silently before the check sees it.
 *
 *   node scripts/generate-route-manifest-runtime.mjs          writes the module
 *   node scripts/generate-route-manifest-runtime.mjs --check  writes nothing;
 *     exits 1 when the committed module differs from what would be written
 *
 * `--check` is what route-manifest-runtime-freshness.test.ts runs.
 *
 * The bundler is the esbuild Vite itself depends on, at the version the
 * lockfile pins, so the output is the same on every machine.
 */
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { writeFileIfChanged } from "./write-if-changed.mjs";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
/** Each capture's source, and the constant its bundle is exported as. */
const ENTRIES = [
  {
    entry: "src/lib/storefront/theme-framework/route-manifest-start-capture.ts",
    constant: "ROUTE_MANIFEST_RUNTIME_SOURCE",
  },
  {
    entry: "src/lib/storefront/theme-framework/route-manifest-astro-capture.ts",
    constant: "ROUTE_MANIFEST_ASTRO_RUNTIME_SOURCE",
  },
];
const OUT_RELATIVE =
  "src/lib/storefront/theme-framework/route-manifest-runtime.generated.ts";
const OUT = join(ROOT, OUT_RELATIVE);

const check = process.argv.includes("--check");

const requireFromRoot = createRequire(join(ROOT, "package.json"));
const esbuild = createRequire(requireFromRoot.resolve("vite"))("esbuild");

async function bundle(entry) {
  const built = await esbuild.build({
    absWorkingDir: ROOT,
    entryPoints: [entry],
    bundle: true,
    format: "esm",
    platform: "node",
    target: "node20",
    write: false,
    legalComments: "none",
    charset: "utf8",
    logLevel: "silent",
    // The container resolves nothing of Morph's: every import that survives
    // bundling must be a Node builtin, which the check below holds it to.
    packages: "external",
  });
  const source = built.outputFiles[0].text;
  const foreign = [...source.matchAll(/^imports[^;]*?froms+"([^"]+)";/gm)]
    .map((match) => match[1])
    .filter((name) => !name.startsWith("node:"));
  if (foreign.length > 0) {
    throw new Error(
      `generate-route-manifest-runtime: these would not resolve inside a Theme workspace: ${foreign.join(", ")}`,
    );
  }
  return source;
}

const sources = [];
for (const { entry, constant } of ENTRIES) {
  sources.push({ entry, constant, source: await bundle(entry) });
}

const output = `/* eslint-disable */
// GENERATED FILE. DO NOT EDIT BY HAND.
// Produced by scripts/generate-route-manifest-runtime.mjs from ${ENTRIES.map((item) => item.entry).join(" and ")}.
// After changing them or anything they import, run: pnpm generate:route-manifest-runtime
// route-manifest-runtime-freshness.test.ts fails while this file is stale.
${sources
  .map(
    ({ constant, source }) => `// prettier-ignore
export const ${constant}: string = ${JSON.stringify(source)};
`,
  )
  .join("")}`;

if (check) {
  let current = null;
  try {
    current = readFileSync(OUT, "utf8");
  } catch {
    current = null;
  }
  if (current !== output) {
    console.error(
      `${OUT_RELATIVE} is stale: it is not what scripts/generate-route-manifest-runtime.mjs produces from its sources. Run pnpm generate:route-manifest-runtime and commit the result.`,
    );
    process.exit(1);
  }
  console.log(`${OUT_RELATIVE} is current.`);
} else {
  const written = writeFileIfChanged(OUT, output);
  console.log(
    `Bundled the route manifest runtimes (${sources
      .map(({ source }) => `${source.length}`)
      .join(" and ")} characters)${written ? "" : " (unchanged)"}.`,
  );
}
