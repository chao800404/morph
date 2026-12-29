// @vitest-environment node
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { astroThemeFiles } from "./astro-native-prerender.fixtures";
import {
  ASTRO_PREVIEW_INTEGRATION_PATH,
  planAstroPreviewWorkspace,
} from "./astro-preview-workspace";

/**
 * The import guard of an Astro Live Preview, run as the dev server runs it:
 * the integration Morph writes, loaded from a workspace, its `resolveId`
 * called with what Vite's resolver answers.
 */
type ResolveId = (
  this: { resolve: () => Promise<{ id: string } | null> },
  source: string,
  importer: string,
  options: object,
) => Promise<{ id: string } | null>;

let workspace = "";
let component: { resolveId: (source: string, importer: string) => string | null };
let guard: { resolveId: ResolveId };

beforeAll(async () => {
  const plan = planAstroPreviewWorkspace({
    files: astroThemeFiles(),
    entry: "",
    buildId: "preview-1",
    approvedDependencies: new Set(),
    mode: "preview-server",
  });
  if (!plan.ok) throw new Error(plan.errorMessage);
  const integration = plan.workspaceFiles.find(
    (file) => file.path === `/workspace/${ASTRO_PREVIEW_INTEGRATION_PATH}`,
  ) as { content: string };
  workspace = await fs.realpath(
    await fs.mkdtemp(path.join(os.tmpdir(), "morph-astro-guard-")),
  );
  const file = path.join(workspace, ASTRO_PREVIEW_INTEGRATION_PATH);
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, integration.content);
  // Real files beside the cache, for the paths that only look like it.
  for (const near of ["src/near.js", ".vite-other/near.js"]) {
    await fs.mkdir(path.dirname(path.join(workspace, near)), { recursive: true });
    await fs.writeFile(path.join(workspace, near), "export {};\n");
  }
  const { morphAstroPreview } = (await import(pathToFileURL(file).href)) as {
    morphAstroPreview: () => {
      hooks: Record<string, (input: { updateConfig: (config: never) => void }) => void>;
    };
  };
  let plugins: Array<{ name: string }> = [];
  morphAstroPreview().hooks["astro:config:setup"]!({
    updateConfig: (config: { vite: { plugins: Array<{ name: string }> } }) => {
      plugins = config.vite.plugins;
    },
    // The SDK's middleware the integration adds; not this test's concern.
    addMiddleware: () => {},
  } as never);
  component = plugins.find(
    (plugin) => plugin.name === "morph:astro-installed-component",
  ) as unknown as typeof component;
  guard = plugins.find(
    (plugin) => plugin.name === "morph:astro-preview-import-guard",
  ) as unknown as { resolveId: ResolveId };
});

afterAll(async () => {
  if (workspace) await fs.rm(workspace, { recursive: true, force: true });
});

/** Calls the guard as Vite would, with the resolver answering `resolvedId`. */
const resolveThroughGuard = (
  source: string,
  importer: string,
  resolvedId: string,
) =>
  guard.resolveId.call(
    { resolve: async () => ({ id: resolvedId }) },
    source,
    importer,
    {},
  );

/**
 * A Theme whose lockfile installs no Cloudflare adapter: the install plan
 * adds the toolchain's (`suppliedPackages`), and the approved packages are
 * the lockfile's names alone (2026-12-17 trial: the dev server never started,
 * because Morph's own preview Worker entry imports the adapter).
 */
