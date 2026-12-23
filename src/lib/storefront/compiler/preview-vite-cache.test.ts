// @vitest-environment node
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  placePreviewViteCacheCommand,
  previewViteCacheKey,
  savePreviewViteCache,
  type PreviewViteCacheKeyInput,
  type PreviewViteCacheSavePlan,
} from "./preview-vite-cache";
import { r2PreviewViteCacheStore } from "./r2-preview-vite-cache-store";
import { nativeOfficialThemeFiles } from "../compat/native-official-theme";
import {
  ASTRO_PREVIEW_DEV_SERVER,
  planAstroPreviewWorkspace,
} from "../theme-framework/astro-preview-workspace";
import {
  NATIVE_START_PREVIEW_DEV_SERVER,
  planStartThemeWorkspace,
} from "../theme-framework/tanstack-start-native-preview";
import { astroThemeFiles } from "../theme-framework/astro-native-prerender.fixtures";
import { DEFAULT_APPROVED_DEPENDENCIES } from "./sandbox-vite-theme-build-runner.types";

const WRAPPER = ".morph/astro.preview.config.mjs";
const base: PreviewViteCacheKeyInput = {
  workspaceRoot: "/workspace",
  configPath: WRAPPER,
  cacheDirectory: ".vite",
  packages: "install:abc",
  rootScripts: [],
  files: [],
};
const files: Record<string, string> = {
  [WRAPPER]: `import themeConfig from "../astro.config.mjs";\nimport x from "./integration.mjs";`,
  ".morph/integration.mjs": `import path from "node:path"; const data = ".morph-preview-content.json";`,
  ".morph-preview-content.json": "{}",
  "astro.config.mjs": `import react from "@astrojs/react";\nimport { plugin } from "./tools/plugin";\nconst shim = "src/shims/three.js";`,
  "tools/plugin.ts": `export const plugin = 1;`,
  "src/shims/three.js": "export default 1;",
  "package.json": `{"dependencies":{"react":"19"}}`,
  "src/data/a.json": "{}",
  "src/pages/index.astro": "<p>a</p>",
  "src/components/Card.tsx": "export default 1;",
  "src/styles/site.css": "a{}",
};
const digest = (text: string) =>
  createHash("sha256").update(text).digest("hex");
const plan = (
  changed: Record<string, string | null> = {},
  input: Partial<PreviewViteCacheKeyInput> = {},
  image = "1",
) => ({
  ...base,
  ...input,
  files: [
    ...Object.entries({ ...files, ...changed })
      .filter((entry): entry is [string, string] => entry[1] !== null)
      .map(([file, content]) => ({ path: `/workspace/${file}`, content })),
    {
      path: "/workspace/public/a.png",
      binary: { digest: digest(image), sizeBytes: 1 },
    },
  ],
});
const key = (...args: Parameters<typeof plan>) =>
  previewViteCacheKey(plan(...args) as PreviewViteCacheKeyInput);

