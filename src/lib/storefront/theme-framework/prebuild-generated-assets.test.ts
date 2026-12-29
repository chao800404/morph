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

  it("covers first import, cache-hit reopen, ordinary src/ edit hit, image invalidation, script invalidation, and revision rollback", async () => {
    const storeDir = await makeTmp("morph-pb-store-");
    const { blobStore, cacheStore } = createDiskPrebuildStores(storeDir);
    const filesV1 = makeSampleSite();
    const imgV1Bytes = new TextEncoder().encode("IMG_V1");
    const imgV1Ref = [
      { path: "public/raw/a.txt", digest: sha256(imgV1Bytes), sizeBytes: imgV1Bytes.byteLength },
    ];

    // 1) First import: generates & caches
    const w1 = await makeTmp("morph-pb-w1-");
    await writeFiles(w1, filesV1, [{ path: "public/raw/a.txt", bytes: imgV1Bytes }]);
    const first = await ensurePrebuildGeneratedAssets({
      workspaceRoot: w1,
      files: filesV1,
      binaryFiles: imgV1Ref,
      scope: "cocktail-test",
      revisionId: "rev-1",
      cacheStore,
      blobStore,
    });
    expect(first.status).toBe("generated");
    if (first.status !== "generated") return;
    expect(first.dependsOnSrc).toBe(false);
    expect(first.generatedFiles.map((f) => f.path)).toEqual(["public/gen/out.txt"]);
    expect(first.r2Ops.puts).toBeGreaterThanOrEqual(2);
    expect(await fs.readFile(path.join(w1, "public/gen/out.txt"), "utf8")).toBe("GEN:IMG_V1");
    expect(await readGeneratedPrebuildPaths(w1)).toEqual(new Set(["public/gen/out.txt"]));

    // 2) Reopen in fresh workspace: cache hit, 0 script runs, 0 manifest/blob PUTs
    const w2 = await makeTmp("morph-pb-w2-");
    await writeFiles(w2, filesV1, [{ path: "public/raw/a.txt", bytes: imgV1Bytes }]);
    const hit = await ensurePrebuildGeneratedAssets({
      workspaceRoot: w2,
      files: filesV1,
      binaryFiles: imgV1Ref,
      scope: "cocktail-test",
      cacheStore,
      blobStore,
    });
    expect(hit.status).toBe("cache-hit");
    expect(hit.r2Ops.puts).toBe(0);
    expect(await fs.readFile(path.join(w2, "public/gen/out.txt"), "utf8")).toBe("GEN:IMG_V1");

    // 3) Ordinary edit inside src/pages/index.astro keeps cache valid
    const filesSrcEdited = makeSampleSite({ pageText: `<h1>Hello v2</h1>\n` });
    const w3 = await makeTmp("morph-pb-w3-");
    await writeFiles(w3, filesSrcEdited, [{ path: "public/raw/a.txt", bytes: imgV1Bytes }]);
    const srcEdit = await ensurePrebuildGeneratedAssets({
      workspaceRoot: w3,
      files: filesSrcEdited,
      binaryFiles: imgV1Ref,
      scope: "cocktail-test",
      cacheStore,
      blobStore,
    });
    expect(srcEdit.status).toBe("cache-hit");
    if (srcEdit.status === "cache-hit") {
      expect(srcEdit.cacheKey).toBe(first.cacheKey);
    }

    // 4) Modifying image source invalidates cache and regenerates updated output
    const imgV2Bytes = new TextEncoder().encode("IMG_V2");
    const imgV2Ref = [
      { path: "public/raw/a.txt", digest: sha256(imgV2Bytes), sizeBytes: imgV2Bytes.byteLength },
    ];
    const w4 = await makeTmp("morph-pb-w4-");
    await writeFiles(w4, filesV1, [{ path: "public/raw/a.txt", bytes: imgV2Bytes }]);
    const imgEdit = await ensurePrebuildGeneratedAssets({
      workspaceRoot: w4,
      files: filesV1,
      binaryFiles: imgV2Ref,
      scope: "cocktail-test",
      revisionId: "rev-2",
      cacheStore,
      blobStore,
    });
    expect(imgEdit.status).toBe("generated");
    if (imgEdit.status === "generated") {
      expect(imgEdit.cacheKey).not.toBe(first.cacheKey);
    }
    expect(await fs.readFile(path.join(w4, "public/gen/out.txt"), "utf8")).toBe("GEN:IMG_V2");

    // 5) Modifying generator script invalidates cache
    const scriptV2 = makeSampleSite({
      scriptText: `import fs from "node:fs";
import path from "node:path";
fs.mkdirSync(path.join(process.cwd(), "public/gen"), { recursive: true });
fs.writeFileSync(path.join(process.cwd(), "public/gen/out.txt"), "GEN_V2");
`,
    });
    const keyV2 = computePrebuildGeneratedAssetsCacheKey({
      scripts: ["scripts/gen.mjs"],
      files: scriptV2,
      binaryFiles: imgV2Ref,
    });
    expect(imgEdit.status).not.toBe("none");
    if (imgEdit.status === "none") throw new Error("expected non-none imgEdit status");
    expect(keyV2.cacheKey).not.toBe(imgEdit.cacheKey);

    // 6) Revision rollback restores rev-1 assets without re-running scripts
    const wRollback = await makeTmp("morph-pb-rb-");
    await writeFiles(wRollback, filesV1, [{ path: "public/raw/a.txt", bytes: imgV1Bytes }]);
    const restored = await restorePrebuildGeneratedAssetsForRevision({
      workspaceRoot: wRollback,
      scope: "cocktail-test",
      revisionId: "rev-1",
      authoredPaths: new Set([
        ...filesV1.map((f) => f.path),
        ...imgV1Ref.map((b) => b.path),
      ]),
      cacheStore,
      blobStore,
    });
    expect(restored.status).toBe("restored");
    if (restored.status === "restored") {
      expect(restored.cacheKey).toBe(first.cacheKey);
    }
    expect(await fs.readFile(path.join(wRollback, "public/gen/out.txt"), "utf8")).toBe("GEN:IMG_V1");
  });

  it("conservatively includes src/ in cacheKey when a script reads src/", () => {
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
    const { cacheKey } = computePrebuildGeneratedAssetsCacheKey({
      scripts: ["scripts/gen.mjs"],
      files: owFiles,
      binaryFiles: [],
    });
    expect(await cacheStore.getManifest("fail-test", cacheKey)).toBeNull();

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
});