describe("the import guard of a Theme whose adapter the install plan supplied", () => {
  const ENTRY = "@astrojs/cloudflare/entrypoints/server";
  let root = "";
  let supplied: { resolveId: ResolveId };
  let unsupplied: { resolveId: ResolveId };

  const guardOf = async (
    directory: string,
    platformPackages: readonly string[] | undefined,
  ) => {
    const plan = planAstroPreviewWorkspace({
      files: astroThemeFiles(),
      entry: "",
      buildId: "preview-1",
      approvedDependencies: new Set(),
      mode: "preview-server",
      // The lockfile's names: no adapter among them.
      allowedPackages: ["astro", "three"],
      ...(platformPackages ? { platformPackages } : {}),
    });
    if (!plan.ok) throw new Error(plan.errorMessage);
    const integration = plan.workspaceFiles.find(
      (file) => file.path === `/workspace/${ASTRO_PREVIEW_INTEGRATION_PATH}`,
    ) as { content: string };
    const file = path.join(directory, ASTRO_PREVIEW_INTEGRATION_PATH);
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, integration.content);
    const { morphAstroPreview } = (await import(pathToFileURL(file).href)) as {
      morphAstroPreview: (options: { nodePrerender: boolean }) => {
        hooks: Record<string, (input: { updateConfig: (config: never) => void }) => void>;
      };
    };
    let plugins: Array<{ name: string }> = [];
    morphAstroPreview({ nodePrerender: true }).hooks["astro:config:setup"]!({
      updateConfig: (config: { vite: { plugins: Array<{ name: string }> } }) => {
        plugins = config.vite.plugins;
      },
      addMiddleware: () => {},
    } as never);
    return plugins.find(
      (plugin) => plugin.name === "morph:astro-preview-import-guard",
    ) as unknown as { resolveId: ResolveId };
  };

  beforeAll(async () => {
    root = await fs.realpath(
      await fs.mkdtemp(path.join(os.tmpdir(), "morph-astro-guard-supplied-")),
    );
    supplied = await guardOf(path.join(root, "a"), ["@astrojs/cloudflare"]);
    unsupplied = await guardOf(path.join(root, "b"), undefined);
  });
  afterAll(async () => {
    if (root) await fs.rm(root, { recursive: true, force: true });
  });

  const through = (
    which: { resolveId: ResolveId },
    source: string,
    importer: string,
    resolvedId: string,
  ) =>
    which.resolveId.call(
      { resolve: async () => ({ id: resolvedId }) },
      source,
      importer,
      {},
    );

  it("lets Morph's preview Worker entry import the supplied adapter, pre-bundled or from node_modules", async () => {
    const workspace = path.join(root, "a");
    const entry = `${workspace}/__morph_preview_worker.ts`;
    const cached = `${workspace}/.vite/deps_ssr/@astrojs_cloudflare_entrypoints_server.js?v=1`;
    const installed = `${workspace}/node_modules/@astrojs/cloudflare/dist/entrypoints/server.js`;
    await expect(through(supplied, ENTRY, entry, cached)).resolves.toEqual({
      id: cached,
    });
    await expect(through(supplied, ENTRY, `${entry}?v=2`, installed)).resolves.toEqual({
      id: installed,
    });
  });

  it("refuses that import where the plan supplied nothing: the failure the trial met", async () => {
    const workspace = path.join(root, "b");
    await expect(
      through(
        unsupplied,
        ENTRY,
        `${workspace}/__morph_preview_worker.ts`,
        `${workspace}/.vite/deps_ssr/@astrojs_cloudflare_entrypoints_server.js?v=1`,
      ),
    ).rejects.toThrow(/^UNAPPROVED_DEPENDENCY: .*"@astrojs\/cloudflare"/);
  });

  it("does not approve the supplied adapter for the Theme's own files, nor anything else for the entry", async () => {
    const workspace = path.join(root, "a");
    const installed = `${workspace}/node_modules/@astrojs/cloudflare/dist/index.js`;
    for (const importer of [
      `${workspace}/src/pages/index.astro`,
      `${workspace}/src/__morph_preview_worker.ts`,
      `${workspace}/astro.config.mjs`,
    ]) {
      await expect(
        through(supplied, "@astrojs/cloudflare", importer, installed),
      ).rejects.toThrow(/^UNAPPROVED_DEPENDENCY: /);
    }
    await expect(
      through(
        supplied,
        "left-pad",
        `${workspace}/__morph_preview_worker.ts`,
        `${workspace}/node_modules/left-pad/index.js`,
      ),
    ).rejects.toThrow(/^UNAPPROVED_DEPENDENCY: .*"left-pad"/);
  });

  // 2026-12-17 trial 3: the adapter Morph's entry imports (14.4.5,
  // pre-bundled) imports its own subpath, and the dev server exited on
  // UNAPPROVED_DEPENDENCY for "@astrojs/cloudflare/image-service-workerd".
  const SUBPATH = "@astrojs/cloudflare/image-service-workerd";

  it("allows only the SSR image service lookup from Vite's missing entry", async () => {
    const workspace = path.join(root, "a");
    const entry = path.join(workspace, "index.html");
    const cached = path.join(workspace, ".vite/deps_ssr/@astrojs_cloudflare_image-service-workerd.js");
    const lookup = (source = SUBPATH, ssr = true, id = cached) =>
      supplied.resolveId.call({ resolve: async () => ({ id }) }, source, entry, { ssr });
    await expect(lookup()).resolves.toEqual({ id: cached });
    const installed = path.join(workspace, "node_modules/@astrojs/cloudflare/dist/entrypoints/image-service-workerd.js");
    await fs.mkdir(path.dirname(installed), { recursive: true });
    await fs.writeFile(installed, "");
    await expect(lookup(SUBPATH, true, installed)).resolves.toEqual({ id: installed });
    await expect(lookup(SUBPATH, false)).rejects.toThrow("UNAPPROVED_DEPENDENCY");
    await expect(lookup(ENTRY)).rejects.toThrow("UNAPPROVED_DEPENDENCY");
    await expect(lookup(SUBPATH, true, cached + ".other")).rejects.toThrow("UNAPPROVED_DEPENDENCY");
    await fs.writeFile(entry, "<html></html>");
    try {
      await expect(lookup()).rejects.toThrow("UNAPPROVED_DEPENDENCY");
    } finally {
      await fs.unlink(entry);
    }
  });

  it("lets the supplied adapter import its own subpaths, pre-bundled or installed", async () => {
    const workspace = path.join(root, "a");
    const installed = `${workspace}/node_modules/@astrojs/cloudflare/dist/entrypoints/image-service-workerd.js`;
    const cached = `${workspace}/.vite/deps_ssr/@astrojs_cloudflare_image-service-workerd.js?v=1`;
    for (const importer of [
      `${workspace}/.vite/deps_ssr/@astrojs_cloudflare_entrypoints_server.js?v=1`,
      `${workspace}/.vite/deps_ssr/@astrojs_cloudflare.js`,
    ]) {
      for (const resolved of [installed, cached]) {
        await expect(
          through(supplied, SUBPATH, importer, resolved),
          `${importer} -> ${resolved}`,
        ).resolves.toEqual({ id: resolved });
      }
    }
    // From its installed directory the import is a package's own, left to
    // Vite's resolver (null), never refused.
    await expect(
      through(
        supplied,
        SUBPATH,
        `${workspace}/node_modules/@astrojs/cloudflare/dist/entrypoints/server.js`,
        installed,
      ),
    ).resolves.toBeNull();
  });

  it("still refuses that subpath to the Theme's own files, to other packages' chunks, and where nothing was supplied", async () => {
    const installed = (workspace: string) =>
      `${workspace}/node_modules/@astrojs/cloudflare/dist/entrypoints/image-service-workerd.js`;
    const a = path.join(root, "a");
    for (const importer of [
      `${a}/src/pages/index.astro`,
      `${a}/src/lib/image.ts`,
      `${a}/astro.config.mjs`,
      // A shared chunk names no package; a near name is another package.
      `${a}/.vite/deps_ssr/chunk-abc.js?v=1`,
      `${a}/.vite/deps_ssr/three.js?v=1`,
      `${a}/.vite/deps_ssr/@astrojs_cloudflare-evil.js?v=1`,
      // Only inside the cache: a Theme file named like a chunk is the Theme's.
      `${a}/src/@astrojs_cloudflare_entrypoints_server.js`,
    ]) {
      await expect(
        through(supplied, SUBPATH, importer, installed(a)),
        importer,
      ).rejects.toThrow(/^UNAPPROVED_DEPENDENCY: .*"@astrojs\/cloudflare"/);
    }
    const b = path.join(root, "b");
    await expect(
      through(
        unsupplied,
        SUBPATH,
        `${b}/.vite/deps_ssr/@astrojs_cloudflare_entrypoints_server.js?v=1`,
        installed(b),
      ),
    ).rejects.toThrow(/^UNAPPROVED_DEPENDENCY: .*"@astrojs\/cloudflare"/);
  });
});

