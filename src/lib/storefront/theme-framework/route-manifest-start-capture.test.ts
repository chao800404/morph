// @vitest-environment node
/**
 * The Start producer (design-route-manifest.md section 1, correction C1):
 * the generator the router plugin runs, wrapped so each run also records the
 * route manifest, and the build's pre-pass, which runs the same generator on
 * a temporary copy.
 *
 * Both are run here on the real pinned generator. What they write is compared
 * with the PR1 capture (route-manifest-start.test-support.ts), whose result
 * the contract test holds to the route tree the generator emitted.
 */
import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { readRouteManifest, routeManifestInputDigest } from "./route-manifest";
import {
  ROUTE_MANIFEST_RECORD_PATH,
  START_OWN_GENERATOR_PLUGINS,
} from "./route-manifest-container";
import {
  installRouteManifestCapture,
  routeManifestGenerator,
  runStartRoutePrepass,
} from "./route-manifest-start-capture";
import {
  captureStartRouteManifest,
  removeWorkspace,
  START_GENERATOR_PINS,
  START_ROUTER_RUNTIME,
  workspaceBytes,
  workspaceSource,
  writeWorkspace,
} from "./route-manifest-start.test-support";

const PIN = START_GENERATOR_PINS[0]!;

const route = (id: string) =>
  `import { createFileRoute } from "@tanstack/react-router";\nexport const Route = createFileRoute("${id}")({ component: () => null });\n`;
const FILES = {
  "src/routes/__root.tsx": `import { createRootRoute } from "@tanstack/react-router";\nexport const Route = createRootRoute({});\n`,
  "src/routes/index.tsx": route("/"),
  "src/routes/shop.tsx": route("/shop"),
  "src/routes/shop/index.tsx": route("/shop/"),
  "src/routes/products/$handle.tsx": route("/products/$handle"),
  "src/components/card.tsx": "export const Card = () => null;\n",
};

const roots: string[] = [];
function workspace(files: Readonly<Record<string, string>> = FILES): string {
  // The router the probe mounts is the workspace's own, as in a container.
  const root = fs.realpathSync(writeWorkspace(files));
  fs.symlinkSync(
    path.join(process.cwd(), "node_modules"),
    path.join(root, "node_modules"),
    "dir",
  );
  roots.push(root);
  return root;
}
afterEach(() => {
  for (const root of roots.splice(0)) removeWorkspace(root);
});

const record = (root: string) => path.join(root, ROUTE_MANIFEST_RECORD_PATH);
const readRecord = (root: string) =>
  fs.existsSync(record(root)) ? fs.readFileSync(record(root), "utf8") : null;

async function wrapped(
  root: string,
  mode: "build" | "dev",
  inline: Record<string, unknown> = {},
) {
  const generator = await PIN.load();
  const Wrapped = routeManifestGenerator(generator.Generator, {
    generatorVersion: PIN.version,
    mode,
    runtime: START_ROUTER_RUNTIME,
  });
  const config = generator.getConfig(
    {
      routesDirectory: path.join(root, "src/routes"),
      generatedRouteTree: path.join(root, "src/routeTree.gen.ts"),
      target: "react",
      disableLogging: true,
      ...inline,
    },
    root,
  );
  return new Wrapped({ config: config as never, root });
}

/** What Core holds of the same workspace: every file but Morph's and the tree. */
function sourceOf(root: string) {
  return workspaceSource(root).filter(
    (file) =>
      !file.path.startsWith("node_modules") &&
      !file.path.startsWith(".morph/") &&
      !file.path.startsWith(".tanstack/") &&
      file.path !== "src/routeTree.gen.ts",
  );
}