describe("what a stored Vite cache may be used again for", () => {
  it("survives an edit of pages, components, styles, images and draft content", async () => {
    const first = await key();
    expect(first).toMatch(/^[0-9a-f]{64}$/);
    expect(await key({ "src/pages/index.astro": "<p>b</p>" })).toBe(first);
    expect(await key({ "src/components/Card.tsx": "export default 2;" })).toBe(
      first,
    );
    expect(await key({ "src/styles/site.css": "b{}" })).toBe(first);
    expect(await key({ ".morph-preview-content.json": `{"a":1}` })).toBe(first);
    expect(await key({}, {}, "2")).toBe(first);
  });

  it.each([
    ["the preview's own config", { [WRAPPER]: `${files[WRAPPER]}\n// 2` }],
    [
      "the Theme's config",
      { "astro.config.mjs": `${files["astro.config.mjs"]}\n// 2` },
    ],
    [
      "a module the config imports",
      { "tools/plugin.ts": "export const plugin = 2;" },
    ],
    ["a file the config names", { "src/shims/three.js": "export default 2;" }],
    ["a data file", { "src/data/a.json": `{"a":1}` }],
    ["package.json", { "package.json": "{}" }],
  ])("does not survive a change of %s", async (_name, changed) => {
    expect(await key(changed)).not.toBe(await key());
  });

  it("does not survive other packages, another directory or other root scripts", async () => {
    const first = await key();
    expect(await key({}, { packages: "install:abd" })).not.toBe(first);
    expect(await key({}, { cacheDirectory: ".cache" })).not.toBe(first);
    expect(await key({}, { rootScripts: ["postinstall"] })).not.toBe(first);
  });

  it.each([
    ["an import that is not in the workspace", `import "./gone.mjs";`],
    ["an import only known at run time", "await import(name);"],
    ["a require only known at run time", "require(name);"],
    ["a package.json import", `import x from "#config";`],
    ["an absolute import", `import x from "/workspace/x.mjs";`],
  ])("covers every script where the config has %s", async (_name, line) => {
    const config = {
      "astro.config.mjs": `${files["astro.config.mjs"]}\n${line}`,
    };
    const first = await key(config);
    expect(await key({ ...config, "src/components/Card.tsx": "2" })).not.toBe(
      first,
    );
    expect(await key({ ...config, "src/pages/index.astro": "2" })).toBe(first);
    expect(await key({ ...config, "src/styles/site.css": "2" })).toBe(first);
  });

  it("covers every script and image where the Theme runs root scripts", async () => {
    const scripts = { rootScripts: ["postinstall"] };
    const first = await key({}, scripts);
    expect(await key({ "src/components/Card.tsx": "2" }, scripts)).not.toBe(
      first,
    );
    expect(await key({}, scripts, "2")).not.toBe(first);
    expect(await key({ "src/pages/index.astro": "2" }, scripts)).toBe(first);
  });

  it("covers every script where packages are folders of the Theme", async () => {
    const local = { "package.json": `{"dependencies":{"a":"file:./a"}}` };
    expect(await key({ ...local, "src/components/Card.tsx": "2" })).not.toBe(
      await key(local),
    );
  });
});

describe("the key of a workspace as each framework's adapter plans it", () => {
  type Source = { path: string; content: string };
  const astro = (files: Source[]) => ({
    dev: ASTRO_PREVIEW_DEV_SERVER,
    plan: planAstroPreviewWorkspace({
      files,
      entry: null,
      buildId: "preview-1",
      mode: "preview-server",
      approvedDependencies: new Set(),
    }),
  });
  const start = (files: Source[]) => ({
    dev: NATIVE_START_PREVIEW_DEV_SERVER,
    plan: planStartThemeWorkspace({
      files,
      entry: "src/routes/index.tsx",
      buildId: "preview-1",
      mode: "preview-server",
      approvedDependencies: new Set(DEFAULT_APPROVED_DEPENDENCIES),
      previewRuntime: "start",
      nativeStartBuild: true,
      previewContent: { templates: {}, pages: {} } as never,
    }),
  });
  it.each([
    ["Astro", astro, astroThemeFiles() as Source[], /^astro\.config\./],
    [
      "TanStack Start",
      start,
      nativeOfficialThemeFiles() as Source[],
      /^vite\.config\./,
    ],
  ])(
    "%s: holds across a script edit, not a config edit",
    async (_name, plan, files, config) => {
      const keyOf = async (sources: Source[]) => {
        const { dev, plan: planned } = plan(sources);
        if (!planned.ok) throw new Error(planned.errorMessage);
        return previewViteCacheKey({
          files: planned.workspaceFiles,
          workspaceRoot: planned.workspaceRoot,
          configPath: dev.configPath,
          cacheDirectory: dev.viteCacheDirectory,
          packages: "install:abc",
          rootScripts: [],
        });
      };
      const script = {
        path: "src/lib/zz-price.ts",
        content: "export const a = 1;",
      };
      const first = await keyOf([...files, script]);
      expect(
        await keyOf([...files, { ...script, content: "export const a = 2;" }]),
      ).toBe(first);
      expect(files.some((file) => config.test(file.path))).toBe(true);
      const edited = files.map((file) =>
        config.test(file.path)
          ? { ...file, content: `${file.content}\n// edited\n` }
          : file,
      );
      expect(await keyOf([...edited, script])).not.toBe(first);
    },
  );
});