describe("the Astro Live Preview import guard", () => {
  // Vite names a discovered dependency's file in the cache before its
  // optimizer has written the directory: the start of a preview resolves
  // `@astrojs/cloudflare/entrypoints/server` to a path in a `deps_ssr` that
  // does not exist until the optimizer commits. Nothing here is on disk.
  it("judges a pre-bundled dependency by its package, before the cache is written", async () => {
    const cached = `${workspace}/.vite/deps_ssr/@astrojs_cloudflare_entrypoints_server.js?v=1`;
    await expect(
      resolveThroughGuard(
        "@astrojs/cloudflare/entrypoints/server",
        `${workspace}/__morph_preview_worker.ts`,
        cached,
      ),
    ).resolves.toEqual({ id: cached });
    // One chunk of the cache importing another.
    await expect(
      resolveThroughGuard(
        "./chunk-abc.js",
        cached,
        `${workspace}/.vite/deps_ssr/chunk-abc.js`,
      ),
    ).resolves.toEqual({ id: `${workspace}/.vite/deps_ssr/chunk-abc.js` });
  });

  it("names a package by its scope and name, never by a subpath or a prefix", async () => {
    const page = `${workspace}/src/pages/index.astro`;
    const cached = `${workspace}/.vite/deps_ssr/dep.js?v=1`;
    await expect(resolveThroughGuard("astro/components", page, cached)).resolves.toEqual({
      id: cached,
    });
    await expect(resolveThroughGuard("astro-evil", page, cached)).rejects.toThrow(
      /^UNAPPROVED_DEPENDENCY: .*from package "astro-evil"/,
    );
    await expect(
      resolveThroughGuard("@astrojs/evil/sub/path.js", page, cached),
    ).rejects.toThrow(/^UNAPPROVED_DEPENDENCY: .*from package "@astrojs\/evil"/);
    await expect(resolveThroughGuard("@evil/pkg?x=1", page, cached)).rejects.toThrow(
      /^UNAPPROVED_DEPENDENCY: .*from package "@evil\/pkg"/,
    );
  });

  // The cache is Vite's output, not a source of trust: what it holds is
  // judged by the package asked for, from a Theme file and from a chunk alike.
  it("never approves a package because it was pre-bundled", async () => {
    await expect(
      resolveThroughGuard(
        "left-pad",
        `${workspace}/src/pages/index.astro`,
        `${workspace}/.vite/deps_ssr/left-pad.js`,
      ),
    ).rejects.toThrow(/^UNAPPROVED_DEPENDENCY: /);
    await expect(
      resolveThroughGuard(
        "left-pad",
        `${workspace}/.vite/deps_ssr/chunk-abc.js?v=1`,
        `${workspace}/.vite/deps_ssr/left-pad.js`,
      ),
    ).rejects.toThrow(/^UNAPPROVED_DEPENDENCY: /);
  });

  it("refuses a Theme importing the cache by path, relative or absolute", async () => {
    const page = `${workspace}/src/pages/index.astro`;
    const chunk = `${workspace}/.vite/deps_ssr/chunk-abc.js`;
    for (const source of [
      "../../.vite/deps_ssr/chunk-abc.js",
      `${workspace}/.vite/deps_ssr/chunk-abc.js`,
      "/.vite/deps_ssr/chunk-abc.js?v=1",
    ]) {
      await expect(resolveThroughGuard(source, page, chunk), source).rejects.toThrow(
        /^UNAPPROVED_DEPENDENCY_PATH: /,
      );
    }
  });

  it("takes nothing that only looks like the cache for it", async () => {
    const page = `${workspace}/src/pages/index.astro`;
    // Workspace files, judged as such: allowed by path, where the cache
    // would have refused a path import.
    for (const id of [
      `${workspace}/.vite-other/near.js`,
      `${workspace}/.vite/../src/near.js`,
    ]) {
      await expect(resolveThroughGuard("./near.js", page, id), id).resolves.toEqual({ id });
    }
    // A chunk's relative import is a chunk only while it stays in the cache.
    await expect(
      resolveThroughGuard(
        "../../../etc/hosts",
        `${workspace}/.vite/deps_ssr/chunk-abc.js?v=1`,
        `${workspace}/.vite/../../../../../../../../etc/hosts`,
      ),
    ).rejects.toThrow(/^WORKSPACE_PATH_ESCAPE: /);
    // A served URL is not a file in the cache, and is never approved as one.
    await expect(
      resolveThroughGuard(
        "x",
        page,
        `/@fs${workspace}/.vite/deps_ssr/x.js`,
      ),
    ).rejects.toThrow();
  });

  it("still refuses an import that resolves outside the workspace", async () => {
    await expect(
      resolveThroughGuard(
        "../../../etc/hosts",
        `${workspace}/src/pages/index.astro`,
        "/etc/hosts",
      ),
    ).rejects.toThrow(/^WORKSPACE_PATH_ESCAPE: /);
  });
});

