import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  computePrebuildGeneratedAssetsCacheKey,
  createDiskPrebuildStores,
  ensurePrebuildGeneratedAssets,
  readGeneratedPrebuildPaths,
  restorePrebuildGeneratedAssetsForRevision,
} from "./prebuild-generated-assets";

const sha256 = (s: string | Uint8Array) =>
  crypto.createHash("sha256").update(s).digest("hex");

const tempDirs: string[] = [];
async function makeTmp(prefix: string) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    await fs.rm(tempDirs.pop()!, { recursive: true, force: true });
  }
});

async function writeFiles(
  root: string,
  files: readonly { path: string; content: string }[],
  bins: readonly { path: string; bytes: Uint8Array }[] = [],
) {
  for (const f of files) {
    const full = path.join(root, f.path);
    await fs.mkdir(path.dirname(full), { recursive: true });
    await fs.writeFile(full, f.content, "utf8");
  }
  for (const b of bins) {
    const full = path.join(root, b.path);
    await fs.mkdir(path.dirname(full), { recursive: true });
    await fs.writeFile(full, b.bytes);
  }
}

function makeSampleSite(overrides?: {
  pageText?: string;
  cssText?: string;
  scriptText?: string;
  prebuildCmd?: string;
}) {
  return [
    {
      path: "package.json",
      content: JSON.stringify({
        name: "sample-prebuild",
        type: "module",
        scripts: {
          prebuild: overrides?.prebuildCmd ?? "node scripts/gen.mjs",
          build: "astro build",
        },
      }),
    },
    {
      path: "astro.config.mjs",
      content: `export default { output: "static" };\n`,
    },
    {
      path: "src/pages/index.astro",
      content: overrides?.pageText ?? `<h1>Hello v1</h1>\n`,
    },
    {
      path: "src/styles/app.css",
      content: overrides?.cssText ?? `body { color: black; }\n`,
    },
    {
      path: "scripts/gen.mjs",
      content:
        overrides?.scriptText ??
        `import fs from "node:fs";
import path from "node:path";
const raw = fs.readFileSync(path.join(process.cwd(), "public/raw/a.txt"));
fs.mkdirSync(path.join(process.cwd(), "public/gen"), { recursive: true });
fs.writeFileSync(path.join(process.cwd(), "public/gen/out.txt"), "GEN:" + raw.toString("utf8"));
`,
    },
  ];
}

function makeMultiStepSite(opts?: {
  pageText?: string;
  cssText?: string;
  dataJson?: string;
  stepAScript?: string;
  stepBScript?: string;
  stepCScript?: string;
}) {
  return [
    {
      path: "package.json",
      content: JSON.stringify({
        name: "multi-step-site",
        type: "module",
        scripts: {
          prebuild:
            "node scripts/step-a.mjs && node scripts/step-b.mjs && node scripts/step-c.mjs",
          build: "astro build",
        },
      }),
    },
    { path: "astro.config.mjs", content: `export default { output: "static" };\n` },
    { path: "src/pages/index.astro", content: opts?.pageText ?? `<h1>Title v1</h1>\n` },
    { path: "src/styles/site.css", content: opts?.cssText ?? `h1 { color: red; }\n` },
    { path: "data.json", content: opts?.dataJson ?? JSON.stringify({ title: "Alpha" }) },
    {
      path: "scripts/step-a.mjs",
      content:
        opts?.stepAScript ??
        `import fs from "node:fs";
import path from "node:path";
const dir = path.join(process.cwd(), "public/raw");
fs.mkdirSync(path.join(process.cwd(), "public/out-a"), { recursive: true });
for (const name of fs.readdirSync(dir).sort()) {
  const bytes = fs.readFileSync(path.join(dir, name));
  fs.writeFileSync(path.join(process.cwd(), "public/out-a", name), "A:" + bytes.toString("utf8"));
}
`,
    },
    {
      path: "scripts/step-b.mjs",
      content:
        opts?.stepBScript ??
        `import fs from "node:fs";
import path from "node:path";
const data = JSON.parse(fs.readFileSync(path.join(process.cwd(), "data.json"), "utf8"));
const a = fs.readFileSync(path.join(process.cwd(), "public/out-a/a.txt"), "utf8");
const unusedArgs = process.argv.slice(2);
void unusedArgs;
fs.mkdirSync(path.join(process.cwd(), "public/out-b"), { recursive: true });
fs.writeFileSync(path.join(process.cwd(), "public/out-b/card.txt"), data.title + "|" + a);
`,
    },
    {
      path: "scripts/step-c.mjs",
      content:
        opts?.stepCScript ??
        `import fs from "node:fs";
import path from "node:path";
const dir = path.join(process.cwd(), "public/skills");
const items = fs.readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name).sort();
fs.mkdirSync(path.join(process.cwd(), "public/out-c"), { recursive: true });
for (let i = 0; i < 15; i += 1) {
  fs.writeFileSync(path.join(process.cwd(), "public/out-c", "s" + i + ".txt"), items.join(",") + "#" + i);
}
`,
    },
    { path: "public/skills/alpha/SKILL.md", content: "alpha skill" },
  ];
}

