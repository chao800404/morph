import { describe, expect, it, vi } from "vitest";
import {
  applyThemeCloudflareSetupCore,
  inspectThemeCloudflareSetupCore,
  type ThemeCloudflareSetupDeps,
} from "./theme-cloudflare-setup.service";
import { startDependencyFixtureFiles } from "@/lib/storefront/compiler/theme-dependency-install.test-support";

const TARGET = { storefrontId: "sf", themeId: "th" };
const CONFIG = `import { tanstackStart } from "@tanstack/react-start/plugin/vite";
import { nitro } from "nitro/vite";
import { defineConfig } from "vite";
export default defineConfig({ plugins: [tanstackStart(), nitro()] });
`;

/** A complete project, and the lockfile its manager would write for it. */
function project() {
  const files = new Map(
    startDependencyFixtureFiles().map((file) => [file.path, file.content]),
  );
  const lockAfter = files.get("package-lock.json")!;
  const manifest = JSON.parse(files.get("package.json")!);
  const lock = JSON.parse(lockAfter);
  for (const name of ["@cloudflare/vite-plugin", "wrangler"]) {
    delete manifest.devDependencies?.[name];
    delete manifest.dependencies?.[name];
    delete lock.packages[`node_modules/${name}`];
  }
  lock.packages[""] = manifest;
  files.set("package.json", JSON.stringify(manifest, null, 2));
  files.set("package-lock.json", JSON.stringify(lock, null, 2));
  files.set("vite.config.ts", CONFIG);
  for (const path of ["wrangler.jsonc", "wrangler.json"]) files.delete(path);
  return { files, lockAfter };
}

function harness(
  options: {
    relock?: (manifest: Record<string, never>, lockAfter: string) => string;
    exitCode?: number;
    generation?: () => number;
  } = {},
) {
  const { files, lockAfter } = project();
  const written = new Map<string, string>();
  const commands: string[] = [];
  const environments: unknown[] = [];
  const destroy = vi.fn(async () => undefined);
  const openSession = vi.fn(async () => ({
    exec: async (command: string, given?: { env?: unknown }) => {
      commands.push(command);
      environments.push(given?.env);
      return command.includes("--package-lock-only")
        ? { exitCode: options.exitCode ?? 0, stdout: options.exitCode ? "npm error 404" : "" }
        : { exitCode: 0 };
    },
    writeFile: async (path: string, content: string) => {
      written.set(path, content);
    },
    readFile: async () => {
      const manifest = JSON.parse(written.get("/tmp/morph-relock/project/package.json")!);
      if (options.relock) return options.relock(manifest, lockAfter);
      const lock = JSON.parse(lockAfter);
      lock.packages[""] = manifest;
      return JSON.stringify(lock);
    },
    destroy,
  }));
  const save = vi.fn(async () => ({ sourceGeneration: 8 }));
  const deps: ThemeCloudflareSetupDeps = {
    readWorkspace: async (storefrontId) =>
      storefrontId === "sf"
        ? {
            sourceGeneration: options.generation?.() ?? 7,
            entries: [...files].map(([path, content], index) => ({
              id: `id-${index}`,
              path,
              version: index + 1,
              content,
            })),
          }
        : null,
    openSession,
    save: save as unknown as ThemeCloudflareSetupDeps["save"],
  };
  return { deps, files, written, commands, environments, destroy, openSession, save };
}

async function ready(deps: ThemeCloudflareSetupDeps) {
  const inspection = await inspectThemeCloudflareSetupCore(deps, TARGET);
  if (inspection.kind !== "ready") throw new Error(JSON.stringify(inspection));
  return inspection;
}

const confirm = (inspection: { sourceGeneration: number; planDigest: string }) => ({
  ...TARGET,
  expectedSourceGeneration: inspection.sourceGeneration,
  planDigest: inspection.planDigest,
  actorUserId: "user-1",
});