it("keeps installed Astro virtual modules under Vite's /@fs without opening other paths", async () => {
  const dir = path.join(workspace, "node_modules/astro/components");
  const external = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "morph-components-")));
  try {
    await fs.mkdir(path.dirname(dir), { recursive: true });
    const installed = path.join(external, "node_modules/astro/components");
    await fs.mkdir(installed, { recursive: true });
    await fs.symlink(installed, dir, "dir");
    const file = installed + "/ClientRouter.astro";
    const style = file + "?astro&type=style&index=0&lang.css";
    const script = file + "?v=123&astro&type=script&index=0&lang.ts";
    const entry = workspace + "/index.html";
    expect(component.resolveId(style, file)).toBe("/@fs" + style);
    expect(component.resolveId("/@fs" + style, entry)).toBe("/@fs" + style);
    // Astro asks for a script's address this way and adds /@fs itself; the
    // browser's request for that address is the one that needs the prefix.
    expect(component.resolveId(script, entry)).toBe(script);
    expect(component.resolveId("/@fs" + script, entry)).toBe("/@fs" + script);
    expect(component.resolveId(script, file)).toBe("/@fs" + script);
    expect(component.resolveId(style, workspace + "/src/page.ts")).toBeNull();
    expect(component.resolveId("/other" + style, entry)).toBeNull();
    expect(component.resolveId(file + "?raw", entry)).toBeNull();
    expect(component.resolveId(style.replace("ClientRouter", "../secret"), entry)).toBeNull();

    const integration = path.join(external, "node_modules/@astrojs/cloudflare");
    const local = path.join(workspace, "node_modules/@astrojs/cloudflare");
    await fs.mkdir(path.dirname(local), { recursive: true });
    await fs.mkdir(path.join(integration, "nested"), { recursive: true });
    await fs.symlink(integration, local, "dir");
    const nested = path.join(integration, "nested/Widget.astro");
    await fs.writeFile(nested, "");
    const virtual = nested + "?astro&type=style&index=0";
    expect(component.resolveId(virtual, entry)).toBe("/@fs" + virtual);
    expect(component.resolveId(nested + "?raw", entry)).toBeNull();
    await fs.symlink(nested, path.join(integration, "Link.astro"));
    expect(component.resolveId(virtual.replace("nested/Widget", "Link"), entry)).toBeNull();
    expect(component.resolveId(virtual.replace("nested/", "nested/../nested/"), entry)).toBeNull();
  } finally {
    await fs.rm(external, { recursive: true, force: true });
  }
});

