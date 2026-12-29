// @vitest-environment node
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  ASTRO_BUILD_INTEGRATION_PATH,
  astroPrerenderWorkspaceFiles,
} from "./astro-native-prerender";

/**
 * A build's packages live outside the workspace, behind a link. Astro looks
 * a component's style and script up by a filename it takes for one inside the
 * site, so a package's own `.astro` component with either failed the build
 * (AstroWind, astro-embed-youtube).
 */
type Load = (id: string) => unknown;
let base = "";
let packages = "";
let plugin: { configResolved(config: { plugins: unknown[] }): void };

beforeAll(async () => {
  base = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "morph-astro-component-")));
  packages = path.join(base, "deps/node_modules");
  const site = path.join(base, "site");
  await fs.mkdir(packages, { recursive: true });
  for (const file of astroPrerenderWorkspaceFiles({
    themeConfigPath: "astro.config.mjs",
    nonce: "0123456789abcdef0123456789abcdef",
  })) {
    await fs.mkdir(path.dirname(path.join(site, file.path)), { recursive: true });
    await fs.writeFile(path.join(site, file.path), file.content);
  }
  await fs.symlink(packages, path.join(site, "node_modules"));
  const cwd = process.cwd();
  process.chdir(site);
  try {
    const { morphAstroBuild } = await import(
      pathToFileURL(path.join(site, ASTRO_BUILD_INTEGRATION_PATH)).href
    );
    await morphAstroBuild({}).hooks["astro:config:setup"]({
      command: "sync",
      addMiddleware: () => {},
      injectRoute: () => {},
      updateConfig: (config: { vite: { plugins: { name: string }[] } }) => {
        plugin = config.vite.plugins.find(
          (entry) => entry.name === "morph:astro-installed-component",
        ) as never;
      },
    });
  } finally {
    process.chdir(cwd);
  }
});

afterAll(() => fs.rm(base, { recursive: true, force: true }));

describe("a package's own Astro component in a build", () => {
  const seen: string[] = [];
  const handler: Load = (id) => void seen.push(id);
  const loaded = (load: unknown, id: string) => {
    const astro = { name: "astro:build", load };
    plugin.configResolved({ plugins: [{ name: "other" }, astro] });
    seen.length = 0;
    const own = astro.load as Load | { handler: Load; filter?: unknown };
    (typeof own === "function" ? own : own.handler)(id);
    return { id: seen[0], load: own };
  };
  const query = "?astro&type=style&index=0&lang.css";

  it.each([
    ["a hook object", { filter: { id: /astro/ }, handler }],
    ["a plain hook", handler],
  ])("is looked up by its real filename: %s", (_label, load) => {
    const id = `${packages}/embed/YouTube.astro${query}`;
    const result = loaded(load, id);
    expect(result.id).toBe(`/@fs${id}`);
    if (typeof load === "object") expect(result.load).toMatchObject({ filter: load.filter });
  });

  it("leaves the site's own components, and anything else, as asked", () => {
    for (const id of [
      `${base}/site/src/Card.astro${query}`,
      `/src/Card.astro${query}`,
      `${packages}/embed/YouTube.astro`,
      `${packages}-other/embed/YouTube.astro${query}`,
    ])
      expect(loaded(handler, id).id).toBe(id);
  });

  it("does nothing without Astro's plugin", () => {
    expect(() => plugin.configResolved({ plugins: [] })).not.toThrow();
  });
});
