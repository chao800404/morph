#!/usr/bin/env node
/**
 * Bundles the route manifest's capture runtime into the source set a Theme
 * workspace is laid out from.
 *
 * The capture runs beside `@tanstack/router-generator`, in a container that
 * holds the pinned toolchain and no Morph code, and before Vite exists (it is
 * loaded by Node's module hook and as the build's pre-pass). So it travels
 * with the workspace as one plain JavaScript module, like the preview bridge
 * and the SDK (generate-preview-bridge-sources.mjs,
 * generate-morph-sdk-sources.mjs). One source of truth: the module is
 * `route-manifest-start-capture.ts` and what it imports, as tested, never a
 * second version restated for the container.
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
const ENTRY =
  "src/lib/storefront/theme-framework/route-manifest-start-capture.ts";
const OUT_RELATIVE =
  "src/lib/storefront/theme-framework/route-manifest-runtime.generated.ts";
const OUT = join(ROOT, OUT_RELATIVE);

const check = process.argv.includes("--check");

const requireFromRoot = createRequire(join(ROOT, "package.json"));
const esbuild = createRequire(requireFromRoot.resolve("vite"))("esbuild");

const built = await esbuild.build({
  absWorkingDir: ROOT,
  entryPoints: [ENTRY],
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

const foreign = [...source.matchAll(/^import\s[^;]*?from\s+"([^"]+)";/gm)]
  .map((match) => match[1])
  .filter((name) => !name.startsWith("node:"));
if (foreign.length > 0) {
  throw new Error(
    `generate-route-manifest-runtime: these would not resolve inside a Theme workspace: ${foreign.join(", ")}`,
  );
}

const output = `/* eslint-disable */
// GENERATED FILE. DO NOT EDIT BY HAND.
// Produced by scripts/generate-route-manifest-runtime.mjs from ${ENTRY}.
// After changing it or anything it imports, run: pnpm generate:route-manifest-runtime
// route-manifest-runtime-freshness.test.ts fails while this file is stale.
// prettier-ignore
export const ROUTE_MANIFEST_RUNTIME_SOURCE: string = ${JSON.stringify(source)};
`;

if (check) {
  let current = null;
  try {
    current = readFileSync(OUT, "utf8");
  } catch {
    current = null;
  }
  if (current !== output) {
    console.error(
      `${OUT_RELATIVE} is stale: it is not what scripts/generate-route-manifest-runtime.mjs produces from ${ENTRY}. Run pnpm generate:route-manifest-runtime and commit the result.`,
    );
    process.exit(1);
  }
  console.log(`${OUT_RELATIVE} is current.`);
} else {
  const written = writeFileIfChanged(OUT, output);
  console.log(
    `Bundled the route manifest runtime (${source.length} characters)${written ? "" : " (unchanged)"}.`,
  );
}
