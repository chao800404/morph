// @vitest-environment node
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { build } from "esbuild";
import { expect, it } from "vitest";

const ROOT = join(import.meta.dirname, "../../../..");

// A preview's snapshots start only on the image they were taken on. A source
// file the image mounts without needing it makes every change to that file a
// new image, and every first preview after a deploy a slow one.
it("mounts into the sandbox image exactly the sources its downloader is built from", async () => {
  const { metafile } = await build({
    absWorkingDir: ROOT,
    entryPoints: ["sandbox/acquire/run.mjs"],
    bundle: true,
    platform: "node",
    format: "cjs",
    write: false,
    metafile: true,
    logLevel: "silent",
  });
  const needed = Object.keys(metafile.inputs).filter((path) =>
    path.startsWith("src/"),
  );
  const mounted = [
    ...readFileSync(join(ROOT, "Dockerfile.sandbox"), "utf8").matchAll(
      /--mount=type=bind,source=(src[^,\s]*),target=(\S+)/g,
    ),
  ];
  expect(mounted.map(([, source]) => source).sort()).toEqual(needed.sort());
  for (const [, source, target] of mounted)
    expect(target).toBe(`/tmp/asset-build/${source}`);
});