/** A bucket in memory, as much of R2 as the store asks for. */
const memoryBucket = () => {
  const objects = new Map<string, { bytes: Uint8Array; uploaded: Date }>();
  let clock = 0;
  return {
    objects,
    async get(name: string) {
      const found = objects.get(name);
      return found
        ? { text: async () => new TextDecoder().decode(found.bytes) }
        : null;
    },
    async put(name: string, value: Uint8Array | string) {
      objects.set(name, {
        bytes:
          typeof value === "string" ? new TextEncoder().encode(value) : value,
        uploaded: new Date((clock += 1)),
      });
    },
    async list({ prefix }: { prefix: string }) {
      return {
        objects: [...objects]
          .filter(([name]) => name.startsWith(prefix))
          .map(([name, { uploaded }]) => ({ key: name, uploaded })),
        truncated: false,
      };
    },
    async delete(names: string[]) {
      for (const name of names) objects.delete(name);
    },
  };
};

describe("a Vite cache kept for the next cold start", () => {
  let root: string;
  let bucket: ReturnType<typeof memoryBucket>;
  const KEY = "a".repeat(64);
  const exec = (command: string) =>
    new Promise<{
      exitCode: number;
      success: boolean;
      stdout: string;
      stderr: string;
    }>((done) =>
      execFile("bash", ["-c", command], (error, stdout, stderr) =>
        done({
          exitCode: error ? Number(error.code) : 0,
          success: !error,
          stdout,
          stderr,
        }),
      ),
    );
  const container = {
    exec,
    readFile: async (file: string) => ({
      content: new Uint8Array(readFileSync(file)),
    }),
  };
  const at = (...parts: string[]) => path.join(root, ...parts);
  const savePlan = (
    changed: Partial<PreviewViteCacheSavePlan> = {},
  ): PreviewViteCacheSavePlan => ({
    scope: "preview-1",
    key: KEY,
    directory: at("workspace/.vite"),
    fingerprintPath: at("workspace/.fingerprint"),
    fingerprint: "f1",
    restored: null,
    ...changed,
  });
  const save = (
    changed: Partial<PreviewViteCacheSavePlan> = {},
    wanted = () => true,
  ) =>
    savePreviewViteCache(
      container as never,
      r2PreviewViteCacheStore(bucket),
      savePlan(changed),
      {
        wanted,
        scratch: at("scratch"),
        partBytes: 64,
      },
    );

  beforeEach(() => {
    root = mkdtempSync(path.join(tmpdir(), "morph-vite-cache-"));
    bucket = memoryBucket();
    mkdirSync(at("workspace/.vite/deps"), { recursive: true });
    writeFileSync(at("workspace/.vite/deps/_metadata.json"), `{"hash":"1"}`);
    writeFileSync(
      at("workspace/.vite/deps/react.js"),
      createHash("sha512").update("x").digest(),
    );
    writeFileSync(at("workspace/.fingerprint"), "f1\n");
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  const place = async (target: string) => {
    const manifest = (await r2PreviewViteCacheStore(bucket).read(
      "preview-1",
      KEY,
    ))!;
    const parts = manifest.parts.map((part, index) => {
      const stored = bucket.objects.get(
        r2PreviewViteCacheStore(bucket).partKey(
          "preview-1",
          KEY,
          manifest,
          index,
        ),
      )!;
      expect(createHash("sha256").update(stored.bytes).digest("hex")).toBe(
        part.sha256,
      );
      const file = at(`pulled/part-${String(index).padStart(5, "0")}`);
      mkdirSync(path.dirname(file), { recursive: true });
      writeFileSync(file, stored.bytes);
      return file;
    });
    expect(parts.length).toBeGreaterThan(1);
    // As the container unpacks them while they arrive (sandbox-file-pull.ts).
    mkdirSync(at("unpacked"));
    const unpacked = await exec(
      `cat ${at("pulled")}/part-* | tar -xzf - -C ${at("unpacked")}`,
    );
    expect(unpacked.exitCode).toBe(0);
    return exec(
      placePreviewViteCacheCommand({
        unpacked: at("unpacked"),
        directory: target,
      }),
    );
  };

  it("comes back as it was, and says what it holds", async () => {
    expect(await save()).toEqual({
      outcome: "saved",
      sizeBytes: expect.any(Number),
    });
    expect(readdirSync(at("scratch"))).toEqual([]);
    const placed = await place(at("next/.morph/vite-cache/node_modules/.vite"));
    expect(placed.stderr).toBe("");
    expect(placed.exitCode).toBe(0);
    expect(
      readFileSync(
        at("next/.morph/vite-cache/node_modules/.vite/deps/react.js"),
      ),
    ).toEqual(readFileSync(at("workspace/.vite/deps/react.js")));
    expect(existsSync(at("unpacked"))).toBe(false);
    expect(readdirSync(at("next/.morph/vite-cache/node_modules"))).toEqual([
      ".vite",
    ]);
    // The state it reports is the one a save compares with.
    expect(await save({ restored: placed.stdout.trim() })).toMatchObject({
      outcome: "unchanged",
    });
    writeFileSync(at("workspace/.vite/deps/_metadata.json"), `{"hash":"2"}`);
    expect(await save({ restored: placed.stdout.trim() })).toMatchObject({
      outcome: "saved",
    });
  });

  it("never replaces a cache that is there", async () => {
    await save();
    mkdirSync(at("next/.vite"), { recursive: true });
    writeFileSync(at("next/.vite/own"), "1");
    expect((await place(at("next/.vite"))).exitCode).not.toBe(0);
    expect(readdirSync(at("next/.vite"))).toEqual(["own"]);
    expect(readdirSync(at("next"))).toEqual([".vite"]);
    expect(existsSync(at("unpacked"))).toBe(false);
  });

  it.each([
    [
      "the workspace was written since",
      () => writeFileSync(at("workspace/.fingerprint"), "dirty"),
    ],
    [
      "Vite is still bundling",
      () => mkdirSync(at("workspace/.vite/deps_temp_1")),
    ],
    [
      "there is no cache",
      () => rmSync(at("workspace/.vite"), { recursive: true }),
    ],
    [
      "the cache holds a link",
      () => symlinkSync("/etc", at("workspace/.vite/deps/link")),
    ],
  ])("is not kept when %s", async (_name, change) => {
    change();
    expect(await save()).toMatchObject({ outcome: "skipped" });
    expect(bucket.objects.size).toBe(0);
  });

  it("is not kept once it is no longer wanted", async () => {
    const wanted = vi.fn().mockReturnValueOnce(true).mockReturnValue(false);
    expect(await save({}, wanted)).toMatchObject({ outcome: "skipped" });
    expect(
      [...bucket.objects.keys()].some((name) => name.endsWith("manifest.json")),
    ).toBe(false);
  });

  it("keeps the two newest of a preview, and no other preview's", async () => {
    await save({ scope: "preview-2" });
    const keys = ["1", "2", "3"].map((digit) => digit.repeat(64));
    for (const each of keys) await save({ key: each });
    const store = r2PreviewViteCacheStore(bucket);
    expect(await store.read("preview-1", keys[0]!)).toBeNull();
    expect(await store.read("preview-1", keys[1]!)).not.toBeNull();
    expect(await store.read("preview-1", keys[2]!)).not.toBeNull();
    expect(await store.read("preview-2", KEY)).not.toBeNull();
    expect(
      [...bucket.objects.keys()].some((name) => name.includes(keys[0]!)),
    ).toBe(false);
  });

  it("leaves one set of parts when a key is saved again", async () => {
    await save();
    const before = bucket.objects.size;
    expect(before).toBeGreaterThan(2);
    await save();
    expect(bucket.objects.size).toBe(before);
  });

  it("takes no scope or key that could name another object", async () => {
    const store = r2PreviewViteCacheStore(bucket);
    await expect(store.read("../x", KEY)).rejects.toThrow(
      "PREVIEW_CACHE_KEY_INVALID",
    );
    await expect(store.read("preview-1", "x")).rejects.toThrow(
      "PREVIEW_CACHE_KEY_INVALID",
    );
  });
});