describe("the wrapped generator records the manifest after each run", () => {
  it("writes exactly the manifest the PR1 capture gives for the same workspace", async () => {
    const root = workspace();
    const expected = await captureStartRouteManifest({
      pin: PIN,
      workspaceRoot: root,
      inlineConfig: { target: "react" },
    });
    await (await wrapped(root, "build")).run();
    expect(readRecord(root)).toBe(expected.text);
    // Nothing is left beside it: the record is written whole or not at all.
    expect(fs.readdirSync(path.dirname(record(root)))).toEqual([
      "route-manifest.json",
    ]);
  });

  it("is accepted by Core against the config and digest Core computes itself", async () => {
    const root = workspace();
    await (await wrapped(root, "build")).run();
    const source = sourceOf(root);
    const config = {
      routesDirectory: "src/routes",
      routeFilePrefix: null,
      routeFileIgnorePrefix: "-",
      routeFileIgnorePattern: null,
      routeToken: "route",
      indexToken: "index",
      target: "react" as const,
      customScaffoldingDigest: null,
    };
    const read = readRouteManifest(readRecord(root)!, {
      framework: "tanstack-start",
      generatorVersion: PIN.version,
      config,
      inputDigest: routeManifestInputDigest({
        framework: "tanstack-start",
        generatorVersion: PIN.version,
        config,
        files: source,
      }),
      sourcePaths: new Set(source.map((file) => file.path)),
    });
    expect(read).toMatchObject({ ok: true });
    if (read.ok) {
      expect(read.manifest.pages.map((page) => page.path)).toEqual([
        "/",
        "/products/$handle",
        "/shop",
      ]);
    }
  });

  it("never changes what the generator writes", async () => {
    const plain = workspace();
    const captured = workspace();
    const generator = await PIN.load();
    const config = (root: string) =>
      generator.getConfig(
        {
          routesDirectory: path.join(root, "src/routes"),
          generatedRouteTree: path.join(root, "src/routeTree.gen.ts"),
          target: "react",
          disableLogging: true,
        },
        root,
      );
    await new generator.Generator({
      config: config(plain) as never,
      root: plain,
    }).run();
    await (await wrapped(captured, "build")).run();
    const tree = (root: string) =>
      fs.readFileSync(path.join(root, "src/routeTree.gen.ts"), "utf8");
    expect(tree(captured)).toBe(tree(plain));
    for (const file of Object.keys(FILES)) {
      expect(fs.readFileSync(path.join(captured, file), "utf8"), file).toBe(
        fs.readFileSync(path.join(plain, file), "utf8"),
      );
    }
  });

  it("rethrows the generator's own error after recording it", async () => {
    const root = workspace({
      ...FILES,
      "src/routes/shop.index.tsx": route("/shop/"),
    });
    const instance = await wrapped(root, "build");
    await expect(instance.run()).rejects.toThrow(/Conflicting configuration/);
    const written = JSON.parse(readRecord(root)!) as {
      status: { error: string };
      nodes: unknown[];
    };
    expect(written.status.error).toMatch(/Conflicting configuration/);
    // Named relative to the workspace: the same text wherever it ran.
    expect(written.status.error).not.toContain(root);
    expect(written.nodes).toEqual([]);
  });

  it("accepts the generator plugins Start itself adds, and no other", async () => {
    expect([...START_OWN_GENERATOR_PLUGINS].sort()).toEqual([
      "prerender-routes-plugin",
      "routes-manifest-plugin",
      "start-client-tree-plugin",
    ]);
    const own = workspace();
    await (
      await wrapped(own, "build", {
        plugins: [...START_OWN_GENERATOR_PLUGINS].map((name) => ({ name })),
      })
    ).run();
    expect(readRecord(own)).not.toBeNull();

    const foreign = workspace();
    await (
      await wrapped(foreign, "build", {
        plugins: [{ name: "author-plugin" }],
      })
    ).run();
    expect(readRecord(foreign)).toBeNull();
  });

  it("records nothing for a `__virtual` route config, and drops an older record", async () => {
    const root = workspace();
    await (await wrapped(root, "dev")).run();
    expect(readRecord(root)).not.toBeNull();
    fs.writeFileSync(
      path.join(root, "src/routes/shop/__virtual.ts"),
      "export default [];\n",
    );
    await (await wrapped(root, "dev")).run().catch(() => undefined);
    expect(readRecord(root)).toBeNull();
  });

  it("dev: a later run replaces the record with the routes as they are now", async () => {
    const root = workspace();
    const instance = await wrapped(root, "dev");
    await instance.run();
    const first = readRecord(root)!;
    fs.writeFileSync(path.join(root, "src/routes/about.tsx"), route("/about"));
    await instance.run();
    const second = readRecord(root)!;
    expect(second).not.toBe(first);
    expect(
      (JSON.parse(second) as { pages: { path: string }[] }).pages.map(
        (page) => page.path,
      ),
    ).toContain("/about");
    expect(JSON.parse(second).inputDigest).not.toBe(
      JSON.parse(first).inputDigest,
    );
  });

  it("dev: route files that change while the generator runs leave the older record", async () => {
    const root = workspace();
    const instance = await wrapped(root, "dev");
    await instance.run();
    const first = readRecord(root)!;
    // An empty route file is one the generator fills in itself during the
    // run: the files it crawled are not the files the digest was taken of.
    fs.writeFileSync(path.join(root, "src/routes/filled.tsx"), "");
    await instance.run();
    expect(readRecord(root)).toBe(first);
    // The run its own write triggers sees files that hold still.
    await instance.run();
    expect(readRecord(root)).not.toBe(first);
  });

  it("build: the first record of a build is the one kept", async () => {
    const root = workspace();
    await (await wrapped(root, "build")).run();
    const first = readRecord(root)!;
    fs.writeFileSync(path.join(root, "src/routes/about.tsx"), route("/about"));
    // Start's prerender resolves the config again in the same build.
    await (await wrapped(root, "build")).run();
    expect(readRecord(root)).toBe(first);
  });
});