describe("setting a project up for Cloudflare", () => {
  it("lists every change and starts nothing", async () => {
    const { deps, openSession, save } = harness();
    expect(await ready(deps)).toMatchObject({
      sourceGeneration: 7,
      added: ["wrangler.jsonc"],
      changed: ["vite.config.ts", "package.json", "package-lock.json"],
      removes: ["Nitro (nitro() in vite.config.ts)"],
    });
    expect(openSession).not.toHaveBeenCalled();
    expect(save).not.toHaveBeenCalled();
  });

  it("lists what the build would warn of", async () => {
    const { deps, files } = harness();
    files.set(
      "vite.config.ts",
      CONFIG.replace("plugins:", 'server: { proxy: { "/api": "https://api.example.com" } }, plugins:'),
    );
    expect((await ready(deps)).notices).toContainEqual(expect.stringContaining("proxy"));
  });

  it("writes what was confirmed as one version, against what it read", async () => {
    const { deps, save, commands, environments, written, destroy } = harness();
    const result = await applyThemeCloudflareSetupCore(deps, confirm(await ready(deps)));
    expect(result).toEqual({ sourceGeneration: 8 });
    expect(save).toHaveBeenCalledTimes(1);
    const [, , files, options] = save.mock.calls[0] as unknown as [
      string,
      string,
      { path: string; expectMissing?: boolean; expectedFileId?: string; expectedVersion?: number }[],
      object,
    ];
    expect(files.map(({ path }) => path)).toEqual([
      "vite.config.ts",
      "wrangler.jsonc",
      "package.json",
      "package-lock.json",
    ]);
    for (const file of files) {
      if (file.path === "wrangler.jsonc") expect(file.expectMissing).toBe(true);
      else expect(file).toMatchObject({ expectedFileId: expect.any(String), expectedVersion: expect.any(Number) });
    }
    expect(options).toEqual({
      expectedSourceGeneration: 7,
      createRevision: true,
      revisionMessage: "Set up Cloudflare",
      createdBy: "user-1",
    });
    // Resolves a lockfile, runs nothing, and holds no credential.
    expect(commands.at(-1)).toContain("npm install --package-lock-only --ignore-scripts");
    expect(environments.every((env) => Object.keys(env as object).every((key) => /^(?:CI$|HOME$|NPM_CONFIG_|ASTRO_TELEMETRY_DISABLED$|WRANGLER_SEND_METRICS$|CLOUDFLARE_CF_FETCH_ENABLED$)/.test(key)))).toBe(true);
    expect(JSON.parse(written.get("/tmp/morph-relock/project/package.json")!).scripts).toBeUndefined();
    expect(destroy).toHaveBeenCalledTimes(1);
  });

  it.each<[string, Parameters<typeof harness>[0], string]>([
    ["the manager fails", { exitCode: 1 }, "npm error 404"],
    [
      "another package of the project would move",
      {
        relock: (manifest, lockAfter) => {
          const lock = JSON.parse(lockAfter);
          lock.packages[""] = manifest;
          lock.packages["node_modules/react"].version = "18.0.0";
          return JSON.stringify(lock);
        },
      },
      "would also move react",
    ],
    [
      "the result would not install",
      { relock: (_manifest, lockAfter) => lockAfter.replaceAll("https://registry.npmjs.org/", "https://example.com/") },
      "would not build with this setup",
    ],
  ])("writes nothing when %s", async (_label, options, message) => {
    const { deps, save, destroy } = harness(options);
    await expect(
      applyThemeCloudflareSetupCore(deps, confirm(await ready(deps))),
    ).rejects.toThrow(message);
    expect(save).not.toHaveBeenCalled();
    expect(destroy).toHaveBeenCalledTimes(1);
  });

  it("starts no container for a list that is out of date", async () => {
    let generation = 7;
    const { deps, openSession, files } = harness({ generation: () => generation });
    const inspection = await ready(deps);
    generation = 8;
    await expect(applyThemeCloudflareSetupCore(deps, confirm(inspection))).rejects.toThrow("changed since");
    generation = 7;
    files.set("src/server.ts", "export default {}");
    await expect(applyThemeCloudflareSetupCore(deps, confirm(inspection))).rejects.toThrow("changed since");
    expect(openSession).not.toHaveBeenCalled();
  });

  it("answers nothing about another store's project", async () => {
    await expect(
      inspectThemeCloudflareSetupCore(harness().deps, { storefrontId: "other", themeId: "th" }),
    ).rejects.toMatchObject({ code: "THEME_NOT_FOUND" });
  });
});