describe("prebuild-generated-assets", () => {
  it("returns none with zero R2 ops when a site has no prebuild scripts", async () => {
    const work = await makeTmp("morph-pb-none-");
    const storeDir = await makeTmp("morph-pb-store-");
    const { blobStore, cacheStore } = createDiskPrebuildStores(storeDir);
    const res = await ensurePrebuildGeneratedAssets({
      workspaceRoot: work,
      files: [{ path: "package.json", content: JSON.stringify({ scripts: { build: "astro build" } }) }],
      scope: "preview-1",
      cacheStore,
      blobStore,
    });
    expect(res.status).toBe("none");
    expect(res.r2Ops.puts).toBe(0);
    expect(res.r2Ops.gets).toBe(0);
  });

  it("supports per-step traced caching, partial invalidation, dir add/delete/rename, MSP1 packs, self-healing fallback, and rollback", async () => {
    const storeDir = await makeTmp("morph-pb-ms-store-");
    const { blobStore, cacheStore } = createDiskPrebuildStores(storeDir);
    const filesV1 = makeMultiStepSite();
    const imgBytes = new TextEncoder().encode("IMG1");
    const binV1 = [{ path: "public/raw/a.txt", digest: sha256(imgBytes), sizeBytes: imgBytes.byteLength }];

    // 1) Cold run: all 3 steps generate, step C packs 15 small files into MSP1 pack
    const w1 = await makeTmp("morph-pb-ms-w1-");
    await writeFiles(w1, filesV1, [{ path: "public/raw/a.txt", bytes: imgBytes }]);
    const cold = await ensurePrebuildGeneratedAssets({
      workspaceRoot: w1,
      files: filesV1,
      binaryFiles: binV1,
      scope: "ms-test",
      revisionId: "rev-1",
      cacheStore,
      blobStore,
    });
    expect(cold.status).toBe("generated");
    if (cold.status !== "generated") return;
    expect(cold.r2Ops.heads).toBe(0); // zero redundant HEADs on putImmutable!
    expect(cold.stepResults.map((s) => s.status)).toEqual(["generated", "generated", "generated"]);
    expect(cold.stepResults[2]!.packCount).toBe(1);
    expect(cold.stepResults[1]!.conservativeAll).toBe(false); // process.argv alone does NOT force conservativeAll
    expect(await fs.readFile(path.join(w1, "public/out-b/card.txt"), "utf8")).toBe("Alpha|A:IMG1");

    // 2) Reopen in fresh workspace: ALL 3 steps cache-hit, 0 script runs, 0 PUTs
    const w2 = await makeTmp("morph-pb-ms-w2-");
    await writeFiles(w2, filesV1, [{ path: "public/raw/a.txt", bytes: imgBytes }]);
    const reopen = await ensurePrebuildGeneratedAssets({
      workspaceRoot: w2,
      files: filesV1,
      binaryFiles: binV1,
      scope: "ms-test",
      cacheStore,
      blobStore,
    });
    expect(reopen.status).toBe("cache-hit");
    expect(reopen.r2Ops.puts).toBe(0);
    if (reopen.status === "cache-hit") {
      expect(reopen.stepResults[2]!.packCount).toBe(1);
    }

    // 3) Unrelated text & CSS edits keep ALL 3 steps cache-hit
    const filesTextCss = makeMultiStepSite({
      pageText: `<h1>Title v2</h1>\n`,
      cssText: `h1 { color: blue; }\n`,
    });
    const w3 = await makeTmp("morph-pb-ms-w3-");
    await writeFiles(w3, filesTextCss, [{ path: "public/raw/a.txt", bytes: imgBytes }]);
    const textCss = await ensurePrebuildGeneratedAssets({
      workspaceRoot: w3,
      files: filesTextCss,
      binaryFiles: binV1,
      scope: "ms-test",
      cacheStore,
      blobStore,
    });
    expect(textCss.status).toBe("cache-hit");
    expect(textCss.r2Ops.puts).toBe(0);

    // 4) Editing data.json re-runs ONLY step B (steps A and C stay cache-hit!)
    const filesData = makeMultiStepSite({ dataJson: JSON.stringify({ title: "Beta" }) });
    const w4 = await makeTmp("morph-pb-ms-w4-");
    await writeFiles(w4, filesData, [{ path: "public/raw/a.txt", bytes: imgBytes }]);
    const dataEdit = await ensurePrebuildGeneratedAssets({
      workspaceRoot: w4,
      files: filesData,
      binaryFiles: binV1,
      scope: "ms-test",
      revisionId: "rev-2",
      cacheStore,
      blobStore,
    });
    expect(dataEdit.status).toBe("generated");
    if (dataEdit.status === "generated") {
      expect(dataEdit.stepResults.map((s) => s.status)).toEqual(["cache-hit", "generated", "cache-hit"]);
    }
    expect(await fs.readFile(path.join(w4, "public/out-b/card.txt"), "utf8")).toBe("Beta|A:IMG1");

    // 5) Modifying source image invalidates A AND B (inter-step dependency!), C stays cache-hit!
    const imgV2 = new TextEncoder().encode("IMG2");
    const binV2 = [{ path: "public/raw/a.txt", digest: sha256(imgV2), sizeBytes: imgV2.byteLength }];
    const w5 = await makeTmp("morph-pb-ms-w5-");
    await writeFiles(w5, filesData, [{ path: "public/raw/a.txt", bytes: imgV2 }]);
    const imgEdit = await ensurePrebuildGeneratedAssets({
      workspaceRoot: w5,
      files: filesData,
      binaryFiles: binV2,
      scope: "ms-test",
      cacheStore,
      blobStore,
    });
    expect(imgEdit.status).toBe("generated");
    if (imgEdit.status === "generated") {
      expect(imgEdit.stepResults.map((s) => s.status)).toEqual(["generated", "generated", "cache-hit"]);
    }
    expect(await fs.readFile(path.join(w5, "public/out-b/card.txt"), "utf8")).toBe("Beta|A:IMG2");

    // 6) Adding a new directory/file in scanned public/skills/ re-runs ONLY step C!
    const filesSkillAdded = [
      ...filesData,
      { path: "public/skills/beta/SKILL.md", content: "beta skill" },
    ];
    const w6 = await makeTmp("morph-pb-ms-w6-");
    await writeFiles(w6, filesSkillAdded, [{ path: "public/raw/a.txt", bytes: imgV2 }]);
    const addSkill = await ensurePrebuildGeneratedAssets({
      workspaceRoot: w6,
      files: filesSkillAdded,
      binaryFiles: binV2,
      scope: "ms-test",
      cacheStore,
      blobStore,
    });
    expect(addSkill.status).toBe("generated");
    if (addSkill.status === "generated") {
      expect(addSkill.stepResults.map((s) => s.status)).toEqual(["cache-hit", "cache-hit", "generated"]);
    }
    expect(await fs.readFile(path.join(w6, "public/out-c/s0.txt"), "utf8")).toBe("alpha,beta#0");

    // 7) Editing step C script re-runs ONLY step C
    const filesScriptC = makeMultiStepSite({
      dataJson: JSON.stringify({ title: "Beta" }),
      stepCScript: `import fs from "node:fs";
import path from "node:path";
fs.readdirSync(path.join(process.cwd(), "public/skills"));
fs.mkdirSync(path.join(process.cwd(), "public/out-c"), { recursive: true });
fs.writeFileSync(path.join(process.cwd(), "public/out-c/s0.txt"), "SCRIPT_C_V2");
`,
    });
    const w7 = await makeTmp("morph-pb-ms-w7-");
    await writeFiles(w7, filesScriptC, [{ path: "public/raw/a.txt", bytes: imgV2 }]);
    const scriptC = await ensurePrebuildGeneratedAssets({
      workspaceRoot: w7,
      files: filesScriptC,
      binaryFiles: binV2,
      scope: "ms-test",
      cacheStore,
      blobStore,
    });
    expect(scriptC.status).toBe("generated");
    if (scriptC.status === "generated") {
      expect(scriptC.stepResults.map((s) => s.status)).toEqual(["cache-hit", "cache-hit", "generated"]);
    }
    expect(await fs.readFile(path.join(w7, "public/out-c/s0.txt"), "utf8")).toBe("SCRIPT_C_V2");

    // 8) Corrupt pack self-heals transparently from single immutable blobs
    const packsDir = path.join(storeDir, "meta", "ms-test", "packs");
    const packFiles = await fs.readdir(packsDir);
    expect(packFiles.length).toBeGreaterThanOrEqual(1);
    for (const pf of packFiles) {
      await fs.writeFile(path.join(packsDir, pf), new Uint8Array([0xde, 0xad, 0xbe, 0xef]));
    }
    const wRb = await makeTmp("morph-pb-ms-rb-");
    await writeFiles(wRb, filesV1, [{ path: "public/raw/a.txt", bytes: imgBytes }]);
    const restored = await restorePrebuildGeneratedAssetsForRevision({
      workspaceRoot: wRb,
      scope: "ms-test",
      revisionId: "rev-1",
      authoredPaths: new Set([...filesV1.map((f) => f.path), ...binV1.map((b) => b.path)]),
      cacheStore,
      blobStore,
    });
    expect(restored.status).toBe("restored");
    if (restored.status === "restored") {
      expect(restored.packsUsed).toBe(0);
      expect(restored.blobFallbacks).toBeGreaterThan(0);
    }
    expect(await fs.readFile(path.join(wRb, "public/out-b/card.txt"), "utf8")).toBe("Alpha|A:IMG1");
    expect(await fs.readFile(path.join(wRb, "public/out-c/s0.txt"), "utf8")).toBe("alpha#0");
    expect((await readGeneratedPrebuildPaths(wRb)).has("public/out-b/card.txt")).toBe(true);

    // 9) Mid-run failure in step B does NOT pollute rev-1 pointer
    const failB = makeMultiStepSite({
      stepBScript: `import fs from "node:fs"; fs.readFileSync("data.json"); throw new Error("STEP_B_BOOM");\n`,
    });
    const wFail = await makeTmp("morph-pb-ms-fail-");
    await writeFiles(wFail, failB, [{ path: "public/raw/a.txt", bytes: imgBytes }]);
    const failed = await ensurePrebuildGeneratedAssets({
      workspaceRoot: wFail,
      files: failB,
      binaryFiles: binV1,
      scope: "ms-test",
      revisionId: "rev-1", // must NOT overwrite valid rev-1!
      cacheStore,
      blobStore,
    });
    expect(failed.status).toBe("failed");
    const recAfterFail = await cacheStore.getRevisionRecord?.("ms-test", "rev-1");
    expect(recAfterFail?.compositeCacheKey).toBe(cold.cacheKey);
  });

  it("conservatively includes src/ in cacheKey when a script reads src/ or uses dynamic code", () => {
    const base = makeSampleSite({
      scriptText: `import fs from "node:fs";\nconst t = fs.readFileSync("src/pages/index.astro", "utf8");\n`,
    });
    const edited = makeSampleSite({
      pageText: `<h1>Changed</h1>\n`,
      scriptText: `import fs from "node:fs";\nconst t = fs.readFileSync("src/pages/index.astro", "utf8");\n`,
    });
    const k1 = computePrebuildGeneratedAssetsCacheKey({
      scripts: ["scripts/gen.mjs"],
      files: base,
      binaryFiles: [],
    });
    const k2 = computePrebuildGeneratedAssetsCacheKey({
      scripts: ["scripts/gen.mjs"],
      files: edited,
      binaryFiles: [],
    });
    expect(k1.dependsOnSrc).toBe(true);
    expect(k2.dependsOnSrc).toBe(true);
    expect(k1.cacheKey).not.toBe(k2.cacheKey);
  });

  it("fails closed on script error, child_process spawn attempt, or authored file overwrite without polluting cache", async () => {
    const storeDir = await makeTmp("morph-pb-fail-store-");
    const { blobStore, cacheStore } = createDiskPrebuildStores(storeDir);

    // a) child_process spawn blocked
    const wSpawn = await makeTmp("morph-pb-spawn-");
    const spawnFiles = makeSampleSite({
      scriptText: `import cp from "node:child_process";\ncp.execSync("echo hi");\n`,
    });
    await writeFiles(wSpawn, spawnFiles);
    const spawnRes = await ensurePrebuildGeneratedAssets({
      workspaceRoot: wSpawn,
      files: spawnFiles,
      scope: "fail-test",
      cacheStore,
      blobStore,
    });
    expect(spawnRes.status).toBe("failed");
    if (spawnRes.status === "failed") {
      expect(spawnRes.message).toMatch(/NATIVE_PREBUILD_SUBPROCESS_BLOCKED/);
    }

    // b) Authored file overwrite refused
    const wOverwrite = await makeTmp("morph-pb-ow-");
    const owFiles = makeSampleSite({
      scriptText: `import fs from "node:fs";\nfs.writeFileSync("src/pages/index.astro", "PWNED");\n`,
    });
    await writeFiles(wOverwrite, owFiles);
    const owRes = await ensurePrebuildGeneratedAssets({
      workspaceRoot: wOverwrite,
      files: owFiles,
      scope: "fail-test",
      cacheStore,
      blobStore,
    });
    expect(owRes.status).toBe("refused");
    if (owRes.status === "refused") {
      expect(owRes.code).toBe("PREBUILD_AUTHORED_FILE_OVERWRITE");
    }

    // c) Unsupported shell prebuild refused
    const wBad = await makeTmp("morph-pb-bad-");
    const badFiles = makeSampleSite({ prebuildCmd: "node scripts/gen.mjs && curl https://example.com" });
    await writeFiles(wBad, badFiles);
    const badRes = await ensurePrebuildGeneratedAssets({
      workspaceRoot: wBad,
      files: badFiles,
      scope: "fail-test",
      cacheStore,
      blobStore,
    });
    expect(badRes.status).toBe("refused");
    if (badRes.status === "refused") {
      expect(badRes.code).toBe("NATIVE_PREBUILD_UNSUPPORTED");
    }
  });

  it("keeps a reused workspace's outputs current across steps and complete in the cache", async () => {
    const root = await makeTmp("morph-prebuild-warm-");
    const stores = createDiskPrebuildStores(await makeTmp("morph-prebuild-warm-store-"));
    const site = (data: string, note = "") => [
      {
        path: "package.json",
        content: JSON.stringify({
          type: "module",
          scripts: { prebuild: "node scripts/a.mjs && node scripts/b.mjs" },
        }),
      },
      { path: "data/in.txt", content: data },
      {
        path: "scripts/a.mjs",
        content: `import fs from "node:fs";
fs.mkdirSync("public/a", { recursive: true });
fs.writeFileSync("public/a/one.txt", fs.readFileSync("data/in.txt", "utf8"));
`,
      },
      {
        // Leaves an output that already exists alone, as image generators do.
        path: "scripts/b.mjs",
        content: `import fs from "node:fs";
${note}
fs.mkdirSync("public/b", { recursive: true });
fs.writeFileSync("public/b/two.txt", "b:" + fs.readFileSync("public/a/one.txt", "utf8"));
if (!fs.existsSync("public/b/once.txt")) fs.writeFileSync("public/b/once.txt", "once");
`,
      },
    ];
    const run = async (workspaceRoot: string, files: ReturnType<typeof site>) => {
      await writeFiles(workspaceRoot, files);
      const result = await ensurePrebuildGeneratedAssets({
        workspaceRoot,
        files,
        scope: "warm",
        ...stores,
      });
      expect(["generated", "cache-hit"]).toContain(result.status);
    };
    const seen: string[] = [];
    const listed: boolean[] = [];
    for (const value of ["1", "2", "3", "4", "5"]) {
      await run(root, site(value));
      seen.push(await fs.readFile(path.join(root, "public/b/two.txt"), "utf8"));
      listed.push((await readGeneratedPrebuildPaths(root)).has("public/b/once.txt"));
    }
    expect.soft(seen).toEqual(["b:1", "b:2", "b:3", "b:4", "b:5"]);
    // Unlisted, a generated file would pass for one the author wrote.
    expect.soft(listed).toEqual([true, true, true, true, true]);
    // Step b changes, so it runs again beside its own earlier outputs; what it
    // caches must still fill an empty workspace.
    const edited = site("5", "// edited");
    await run(root, edited);
    const fresh = await makeTmp("morph-prebuild-fresh-");
    await run(fresh, edited);
    expect(await fs.readFile(path.join(fresh, "public/b/once.txt"), "utf8")).toBe("once");
  }, 60_000);

  describe("a workspace used again after the scripts changed", () => {
    const manifest = (prebuild?: string) => ({
      path: "package.json",
      content: JSON.stringify({ type: "module", scripts: prebuild ? { prebuild } : {} }),
    });
    const out = (name: string, content = name) =>
      `import fs from "node:fs"; import path from "node:path";
const to = "${name}"; fs.mkdirSync(path.dirname(to), { recursive: true }); fs.writeFileSync(to, "${content}");`;
    const scripts = [
      { path: "scripts/a.mjs", content: out("public/gen/a.txt") },
      { path: "scripts/b.mjs", content: out("public/gen/b.txt") },
      { path: "scripts/renamed.mjs", content: out("public/gen/renamed.txt") },
      { path: "scripts/half.mjs", content: `${out("public/gen/half.txt")} throw new Error("half");` },
      { path: "scripts/source.mjs", content: out("src/page.astro", "changed") },
      { path: "scripts/remove.mjs", content: 'import fs from "node:fs"; fs.rmSync("src/page.astro");' },
      { path: "scripts/public.mjs", content: out("public/logo.txt", "changed") },
      { path: "scripts/morph.mjs", content: out(".morph/config.mjs", "changed") },
      { path: "scripts/link.mjs", content: 'import fs from "node:fs"; fs.symlinkSync("/etc", "public/link");' },
      { path: "scripts/hang.mjs", content: `${out("public/gen/hang.txt")} setInterval(() => {}, 1000);` },
      { path: "src/page.astro", content: "<h1>Hello</h1>" },
      { path: "public/logo.txt", content: "logo" },
    ];
    const setup = async () => {
      const root = await makeTmp("morph-prebuild-reuse-");
      const stores = createDiskPrebuildStores(await makeTmp("morph-prebuild-reuse-store-"));
      await writeFiles(root, [...scripts, { path: ".morph/config.mjs", content: "own" }]);
      const run = async (
        prebuild?: string,
        extra: { path: string; content: string }[] = [],
        timeoutMs?: number,
      ) => {
        const files = [manifest(prebuild), ...scripts, ...extra];
        await writeFiles(root, [manifest(prebuild), ...extra]);
        return ensurePrebuildGeneratedAssets({
          workspaceRoot: root,
          files,
          scope: "reuse",
          ...stores,
          ...(timeoutMs ? { timeoutMs } : {}),
        });
      };
      const generated = async () =>
        (await fs.readdir(path.join(root, "public/gen")).catch(() => [])).sort();
      return { root, run, generated };
    };
    const both = "node scripts/a.mjs && node scripts/b.mjs";

    it.each([
      ["the prebuild is removed", undefined, []],
      ["it becomes a form Morph does not run", "npm run generate", []],
      ["one script is taken out", "node scripts/a.mjs", ["a.txt"]],
      ["an output is renamed", "node scripts/renamed.mjs", ["renamed.txt"]],
    ])("keeps no earlier output when %s", async (_case, prebuild, left) => {
      const { root, run, generated } = await setup();
      expect((await run(both)).status).toBe("generated");
      expect(await generated()).toEqual(["a.txt", "b.txt"]);
      // The author's own file beside them is never Morph's to remove.
      await fs.writeFile(path.join(root, "public/gen/mine.txt"), "mine");
      await run(prebuild);
      expect(await generated()).toEqual([...left, "mine.txt"].sort());
      expect((await run(both)).status).toBe("cache-hit");
      expect(await generated()).toEqual(["a.txt", "b.txt", "mine.txt"]);
    });

    it("keeps a generated file the author has since made their own", async () => {
      const { root, run } = await setup();
      await run("node scripts/a.mjs");
      await run(undefined, [{ path: "public/gen/a.txt", content: "authored" }]);
      expect(await fs.readFile(path.join(root, "public/gen/a.txt"), "utf8")).toBe("authored");
    });

    it.each([
      ["writes half and throws", "node scripts/a.mjs && node scripts/half.mjs", "failed"],
      ["overwrites a source file", "node scripts/a.mjs && node scripts/source.mjs", "refused"],
      ["removes a source file", "node scripts/remove.mjs", "refused"],
      ["overwrites a public file", "node scripts/public.mjs", "refused"],
      ["writes beside Morph's own files", "node scripts/morph.mjs", "refused"],
      ["adds a link", "node scripts/link.mjs", "refused"],
      ["never ends", "node scripts/a.mjs && node scripts/hang.mjs", "failed"],
    ])("puts the workspace back when a script %s, and works afterwards", async (_case, prebuild, status) => {
      const { root, run, generated } = await setup();
      const result = await run(prebuild, [], prebuild.includes("hang") ? 2_500 : undefined);
      expect(result.status).toBe(status);
      expect(await generated()).toEqual([]);
      expect(await fs.readFile(path.join(root, "src/page.astro"), "utf8")).toBe("<h1>Hello</h1>");
      expect(await fs.readFile(path.join(root, "public/logo.txt"), "utf8")).toBe("logo");
      expect(await fs.readFile(path.join(root, ".morph/config.mjs"), "utf8")).toBe("own");
      await expect(fs.lstat(path.join(root, "public/link"))).rejects.toThrow();
      expect(["generated", "cache-hit"]).toContain((await run(both)).status);
      expect(await generated()).toEqual(["a.txt", "b.txt"]);
    });

    it("runs a clean between two scripts, and never caches what passed through dist/", async () => {
      const { root, run } = await setup();
      const reads = {
        path: "scripts/reads.mjs",
        content: `import fs from "node:fs";
fs.mkdirSync("public/gen", { recursive: true });
fs.writeFileSync("public/gen/seen.txt", String(fs.existsSync("dist/x.txt")));`,
      };
      const writes = { path: "scripts/writes.mjs", content: out("dist/x.txt") };
      const seen = () => fs.readFile(path.join(root, "public/gen/seen.txt"), "utf8");
      const cleaned = "node scripts/writes.mjs && rm -rf dist && node scripts/reads.mjs";
      const kept = "node scripts/writes.mjs && node scripts/reads.mjs";
      for (const [prebuild, expected] of [
        [cleaned, "false"],
        [kept, "true"],
        [cleaned, "false"],
        [kept, "true"],
      ] as const) {
        expect((await run(prebuild, [reads, writes])).status).toBe("generated");
        expect(await seen()).toBe(expected);
      }
    });
  });
});