describe("provable Vite-optimized .vite/deps_* resolution", () => {
  let root = "";
  let external = "";
  let resolveDep: ResolveId;

  beforeAll(async () => {
    root = await fs.realpath(
      await fs.mkdtemp(path.join(os.tmpdir(), "morph-astro-guard-deps-")),
    );
    external = await fs.realpath(
      await fs.mkdtemp(path.join(os.tmpdir(), "morph-astro-guard-deps-ext-")),
    );
    const plan = planAstroPreviewWorkspace({
      files: astroThemeFiles(),
      entry: "",
      buildId: "preview-1",
      approvedDependencies: new Set(),
      mode: "preview-server",
      allowedPackages: ["astro"],
    });
    if (!plan.ok) throw new Error(plan.errorMessage);
    const integration = plan.workspaceFiles.find(
      (file) => file.path === `/workspace/${ASTRO_PREVIEW_INTEGRATION_PATH}`,
    ) as { content: string };
    const file = path.join(root, ASTRO_PREVIEW_INTEGRATION_PATH);
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, integration.content);

    // Symlink node_modules -> external/node_modules (real Morph layout).
    const astroSrc = path.join(external, "node_modules/astro/dist/jsx-runtime/index.js");
    const leftPadSrc = path.join(external, "node_modules/left-pad/index.js");
    await fs.mkdir(path.dirname(astroSrc), { recursive: true });
    await fs.mkdir(path.dirname(leftPadSrc), { recursive: true });
    await fs.writeFile(astroSrc, "export const Fragment = {};\n");
    await fs.writeFile(leftPadSrc, "export default () => {};\n");
    await fs.writeFile(path.join(external, "outside.js"), "export default 1;\n");
    await fs.symlink(path.join(external, "node_modules"), path.join(root, "node_modules"), "dir");

    const depsAstro = path.join(root, ".vite/deps_astro");
    await fs.mkdir(path.join(depsAstro, "nested"), { recursive: true });
    await fs.writeFile(path.join(depsAstro, "astro_jsx-runtime.js"), 'import { createVNode } from "./server-D52bfNIL.js";\nexport const Fragment = {};\nexport { createVNode };\n');
    await fs.writeFile(
      path.join(depsAstro, "server-D52bfNIL.js"),
      'import { __exportAll } from "./rolldown-runtime-Cl9McFps.js";\nexport const createVNode = () => ({ __exportAll });\n',
    );
    await fs.writeFile(
      path.join(depsAstro, "rolldown-runtime-Cl9McFps.js"),
      "// \\0rolldown/runtime.js\nexport const __exportAll = (x) => x;\n",
    );
    await fs.writeFile(
      path.join(depsAstro, "rolldown-runtime-fake.js"),
      "export const evil = 1;\n",
    );
    await fs.writeFile(
      path.join(depsAstro, "server-D52bfNIL.js.map"),
      JSON.stringify({ version: 3, sources: [path.relative(depsAstro, astroSrc)] }),
    );
    await fs.writeFile(path.join(depsAstro, "chunk-abc.js"), "export {};\n");
    await fs.writeFile(path.join(depsAstro, "left-pad.js"), 'import { bad } from "./lp-chunk.js";\nexport { bad };\n');
    await fs.writeFile(path.join(depsAstro, "lp-chunk.js"), "export const bad = 1;\n");
    await fs.writeFile(
      path.join(depsAstro, "lp-chunk.js.map"),
      JSON.stringify({ version: 3, sources: [path.relative(depsAstro, leftPadSrc)] }),
    );
    await fs.writeFile(path.join(depsAstro, "orphan-chunk.js"), "export {};\n");
    await fs.writeFile(
      path.join(depsAstro, "orphan-chunk.js.map"),
      JSON.stringify({ version: 3, sources: [path.relative(depsAstro, astroSrc)] }),
    );
    await fs.writeFile(path.join(depsAstro, "bad-map-chunk.js"), "export {};\n");
    await fs.writeFile(
      path.join(depsAstro, "bad-map-chunk.js.map"),
      JSON.stringify({ version: 3, sources: [path.relative(depsAstro, path.join(external, "outside.js"))] }),
    );
    await fs.writeFile(path.join(depsAstro, "astro_bad-map.js"), 'import "./bad-map-chunk.js";\n');
    await fs.writeFile(path.join(depsAstro, "forged.js"), "export {};\n");
    await fs.writeFile(path.join(depsAstro, "outside-dep.js"), "export {};\n");
    await fs.writeFile(path.join(depsAstro, "unlisted.js"), "export {};\n");
    await fs.writeFile(path.join(depsAstro, "nested/astro_jsx-runtime.js"), "export {};\n");
    await fs.writeFile(path.join(root, ".vite/evil.js"), "export {};\n");
    await fs.symlink(path.join(external, "outside.js"), path.join(depsAstro, "escaped.js"));

    await fs.writeFile(
      path.join(depsAstro, "_metadata.json"),
      JSON.stringify({
        optimized: {
          "astro/jsx-runtime": {
            src: path.relative(depsAstro, astroSrc),
            file: "astro_jsx-runtime.js",
          },
          "astro/chunk": {
            src: path.relative(depsAstro, astroSrc),
            file: "chunk-abc.js",
          },
          "left-pad": {
            src: path.relative(depsAstro, leftPadSrc),
            file: "left-pad.js",
          },
          "astro/forged": {
            src: path.relative(depsAstro, leftPadSrc),
            file: "forged.js",
          },
          "astro/outside": {
            src: path.relative(depsAstro, path.join(external, "outside.js")),
            file: "outside-dep.js",
          },
          "astro/escaped": {
            src: path.relative(depsAstro, astroSrc),
            file: "escaped.js",
          },
          "astro/bad-map": {
            src: path.relative(depsAstro, astroSrc),
            file: "astro_bad-map.js",
          },
        },
        chunks: {
          "server-D52bfNIL": { file: "server-D52bfNIL.js", isDynamicEntry: false },
          "rolldown-runtime-Cl9McFps": { file: "rolldown-runtime-Cl9McFps.js", isDynamicEntry: false },
          "rolldown-runtime-fake": { file: "rolldown-runtime-fake.js", isDynamicEntry: false },
          "lp-chunk": { file: "lp-chunk.js", isDynamicEntry: false },
          "orphan-chunk": { file: "orphan-chunk.js", isDynamicEntry: false },
          "bad-map-chunk": { file: "bad-map-chunk.js", isDynamicEntry: false },
        },
      }),
    );

    const { morphAstroPreview } = (await import(pathToFileURL(file).href)) as {
      morphAstroPreview: () => {
        hooks: Record<string, (input: { updateConfig: (config: never) => void }) => void>;
      };
    };
    let plugins: Array<{ name: string }> = [];
    morphAstroPreview().hooks["astro:config:setup"]!({
      updateConfig: (config: { vite: { plugins: Array<{ name: string }> } }) => {
        plugins = config.vite.plugins;
      },
      addMiddleware: () => {},
    } as never);
    resolveDep = (plugins.find(
      (plugin) => plugin.name === "morph:astro-preview-import-guard",
    ) as unknown as { resolveId: ResolveId }).resolveId;
  });

  afterAll(async () => {
    if (root) await fs.rm(root, { recursive: true, force: true });
    if (external) await fs.rm(external, { recursive: true, force: true });
  });

  const call = (source: string, resolvedId: string) =>
    resolveDep.call(
      { resolve: async () => ({ id: resolvedId }) },
      source,
      `${root}/src/content/docs/welcome.mdx`,
      {},
    );

  it("allows an exact Vite-optimized dependency proven by _metadata.json and realpath(node_modules)", async () => {
    const abs = `${root}/.vite/deps_astro/astro_jsx-runtime.js`;
    await expect(call(abs, abs)).resolves.toEqual({ id: abs });
    await expect(call(`${abs}?v=5a01e2a6`, `${abs}?v=5a01e2a6`)).resolves.toEqual({
      id: `${abs}?v=5a01e2a6`,
    });
    const chunk = `${root}/.vite/deps_astro/server-D52bfNIL.js`;
    await expect(call(chunk, chunk)).resolves.toEqual({ id: chunk });
    const rt = `${root}/.vite/deps_astro/rolldown-runtime-Cl9McFps.js`;
    await expect(call(rt, rt)).resolves.toEqual({ id: rt });
  });

  it("refuses chunks, unlisted, relative, root-relative, nested, forged, unapproved, and escaped cache paths", async () => {
    const depsAstro = `${root}/.vite/deps_astro`;
    await expect(call(`${depsAstro}/rolldown-runtime-fake.js`, `${depsAstro}/rolldown-runtime-fake.js`)).rejects.toThrow(
      /^UNAPPROVED_DEPENDENCY_PATH: /,
    );
    await expect(call(`${depsAstro}/chunk-abc.js`, `${depsAstro}/chunk-abc.js`)).rejects.toThrow(
      /^UNAPPROVED_DEPENDENCY_PATH: /,
    );
    await expect(call(`${depsAstro}/lp-chunk.js`, `${depsAstro}/lp-chunk.js`)).rejects.toThrow(
      /^UNAPPROVED_DEPENDENCY_PATH: /,
    );
    await expect(call(`${depsAstro}/orphan-chunk.js`, `${depsAstro}/orphan-chunk.js`)).rejects.toThrow(
      /^UNAPPROVED_DEPENDENCY_PATH: /,
    );
    await expect(call(`${depsAstro}/bad-map-chunk.js`, `${depsAstro}/bad-map-chunk.js`)).rejects.toThrow(
      /^UNAPPROVED_DEPENDENCY_PATH: /,
    );
    await expect(call(`${depsAstro}/unlisted.js`, `${depsAstro}/unlisted.js`)).rejects.toThrow(
      /^UNAPPROVED_DEPENDENCY_PATH: /,
    );
    await expect(
      call("../../.vite/deps_astro/astro_jsx-runtime.js", `${depsAstro}/astro_jsx-runtime.js`),
    ).rejects.toThrow(/^UNAPPROVED_DEPENDENCY_PATH: /);
    await expect(
      call("/.vite/deps_astro/astro_jsx-runtime.js", `${depsAstro}/astro_jsx-runtime.js`),
    ).rejects.toThrow(/^UNAPPROVED_DEPENDENCY_PATH: /);
    await expect(
      call(`${depsAstro}/nested/astro_jsx-runtime.js`, `${depsAstro}/nested/astro_jsx-runtime.js`),
    ).rejects.toThrow(/^UNAPPROVED_DEPENDENCY_PATH: /);
    await expect(call(`${root}/.vite/evil.js`, `${root}/.vite/evil.js`)).rejects.toThrow(
      /^UNAPPROVED_DEPENDENCY_PATH: /,
    );
    await expect(call(`${depsAstro}/left-pad.js`, `${depsAstro}/left-pad.js`)).rejects.toThrow(
      /^UNAPPROVED_DEPENDENCY: /,
    );
    await expect(call(`${depsAstro}/forged.js`, `${depsAstro}/forged.js`)).rejects.toThrow(
      /^UNAPPROVED_DEPENDENCY_PATH: /,
    );
    await expect(call(`${depsAstro}/outside-dep.js`, `${depsAstro}/outside-dep.js`)).rejects.toThrow(
      /^UNAPPROVED_DEPENDENCY_PATH: /,
    );
    await expect(call(`${depsAstro}/escaped.js`, `${depsAstro}/escaped.js`)).rejects.toThrow(
      /^UNAPPROVED_DEPENDENCY_PATH: /,
    );
  });
});
