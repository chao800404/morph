// @vitest-environment node
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
// The repo's own JSONC reader for wrangler.jsonc; a plain .mjs with no types.
// @ts-expect-error TS7016
import { parseJsonc } from "../../../scripts/theme-runtime-wiring-scan.mjs";
import { checkNormalizedConfig } from "./deploy-config-guard";
import {
  SnapshotRefusal,
  createSnapshot,
  dockerfileSources,
  expectedSnapshotConfig,
  pathsOutsideSnapshot,
} from "./snapshot";

const REPO = process.cwd();
const require = createRequire(import.meta.url);
const { unstable_readConfig } = require("wrangler") as {
  unstable_readConfig: (args: { config: string }, options: { hideWarnings: boolean }) => Record<string, unknown>;
};

const cleanups: string[] = [];
afterEach(() => {
  for (const dir of cleanups.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  cleanups.push(dir);
  return dir;
}

/**
 * A checkout shaped like this repo after `pnpm build`: the real
 * Dockerfile.sandbox and the context files it copies, the real wrangler.jsonc
 * containers, and a dist/server/wrangler.json with the paths the Vite plugin
 * writes (absolute container paths, migrations_dir relative to dist/server).
 */
function realShapeCheckout(): { root: string; artifactPath: string; artifactText: string } {
  const root = tempDir("morph-snapshot-repo-");
  const dockerfile = readFileSync(path.join(REPO, "Dockerfile.sandbox"), "utf8");
  writeFileSync(path.join(root, "Dockerfile.sandbox"), dockerfile);
  for (const source of dockerfileSources(dockerfile)) {
    mkdirSync(path.dirname(path.join(root, source)), { recursive: true });
    cpSync(path.join(REPO, source), path.join(root, source), { recursive: true });
  }
  mkdirSync(path.join(root, "drizzle"), { recursive: true });
  writeFileSync(path.join(root, "drizzle", "0001_init.sql"), "select 1;\n");
  mkdirSync(path.join(root, "dist", "server"), { recursive: true });
  mkdirSync(path.join(root, "dist", "client"), { recursive: true });
  writeFileSync(path.join(root, "dist", "server", "index.js"), "export default { fetch() { return new Response('ok'); } };\n");
  writeFileSync(path.join(root, "dist", "client", "index.html"), "<p>ok</p>\n");
  // A file in the checkout the snapshot must not take.
  writeFileSync(path.join(root, "README.md"), "not a deploy input\n");

  const source = parseJsonc(readFileSync(path.join(REPO, "wrangler.jsonc"), "utf8")).value;
  const artifact = {
    name: "morph-test",
    main: "index.js",
    compatibility_date: source.compatibility_date,
    compatibility_flags: source.compatibility_flags,
    workers_dev: false,
    preview_urls: false,
    assets: { binding: "ASSETS", directory: "../client" },
    d1_databases: [{ binding: "DATABASE", database_name: "db", database_id: "2f492a71-a681-4c5d-adfa-a3429f3f4e59", migrations_dir: "../../drizzle" }],
    durable_objects: source.durable_objects,
    migrations: source.migrations,
    // A named image keeps a path relative to dist/server; the plugin makes only `image` absolute.
    containers: (source.containers as Array<Record<string, unknown>>).map((container) =>
      container.images
        ? { ...container, images: { sandbox: { dockerfile: "../../Dockerfile.sandbox" } } }
        : { ...container, image: path.join(root, String(container.image)), image_build_context: root },
    ),
  };
  const artifactPath = path.join(root, "dist", "server", "wrangler.json");
  const artifactText = JSON.stringify(artifact);
  writeFileSync(artifactPath, artifactText);
  return { root, artifactPath, artifactText };
}

describe("the deploy snapshot holds every path the built config references", () => {
  it("on the real wrangler.jsonc shape: Wrangler's reader resolves every container image, context and migrations dir inside the snapshot", () => {
    const { root, artifactPath, artifactText } = realShapeCheckout();
    const snapshot = createSnapshot({ root, artifactPath, artifactText, parent: tempDir("morph-snapshot-parent-") });

    // The real Dockerfile's context files are in the snapshot, the decoy is not.
    expect(existsSync(path.join(snapshot.dir, "Dockerfile.sandbox"))).toBe(true);
    for (const source of dockerfileSources(readFileSync(path.join(REPO, "Dockerfile.sandbox"), "utf8"))) {
      expect(existsSync(path.join(snapshot.dir, source)), source).toBe(true);
    }
    expect(existsSync(path.join(snapshot.dir, "README.md"))).toBe(false);
    expect(existsSync(path.join(snapshot.dir, "drizzle", "0001_init.sql"))).toBe(true);

    // The config differs from the checked artifact only by the moved container paths.
    expect(snapshot.configText).toBe(expectedSnapshotConfig(artifactText, root, artifactPath, snapshot.dir));

    const seen = unstable_readConfig({ config: snapshot.configPath }, { hideWarnings: true });
    const containers = seen.containers as Array<{ class_name: string; image?: string; images?: Record<string, { dockerfile: string }> }>;
    expect(containers.map((container) => container.class_name)).toEqual([
      "Sandbox",
      "PreviewSandbox",
      "PreviewContainer",
      "BuildPreviewSandbox",
      "BuildContainer",
      "BuildPreviewContainer",
    ]);
    for (const container of containers) {
      const dockerfile = container.image ?? container.images!.sandbox!.dockerfile;
      expect(path.resolve(path.dirname(snapshot.configPath), dockerfile).startsWith(`${snapshot.dir}${path.sep}`)).toBe(true);
    }
    expect(pathsOutsideSnapshot(seen, snapshot.dir, snapshot.configPath)).toEqual([]);
    expect(
      checkNormalizedConfig(seen, {
        accountId: "0123456789abcdef0123456789abcdef",
        workerName: "morph-test",
        environment: "production",
        d1Databases: { DATABASE: "2f492a71-a681-4c5d-adfa-a3429f3f4e59" },
        kvNamespaces: {},
        r2Buckets: {},
      }),
    ).toEqual([]);
  });

  it("finds a container that still points at the checkout", () => {
    const { root, artifactPath, artifactText } = realShapeCheckout();
    const snapshot = createSnapshot({ root, artifactPath, artifactText, parent: tempDir("morph-snapshot-parent-") });
    // What the config would look like had the copy not moved the container paths.
    writeFileSync(snapshot.configPath, artifactText);
    const seen = unstable_readConfig({ config: snapshot.configPath }, { hideWarnings: true });
    expect(pathsOutsideSnapshot(seen, snapshot.dir, snapshot.configPath).some((p) => p.startsWith("containers[0].image"))).toBe(true);
  });

  it("finds a named image that points at the checkout, its Dockerfile and its context", () => {
    const { root, artifactPath, artifactText } = realShapeCheckout();
    const snapshot = createSnapshot({ root, artifactPath, artifactText, parent: tempDir("morph-snapshot-parent-") });
    const named = { dockerfile: path.join(root, "Dockerfile.sandbox"), build_context: root };
    const seen = { containers: [{ class_name: "X", images: { sandbox: named } }] };
    expect(pathsOutsideSnapshot(seen, snapshot.dir, snapshot.configPath).map((p) => p.split(" ")[0])).toEqual([
      "containers[0].images.sandbox.dockerfile",
      "containers[0].images.sandbox.build_context",
    ]);
  });

  it("copies what a named image's Dockerfile needs when no other container uses it", () => {
    const { root, artifactPath, artifactText } = realShapeCheckout();
    const config = JSON.parse(artifactText);
    config.containers = config.containers.filter((container: { images?: unknown }) => container.images);
    const snapshot = createSnapshot({ root, artifactPath, artifactText: JSON.stringify(config), parent: tempDir("morph-snapshot-parent-") });
    for (const file of ["Dockerfile.sandbox", ...dockerfileSources(readFileSync(path.join(REPO, "Dockerfile.sandbox"), "utf8"))]) {
      expect(existsSync(path.join(snapshot.dir, file)), file).toBe(true);
    }
  });

  it.each([
    ["a wildcard COPY source", "FROM x\nCOPY sandbox/*.json /opt/\n", /wildcard/],
    ["a remote ADD", "FROM x\nADD https://example.com/a.tgz /opt/\n", /remote URL/],
    ["a source outside the context", "FROM x\nCOPY ../secret /opt/\n", /outside the build context/],
    ["a bind mount of the whole context", "FROM x\nRUN --mount=type=bind,target=/ctx true\n", /whole build context/],
    ["a bind mount outside the context", "FROM x\nRUN --mount=type=bind,source=../secret,target=/s true\n", /outside the build context/],
    ["a bind mount of a variable", "FROM x\nRUN --mount=type=bind,source=$DIR,target=/s true\n", /cannot parse/],
    ["a quoted bind mount", "FROM x\nRUN --mount=type=bind,\"source=a,b\",target=/s true\n", /cannot parse/],
  ])("refuses %s", (_label, dockerfile, message) => {
    expect(() => dockerfileSources(dockerfile)).toThrow(message);
  });

  it.each([
    ["a comment between continued lines", "RUN --mount=src=a,target=/a \\\n    # build inputs\n    --mount=src=b,target=/b cat\n", ["a", "b"]],
    ["a blank line and spaces after the backslash", "RUN --mount=src=a,target=/a \\  \n\n    --mount=source=b,target=/b cat\n", ["a", "b"]],
    ["a comment that ends in a backslash", "# note \\\nCOPY a b\n", ["a"]],
    ["a comment inside a continued COPY", "COPY a \\\n  # and b\n  b /x/\n", ["a", "b"]],
    ["a cache mount at a variable target", "RUN --mount=type=cache,target=${CACHE_DIR} cat\n", []],
    ["a stage mount at a variable target", "RUN --mount=from=build,source=/o,target=$O cat\n", []],
    ["a bind mount at a variable target", "RUN --mount=source=a,target=$OUT cat\n", ["a"]],
    ["a directory whose name starts with two dots", "RUN --mount=source=..icons,target=/a cat\nCOPY ./..icons/x /y\n", ["..icons", "..icons/x"]],
  ])("reads %s", (_, body, expected) => {
    expect(dockerfileSources(`FROM x\n${body}`)).toEqual(expected);
  });

  it.each([
    ["a mount type it cannot read", "RUN --mount=type=$T,source=a,target=/a cat\n", /cannot parse/],
    ["a quoted type beside a plain one", 'RUN --mount=type=cache,"type=bind",source=a,target=/a cat\n', /cannot parse/],
    ["an empty from", "RUN --mount=from=,source=../a,target=/a cat\n", /outside the build context/],
    ["the parent itself", "RUN --mount=source=..,target=/a cat\n", /outside the build context/],
    ["another escape character", "# escape=`\nFROM x\nCOPY a b\n", /escape/],
  ])("refuses %s", (_, body, message) => {
    expect(() => dockerfileSources(body)).toThrow(message);
  });

  it("takes what RUN bind mounts read from the context", () => {
    expect(
      dockerfileSources(
        "FROM a AS build\nRUN --mount=type=bind,source=src,target=/b/src \\\n    --mount=type=bind,src=tsconfig.json,target=/b/tsconfig.json \\\n    --mount=source=./sandbox/acquire,target=/in \\\n    --network=none npm ci --mount=type=bind,source=not-a-flag\n",
      ),
    ).toEqual(["src", "tsconfig.json", "sandbox/acquire"]);
    expect(
      dockerfileSources(
        "FROM a\nRUN --mount=type=cache,target=/c --mount=type=secret,id=x --mount=type=tmpfs,target=/t --mount=type=bind,from=build,source=/out,target=/o true\nRUN echo ok\n",
      ),
    ).toEqual([]);
  });

  it("refuses a linked file that leads out of the checkout, and follows one inside", () => {
    const { root, artifactPath, artifactText } = realShapeCheckout();
    const outside = path.join(tempDir("morph-snapshot-outside-"), "secret");
    writeFileSync(outside, "not the checkout's");
    const linked = dockerfileSources(readFileSync(path.join(root, "Dockerfile.sandbox"), "utf8")).find(
      (source) => statSync(path.join(root, source)).isDirectory(),
    )!;
    symlinkSync(path.join(root, "README.md"), path.join(root, linked, "inside-link"));
    expect(() => createSnapshot({ root, artifactPath, artifactText, parent: tempDir("morph-snapshot-parent-") })).not.toThrow();
    symlinkSync(outside, path.join(root, linked, "outside-link"));
    expect(() => createSnapshot({ root, artifactPath, artifactText, parent: tempDir("morph-snapshot-parent-") })).toThrow(SnapshotRefusal);
  });

  it("the real image's downloader sources reach the snapshot", () => {
    const { root, artifactPath, artifactText } = realShapeCheckout();
    const snapshot = createSnapshot({ root, artifactPath, artifactText, parent: tempDir("morph-snapshot-parent-") });
    for (const file of ["tsconfig.json", "sandbox/acquire/run.mjs", "src/lib/storefront/external-assets/external-asset-acquire.ts"]) {
      expect(existsSync(path.join(snapshot.dir, file)), file).toBe(true);
    }
  });

  it("skips COPY --from, which reads another stage, and joins continued lines", () => {
    expect(
      dockerfileSources("FROM a AS build\nCOPY --from=build /out /out\nCOPY --chown=1000 sandbox/a.json \\\n  sandbox/b.json /opt/\n"),
    ).toEqual(["sandbox/a.json", "sandbox/b.json"]);
  });

  it.each([
    ["a container image outside the checkout", (a: Record<string, unknown>) => ({ ...a, containers: [{ class_name: "X", image: "/etc/Dockerfile", image_build_context: "/etc" }] })],
    ["a named image outside the checkout", (a: Record<string, unknown>) => ({ ...a, containers: [{ class_name: "X", images: { sandbox: { dockerfile: "/etc/Dockerfile" } } }] })],
    ["a migrations_dir outside the checkout", (a: Record<string, unknown>) => ({ ...a, d1_databases: [{ binding: "DATABASE", database_id: "x", migrations_dir: "../../../outside" }] })],
    ["an assets directory outside dist", (a: Record<string, unknown>) => ({ ...a, assets: { directory: "../../public" } })],
  ])("refuses %s", (_label, change) => {
    const { root, artifactPath, artifactText } = realShapeCheckout();
    const text = JSON.stringify(change(JSON.parse(artifactText)));
    expect(() => createSnapshot({ root, artifactPath, artifactText: text, parent: tempDir("morph-snapshot-parent-") })).toThrow(SnapshotRefusal);
  });
});