describe("in-process capture (the local preview's createServer path)", () => {
  it("records only for a workspace that was registered, and stops when it is released", async () => {
    const generator = await PIN.load();
    const capture = installRouteManifestCapture(generator, {
      generatorVersion: PIN.version,
      runtime: START_ROUTER_RUNTIME,
    });
    // Installing twice wraps once.
    expect(
      installRouteManifestCapture(generator, {
        generatorVersion: PIN.version,
        runtime: START_ROUTER_RUNTIME,
      }),
    ).toBe(capture);

    const config = (root: string) =>
      generator.getConfig(
        {
          routesDirectory: path.join(root, "src/routes"),
          generatedRouteTree: path.join(root, "src/routeTree.gen.ts"),
          target: "react",
          disableLogging: true,
        },
        root,
      );
    const watched = workspace();
    const other = workspace();
    capture.watch(watched, "dev");
    // The plugin's own class, constructed as the plugin constructs it.
    await new generator.Generator({
      config: config(watched) as never,
      root: watched,
    }).run();
    await new generator.Generator({
      config: config(other) as never,
      root: other,
    }).run();
    expect(readRecord(watched)).not.toBeNull();
    expect(readRecord(other)).toBeNull();

    capture.unwatch(watched);
    fs.rmSync(record(watched));
    await new generator.Generator({
      config: config(watched) as never,
      root: watched,
    }).run();
    expect(readRecord(watched)).toBeNull();
  });
});

describe("the build pre-pass runs on a temporary copy", () => {
  const prepass = async (root: string, inline: Record<string, unknown> = {}) =>
    runStartRoutePrepass({
      workspaceRoot: root,
      generator: await PIN.load(),
      generatorVersion: PIN.version,
      inlineConfig: { target: "react", ...inline },
      runtime: START_ROUTER_RUNTIME,
    });

  it("leaves the workspace byte-identical", async () => {
    const root = workspace({
      ...FILES,
      // The generator would fill this file in and write a route tree.
      "src/routes/empty.tsx": "",
      "tsr.config.json": JSON.stringify({ routeFileIgnorePrefix: "-" }),
    });
    fs.rmSync(path.join(root, "node_modules"));
    const before = workspaceBytes(root);
    fs.symlinkSync(
      path.join(process.cwd(), "node_modules"),
      path.join(root, "node_modules"),
      "dir",
    );
    await prepass(root);
    fs.rmSync(path.join(root, "node_modules"));
    expect(workspaceBytes(root)).toEqual(before);
  });

  it("gives the bytes the wrapped generator then writes in the Vite build", async () => {
    const root = workspace({ ...FILES, "src/routes/empty.tsx": "" });
    const first = await prepass(root);
    await (await wrapped(root, "build")).run();
    expect(readRecord(root)).toBe(first.text);
  });

  it("refuses a `__virtual` route config before it copies or runs anything", async () => {
    const root = workspace({
      ...FILES,
      "src/routes/__virtual.ts": "throw new Error('executed');\n",
    });
    await expect(prepass(root)).rejects.toMatchObject({
      code: "ROUTE_MANIFEST_VIRTUAL_ROUTES",
    });
  });

  it("keeps the route tree inside the copy, wherever the config points it", async () => {
    const root = workspace();
    const outside = path.join(path.dirname(root), `${path.basename(root)}-out`);
    roots.push(outside);
    for (const generatedRouteTree of [
      path.join(outside, "routeTree.gen.ts"),
      "../" + path.basename(outside) + "/routeTree.gen.ts",
    ]) {
      await prepass(root, { generatedRouteTree });
      expect(fs.existsSync(outside)).toBe(false);
    }
    expect(fs.existsSync(path.join(root, "src/routeTree.gen.ts"))).toBe(false);
  });
});
