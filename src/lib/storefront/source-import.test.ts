import { expect, it, vi } from "vitest";
import JSZip from "jszip";
import {
  checkImportFramework,
  classify,
  folderEntries,
  IMPORT_INLINE_SINGLE_TEXT_BYTES,
  IMPORT_INLINE_TOTAL_TEXT_JSON_BYTES,
  IMPORT_MAX_TEXT_BLOB_FILE_BYTES,
  MAX_IMPORT_INLINE_TEXT_FILES,
  MAX_IMPORT_TEXT_FILES,
  planImport,
  planTextStorageSplit,
  reviewImport,
  utf8EncodedByteLength,
  validateImport,
  zipEntries,
} from "./source-import";
import { safeTextImportFix } from "./source-import-repair";
import {
  chooseImportTransportMode,
  D1_SAFE_MANIFEST_MAX_BYTES,
  estimateSerializedSourceManifestBytes,
  packStagedImportBatches,
  STAGED_IMPORT_SINGLE_FILE_THRESHOLD_BYTES,
} from "./source-import-client-plan";
import { commitImport } from "./service/source-import";
import {
  THEME_PUBLIC_LIMITS,
  THEME_SOURCE_ASSET_LIMITS,
} from "./theme-public-files";
import { THEME_SYNC_LIMITS } from "./local-dev/theme-sync/sync-protocol";
import {
  collectSiteMigrationFiles,
  DEFAULT_SITE_MIGRATIONS_DIR,
} from "./site-bindings/site-d1-migration-files";
const file = (path: string, bytes = new Uint8Array([65])) => ({
  path,
  read: async () => bytes,
});
it("strips one wrapper without unwrapping a forbidden directory", async () => {
  const skipped = [
    "node_modules/a",
    ".git/b",
    "dist/c",
    ".cloudflare/output/x",
    "src/a.svgz",
    ".astro/d",
    ".wrangler/e",
    ".env.local",
    "src/.dev.vars.test",
    ".DS_Store",
    "__MACOSX/x",
    "../escape",
    "__entry.tsx",
  ];
  const plan = await planImport(
    [".npmrc", "src/a.ts", ...skipped].map((p) => file("網站 原始碼/" + p)),
  );
  expect(plan.files.map((f) => f.path)).toEqual([".npmrc", "src/a.ts"]);
  expect(plan.skipped).toHaveLength(skipped.length);
  expect(classify("src/.ENV.production")).toBeNull();
  await expect(planImport([file("dist/foo")])).rejects.toThrow();
});
it("refuses bad encoding and quotas with paths", async () => {
  await expect(
    planImport([file("bad.ts", new Uint8Array([255]))]),
  ).rejects.toThrow("bad.ts");
  expect(() =>
    validateImport([
      { path: "public/x.png", size: THEME_PUBLIC_LIMITS.maxFileBytes + 1 },
    ]),
  ).toThrow("public/x.png");
  expect(() =>
    validateImport(
      Array.from({ length: 5001 }, (_, i) => ({ path: i + ".ts", size: 1 })),
    ),
  ).toThrow("5000.ts");
  // One commit's subrequests stay bounded (source-import-scale.integration.test.ts).
  expect(() =>
    validateImport(
      Array.from({ length: MAX_IMPORT_TEXT_FILES + 1 }, (_, i) => ({
        path: i + ".ts",
        size: 1,
      })),
    ),
  ).toThrow(MAX_IMPORT_TEXT_FILES + ".ts");
});
it("rejects forged paths and stale bases before any write", async () => {
  const saveFilesBatch = vi.fn();
  const store = {
    saveFilesBatch,
    getWorkspaceSnapshotWithGeneration: async () => ({
      sourceGeneration: 2,
      entries: [],
    }),
  };
  for (const path of [
    ".env",
    "nested/.dev.vars.production",
    "../x",
    "safe.ts",
  ]) {
    await expect(
      commitImport(
        store,
        {
          storefrontId: "s",
          themeId: "t",
          expectedSourceGeneration: path === "safe.ts" ? 1 : 2,
          files: [{ path, content: "x" }],
        },
        "actor",
      ),
    ).rejects.toThrow(path);
  }
  expect(saveFilesBatch).not.toHaveBeenCalled();
});
it("refuses to replace a workspace that still holds the legacy manifest", async () => {
  // Every other write path refuses deleting morph.theme.json; the replace
  // would delete it as a file the zip does not name.
  const saveFilesBatch = vi.fn(async () => ({ sourceGeneration: 3 }));
  const store = {
    saveFilesBatch,
    getWorkspaceSnapshotWithGeneration: async () => ({
      sourceGeneration: 2,
      entries: [
        { id: "m", path: "morph.theme.json", version: 1, content: "{}" },
        { id: "a", path: "src/a.ts", version: 1, content: "a" },
      ],
    }),
  };
  await expect(
    commitImport(
      store as never,
      {
        storefrontId: "s",
        themeId: "t",
        expectedSourceGeneration: 2,
        files: [{ path: "src/a.ts", content: "b" }],
      },
      "actor",
    ),
  ).rejects.toThrow("morph.theme.json");
  expect(saveFilesBatch).not.toHaveBeenCalled();
});
it("imports src SVG as text, as sync does, and names a compressed one as skipped", async () => {
  const svg = new TextEncoder().encode(
    '<svg xmlns="http://www.w3.org/2000/svg"/>',
  );
  const plan = await planImport([
    file("site/src/icon.svg", svg),
    file("site/src/icon.svgz", new Uint8Array([0x1f, 0x8b])),
    file("site/src/a.ts"),
  ]);
  expect(classify("src/icon.svg")).toBe("text");
  expect(plan.files).toContainEqual(
    expect.objectContaining({
      path: "src/icon.svg",
      content: new TextDecoder().decode(svg),
    }),
  );
  expect(plan.skipped).toEqual(["site/src/icon.svgz"]);
});
it("keeps a lone Theme directory in place and strips only a real wrapper", async () => {
  const paths = async (names: string[]) =>
    (await planImport(names.map((n) => file(n)))).files.map((f) => f.path);
  expect(await paths(["src/a.ts", "src/b.ts"])).toEqual([
    "src/a.ts",
    "src/b.ts",
  ]);
  expect(await paths(["migrations/0001_a.sql"])).toEqual([
    "migrations/0001_a.sql",
  ]);
  // A project folder that happens to be named src: its package.json says so.
  expect(await paths(["src/package.json", "src/src/a.ts"])).toEqual([
    "package.json",
    "src/a.ts",
  ]);
});
it("lands migrations where the site D1 migration runner reads them", async () => {
  const sql = new TextEncoder().encode("CREATE TABLE a (id INTEGER);");
  const plan = await planImport([
    file("site/package.json"),
    file("site/migrations/0001_auth.sql", sql),
    file("site/migrations/0002_inquiry.sql", sql),
  ]);
  const collected = await collectSiteMigrationFiles(
    plan.files.map((f) => ({
      path: f.path,
      content: "content" in f ? f.content : null,
    })),
    DEFAULT_SITE_MIGRATIONS_DIR,
  );
  expect(collected.ok && collected.files.map((f) => f.name)).toEqual([
    "0001_auth.sql",
    "0002_inquiry.sql",
  ]);
});
it("preserves the recorded framework", () => {
  expect(() =>
    checkImportFramework(null, [{ path: "astro.config.mjs" }]),
  ).toThrow("Astro");
  expect(() =>
    checkImportFramework("astro", [{ path: "astro.config.ts" }]),
  ).not.toThrow();
});

it("lists repository pictures as skipped without inflating them or dropping source assets", async () => {
  const paths = ["site/.github/assets/demo.webp", "site/_report.PNG"];
  const plan = await planImport([
    ...paths.map((path) => ({
      path,
      read: async () => {
        throw new Error("unexpected read");
      },
    })),
    file("site/src/index.ts"),
    file("site/.github/workflows/build.yml"),
  ]);
  expect(plan.skipped).toEqual(paths);
  expect(plan.files.map((f) => f.path)).toEqual([
    "src/index.ts",
    ".github/workflows/build.yml",
  ]);
  expect(classify("src/favicon.ico")).toBe("binary");
  expect(classify("public/favicon.ico")).toBe("binary");
  expect(classify("src/.private/icon.ico")).toBeNull();
});

it("reports JPEG bytes under a PNG name and does not rewrite the file", async () => {
  await expect(
    planImport([
      file("src/banner.png", new Uint8Array([255, 216, 255, 224, 0, 16])),
    ]),
  ).rejects.toThrow(/src\/banner.png.*JPEG/);
});

const svgBody =
  '<svg xmlns="http://www.w3.org/2000/svg"><path d="M0 0"/></svg>';
const svgFile = (name: string, content: string) =>
  file("public/" + name + ".svg", new TextEncoder().encode(content));

it("reviews every file once and fixes only recognized SVG declarations", async () => {
  const { reviewImport } = await import("./source-import");
  const inputs = [
    file("index.ts"),
    svgFile("one", "<!DOCTYPE svg>" + svgBody),
    svgFile("two", "<!DOCTYPE svg>" + svgBody),
  ];
  const reads = inputs.map((entry) => vi.spyOn(entry, "read"));
  const review = await reviewImport(inputs);
  if (!("issues" in review)) throw Error("expected issues");
  expect(review.issues.map((issue) => issue.path)).toEqual([
    "public/one.svg",
    "public/two.svg",
  ]);
  const fixed = await review.repair();
  if (!("files" in fixed)) throw Error("expected repairs");
  expect(fixed.files.map((f) => f.path)).toEqual(inputs.map((f) => f.path));
  for (const f of fixed.files)
    if ("read" in f)
      expect(new TextDecoder().decode(await f.read())).toBe(svgBody);
  for (const read of reads) expect(read).toHaveBeenCalledTimes(1);
});

it("never returns a partial import after collecting unsafe files and fixing safe ones", async () => {
  const { reviewImport } = await import("./source-import");
  const review = await reviewImport([
    svgFile("clean", "<!DOCTYPE svg>" + svgBody),
    svgFile("entity", '<!DOCTYPE svg [<!ENTITY x "abc">]>' + svgBody),
    svgFile(
      "script",
      "<!DOCTYPE svg>" + svgBody.replace("<path", "<script/> <path"),
    ),
    svgFile(
      "system",
      '<!DOCTYPE svg SYSTEM "https://example.org/evil">' + svgBody,
    ),
    file("bad.ts", new Uint8Array([255])),
    file("src/bad.png", new Uint8Array([255, 216, 255, 224, 0, 16])),
  ]);
  if (!("issues" in review)) throw Error("unexpected pass");
  expect(review.issues).toHaveLength(6);
  expect(review.issues.filter((i) => i.fix).map((i) => i.path)).toEqual([
    "public/clean.svg",
  ]);
  const repaired = await review.repair();
  expect(repaired).not.toHaveProperty("files");
  if ("issues" in repaired) expect(repaired.issues).toHaveLength(5);
});

it("checks JPEG dimensions before decoding and rejects an unsuccessful conversion", async () => {
  const { reviewImport } = await import("./source-import");
  const frame = (size: number) =>
    new Uint8Array([
      255,
      216,
      255,
      192,
      0,
      17,
      8,
      size,
      1,
      size,
      1,
      3,
      1,
      17,
      0,
      2,
      17,
      0,
      3,
      17,
      0,
      255,
      217,
    ]);
  const review = await reviewImport([
    file("src/oversized.png", frame(100)),
    file("src/truncated.png", frame(0)),
  ]);
  if (!("issues" in review)) throw Error("expected review");
  expect(review.issues.filter((i) => i.fix).map((i) => i.path)).toEqual([
    "src/truncated.png",
  ]);
  const decode = vi.fn(async () => {
    throw Error("damaged");
  });
  vi.stubGlobal("createImageBitmap", decode);
  try {
    const [a, b] = await Promise.all([review.repair(), review.repair()]);
    expect(decode).toHaveBeenCalledTimes(1);
    expect(a).toBe(b);
    expect(a).not.toHaveProperty("files");
    if ("issues" in a)
      expect(a.issues.map((i) => i.path)).toEqual([
        "src/oversized.png",
        "src/truncated.png",
      ]);
  } finally {
    vi.unstubAllGlobals();
  }
});

it("rejects conflicting binary names and stops reading on import limits", async () => {
  const { reviewImport } = await import("./source-import");
  const conflict = await reviewImport([
    svgFile("Icon", svgBody),
    svgFile("icon", svgBody),
  ]);
  expect(conflict).toMatchObject({ issues: [{ path: "public/icon.svg" }] });
  const next = vi.fn(async () => new Uint8Array());
  // Separated ceilings: src/ build inputs allow up to 64 MiB while public/
  // stays bound to Cloudflare's 25 MiB per-asset output limit.
  await expect(
    reviewImport([
      file("src/big.jpg", new Uint8Array(THEME_SOURCE_ASSET_LIMITS.maxFileBytes + 1)),
      { path: "src/later.ts", read: next },
    ]),
  ).rejects.toThrow("src/big.jpg");
  expect(next).not.toHaveBeenCalled();
  await expect(
    reviewImport([
      file("public/big.jpg", new Uint8Array(THEME_PUBLIC_LIMITS.maxFileBytes + 1)),
      { path: "src/later.ts", read: next },
    ]),
  ).rejects.toThrow("public/big.jpg");
  expect(next).not.toHaveBeenCalled();
});

it("skips repository demonstration media and preserves WebM audio outside public", async () => {
  expect(classify("docs/media/demo.mp4")).toBeNull();
  expect(classify("docs/reviews/report.png")).toBeNull();
  expect(classify("docs/media/demo.md")).toBe("text");
  expect(classify("public/content/intro.webm")).toBe("binary");
  expect(classify("assets/audio/lesson/intro.webm")).toBe("binary");
  expect(classify("assets/audio/.private/intro.webm")).toBeNull();
});

it("keeps TanStack optional locale and parameter routes in imported projects", async () => {
  const paths = [
    "src/routes/{-$lang}.tsx",
    "src/routes/{-$lang}/index.tsx",
    "src/routes/badge/{$username}[.]png.ts",
    "src/routes/{-$lang}/league/$code.tsx",
  ];
  const plan = await planImport(["package.json", ...paths].map((p) => file("site/" + p)));
  expect(plan.files.map((f) => f.path)).toEqual(["package.json", ...paths]);
  expect(plan.skipped).toEqual([]);
  for (const invalid of [
    "public/{$id}.png", "src/assets/{-$lang}.ts", "src/routes/{x,y}.tsx",
    "src/routes/{-$lang}/../secret.ts", "src/routes/{-$lang}/node_modules/a.ts",
    "src/routes/{$(id)}.tsx", "src/routes/{-$lang}.json",
  ]) expect(classify(invalid)).toBeNull();
});

it("keeps Astro components in directories joined with an ampersand", async () => {
  const path = "src/components/sections/navbar&footer/Navbar.astro";
  const plan = await planImport([file("package.json"), file(path)]);
  expect(plan.files.map((f) => f.path)).toContain(path);
  expect(plan.skipped).toEqual([]);
  expect(classify("src/a&&b/File.astro")).toBeNull();
  expect(classify("public/foo&bar.svg")).toBeNull();
  expect(classify("src/a&b/../File.astro")).toBeNull();
});

const folderFile = (relPath: string, bytes: Uint8Array) => ({
  webkitRelativePath: relPath,
  name: relPath.split("/").pop() ?? relPath,
  arrayBuffer: async () => new Uint8Array(bytes).buffer,
});

it("reports single text file > 1 MiB with actual size, limit, and path without reading later entries", async () => {
  const oversizedBytes = new Uint8Array(THEME_SYNC_LIMITS.maxFileBytes + 262_144); // 1.25 MiB
  oversizedBytes.fill(97);
  const laterRead = vi.fn(async () => new Uint8Array([97]));
  let err: unknown;
  try {
    await reviewImport([
      file("site/src/data/en.json", oversizedBytes),
      { path: "site/src/later.ts", read: laterRead },
    ]);
  } catch (e) {
    err = e;
  }
  expect(err).toBeInstanceOf(Error);
  const msg = (err as Error).message;
  expect(msg).toMatch(/Single text file exceeds/i);
  expect(msg).toContain("src/data/en.json");
  expect(msg).toContain("1.25 MiB (1,310,720 bytes)");
  expect(msg).toContain("1.00 MiB (1,048,576 bytes)");
  expect(msg).not.toMatch(/Total text size/i);
  expect(laterRead).not.toHaveBeenCalled();

  // Also check folderEntries and validateImport.
  await expect(
    reviewImport(folderEntries([folderFile("site\\src\\data\\en.json", oversizedBytes)])),
  ).rejects.toThrow(/Single text file exceeds.*1\.00 MiB \(1,048,576 bytes\).*src\/data\/en\.json.*1\.25 MiB \(1,310,720 bytes\)/s);

  expect(() =>
    validateImport([{ path: "src/data/en.json", size: oversizedBytes.length }]),
  ).toThrow(/Single text file exceeds.*1\.00 MiB \(1,048,576 bytes\).*src\/data\/en\.json.*1\.25 MiB \(1,310,720 bytes\)/s);
});

it("distinguishes cumulative text > 8 MiB from single-file size in ZIP, folder, and commitImport", async () => {
  const chunkSize = 905 * 1024;
  const smallCrossingSize = 80 * 1024;
  const chunkBytes = new Uint8Array(chunkSize).fill(97);
  const liveBytes = new Uint8Array(smallCrossingSize).fill(98);
  const expectedTotal = 9 * chunkSize + smallCrossingSize;

  // 1. Entry[] direct check + single-pass read stop invariant
  const laterRead = vi.fn(async () => new Uint8Array([99]));
  const entries = [
    ...Array.from({ length: 9 }, (_, i) =>
      file(`site/docs/chunk-${String(i).padStart(2, "0")}.json`, chunkBytes),
    ),
    file("site/docs/reviews/live.json", liveBytes),
    { path: "site/src/later.ts", read: laterRead },
  ];
  let entryMsg = "";
  try {
    await reviewImport(entries);
  } catch (e) {
    entryMsg = (e as Error).message;
  }
  expect(entryMsg).toMatch(/Total text size exceeds/i);
  expect(entryMsg).toContain("(stopped early)");
  expect(entryMsg).toContain("scanned across 10 text files so far");
  expect(entryMsg).toContain("Largest scanned text files so far:");
  expect(entryMsg).not.toMatch(/The text file is too large/i);
  expect(entryMsg).not.toMatch(/Single text file/i);
  expect(entryMsg).toContain("8.00 MiB (8,388,608 bytes)");
  expect(entryMsg).toContain("docs/reviews/live.json");
  expect(entryMsg).toContain("80.0 KiB (81,920 bytes)");
  expect(entryMsg).toContain("docs/chunk-00.json");
  expect(entryMsg).toContain("905.0 KiB (926,720 bytes)");
  expect(laterRead).not.toHaveBeenCalled();

  // 2. Real ZIP archive via zipEntries
  const zip = new JSZip();
  for (let i = 0; i < 9; i += 1) {
    zip.file(`site/docs/chunk-${String(i).padStart(2, "0")}.json`, chunkBytes);
  }
  zip.file("site/docs/reviews/live.json", liveBytes);
  const archive = await zip.generateAsync({ type: "arraybuffer" });
  await expect(reviewImport(await zipEntries(archive))).rejects.toThrow(
    /Total text size exceeds.*8\.00 MiB \(8,388,608 bytes\) limit \(stopped early\): .*scanned across .* so far.*docs\/reviews\/live\.json.*Largest scanned text files so far:.*docs\/chunk-00\.json/s,
  );

  // 3. Folder import via folderEntries
  const folderList = [
    ...Array.from({ length: 9 }, (_, i) =>
      folderFile(`site/docs/chunk-${String(i).padStart(2, "0")}.json`, chunkBytes),
    ),
    folderFile("site/docs/reviews/live.json", liveBytes),
  ];
  await expect(reviewImport(folderEntries(folderList))).rejects.toThrow(
    /Total text size exceeds.*8\.00 MiB \(8,388,608 bytes\) limit \(stopped early\): .*scanned across .* so far.*docs\/reviews\/live\.json.*Largest scanned text files so far:.*docs\/chunk-00\.json/s,
  );

  // 4. Server commitImport stays atomic (never calls saveFilesBatch) and reports exact total
  const saveFilesBatch = vi.fn();
  const store = {
    saveFilesBatch,
    getWorkspaceSnapshotWithGeneration: async () => ({
      sourceGeneration: 1,
      entries: [],
    }),
  };
  let commitMsg = "";
  try {
    await commitImport(
      store,
      {
        storefrontId: "s",
        themeId: "t",
        expectedSourceGeneration: 1,
        files: [
          ...Array.from({ length: 9 }, (_, i) => ({
            path: `docs/chunk-${String(i).padStart(2, "0")}.json`,
            content: "a".repeat(chunkSize),
          })),
          { path: "docs/reviews/live.json", content: "b".repeat(smallCrossingSize) },
        ],
      },
      "actor",
    );
  } catch (e) {
    commitMsg = (e as Error).message;
  }
  expect(commitMsg).toMatch(/Total text size exceeds/i);
  expect(commitMsg).not.toContain("stopped early");
  expect(commitMsg).not.toContain("scanned across");
  expect(commitMsg).toContain("Largest text files:");
  expect(commitMsg).toContain(expectedTotal.toLocaleString("en-US"));
  expect(commitMsg).toContain("docs/reviews/live.json");
  expect(commitMsg).toContain("docs/chunk-00.json");
  expect(saveFilesBatch).not.toHaveBeenCalled();

  // validateImport full-set check must NOT carry partial-scan phrasing
  let fullMsg = "";
  try {
    validateImport([
      ...Array.from({ length: 9 }, (_, i) => ({
        path: `docs/chunk-${String(i).padStart(2, "0")}.json`,
        size: chunkSize,
      })),
      { path: "docs/reviews/live.json", size: smallCrossingSize },
    ]);
  } catch (e) {
    fullMsg = (e as Error).message;
  }
  expect(fullMsg).toMatch(/Total text size exceeds/i);
  expect(fullMsg).not.toContain("stopped early");
  expect(fullMsg).not.toContain("scanned across");
  expect(fullMsg).toContain("Largest text files:");
  expect(fullMsg).toContain(expectedTotal.toLocaleString("en-US"));
});

it("reports exact importable file counts > 5,000, stops reading, and ignores duplicate paths when counting", async () => {
  const pngHeader = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
  // 5,000 unique importable files (3,000 binary + 2,000 text) + 2 duplicates must NOT trigger the 5,000-file count error.
  const dupEntries = [
    ...Array.from({ length: 3000 }, (_, i) =>
      file(`public/img/a-${i}.png`, pngHeader),
    ),
    ...Array.from({ length: 2000 }, (_, i) => file(`src/f-${i}.ts`)),
    file("src/f-0.ts"),
    file("src/f-1.ts"),
  ];
  const dupReview = await reviewImport(dupEntries);
  expect("issues" in dupReview).toBe(true);
  if ("issues" in dupReview) {
    expect(dupReview.issues.map((i) => i.path)).toContain("src/f-0.ts");
    expect(dupReview.issues.map((i) => i.path)).toContain("src/f-1.ts");
  }

  // 5,005 unique importable files + 1 skipped file must report 5,005 (not 5,006), limit 5,000, and top dir.
  const readSpy = vi.fn(async () => new Uint8Array([65]));
  const tooMany = [
    file("dist/ignored.js"),
    ...Array.from({ length: 3000 }, (_, i) =>
      file(`public/img/a-${i}.png`, pngHeader),
    ),
    ...Array.from({ length: 2005 }, (_, i) =>
      i < 2000
        ? file(`src/gen/f-${i}.ts`)
        : { path: `src/gen/f-${i}.ts`, read: readSpy },
    ),
  ];
  let countMsg = "";
  try {
    await reviewImport(tooMany);
  } catch (e) {
    countMsg = (e as Error).message;
  }
  expect(countMsg).toMatch(/Too many files/i);
  expect(countMsg).toContain("5,005");
  expect(countMsg).toContain("5,000");
  expect(countMsg).toContain("src/gen/f-2000.ts");
  expect(countMsg).toContain("public/img");
  expect(readSpy).not.toHaveBeenCalled();

  expect(() =>
    validateImport([
      ...Array.from({ length: 3005 }, (_, i) => ({
        path: `public/img/p-${i}.png`,
        size: 1,
      })),
      ...Array.from({ length: 2000 }, (_, i) => ({
        path: `src/a/f-${i}.ts`,
        size: 1,
      })),
    ]),
  ).toThrow(/5,005.*5,000.*src\/a\/f-1995\.ts.*public\/img/s);
});

it("reports exact text file count > 2,000 without reading the 2,001st text file", async () => {
  const extraRead = vi.fn(async () => new Uint8Array([65]));
  const entries = [
    file("public/logo.png", new Uint8Array([137, 80, 78, 71])),
    file("dist/ignored.js"),
    ...Array.from({ length: MAX_IMPORT_TEXT_FILES }, (_, i) =>
      file(`docs/notes/n-${i}.md`),
    ),
    ...Array.from({ length: 5 }, (_, i) => ({
      path: `docs/notes/extra-${i}.md`,
      read: extraRead,
    })),
  ];
  let msg = "";
  try {
    await reviewImport(entries);
  } catch (e) {
    msg = (e as Error).message;
  }
  expect(msg).toMatch(/Too many text files/i);
  expect(msg).toContain("2,005");
  expect(msg).toContain("2,000");
  expect(msg).toContain("docs/notes/extra-0.md");
  expect(msg).toContain("docs/notes");
  expect(extraRead).not.toHaveBeenCalled();

  expect(() =>
    validateImport(
      Array.from({ length: MAX_IMPORT_TEXT_FILES + 5 }, (_, i) => ({
        path: `docs/notes/n-${i}.md`,
        size: 1,
      })),
    ),
  ).toThrow(/Too many text files.*2,005.*2,000.*docs\/notes\/n-2000\.md.*docs\/notes/s);
});

it("distinguishes single binary file > 25 MiB from total binary size > 1 GiB", async () => {
  const singleBytes = new Uint8Array(THEME_PUBLIC_LIMITS.maxFileBytes + 1024);
  const laterRead = vi.fn(async () => new Uint8Array([1]));
  let singleMsg = "";
  try {
    await reviewImport([
      file("public/huge.bin", singleBytes),
      { path: "public/later.bin", read: laterRead },
    ]);
  } catch (e) {
    singleMsg = (e as Error).message;
  }
  expect(singleMsg).toMatch(/Single binary file exceeds/i);
  expect(singleMsg).toContain("public/huge.bin");
  expect(singleMsg).toContain("25.00 MiB (26,214,400 bytes)");
  expect(laterRead).not.toHaveBeenCalled();

  // validateImport: single file > 25 MiB AND cumulative > 1 GiB
  expect(() =>
    validateImport([
      { path: "public/huge.bin", size: THEME_PUBLIC_LIMITS.maxFileBytes + 1 },
    ]),
  ).toThrow(/Single binary file exceeds.*25\.00 MiB \(26,214,400 bytes\).*public\/huge\.bin/s);

  const chunk = 20 * 1024 * 1024;
  // reviewImport early-stop check without allocating 1 GiB of memory: only .length is read before refusing.
  const laterBinaryRead = vi.fn(async () => new Uint8Array([1]));
  let binaryPartialMsg = "";
  try {
    await reviewImport([
      ...Array.from({ length: 52 }, (_, i) => ({
        path: `public/v-${String(i).padStart(2, "0")}.png`,
        read: async () => ({ length: chunk }) as unknown as Uint8Array,
      })),
      { path: "public/later.png", read: laterBinaryRead },
    ]);
  } catch (e) {
    binaryPartialMsg = (e as Error).message;
  }
  expect(binaryPartialMsg).toMatch(/Total binary size exceeds/i);
  expect(binaryPartialMsg).toContain("(stopped early)");
  expect(binaryPartialMsg).toContain("scanned across 52 binary files so far");
  expect(binaryPartialMsg).toContain("Largest scanned binary files so far:");
  expect(binaryPartialMsg).toContain("public/v-51.png");
  expect(binaryPartialMsg).toContain("public/v-00.png");
  expect(laterBinaryRead).not.toHaveBeenCalled();

  let binaryFullMsg = "";
  try {
    validateImport([
      ...Array.from({ length: 52 }, (_, i) => ({
        path: `public/v-${String(i).padStart(2, "0")}.png`,
        size: chunk,
      })),
      { path: "public/tiny-cross.png", size: 1024 },
    ]);
  } catch (e) {
    binaryFullMsg = (e as Error).message;
  }
  expect(binaryFullMsg).toMatch(/Total binary size exceeds/i);
  expect(binaryFullMsg).toContain("1.00 GiB (1,073,741,824 bytes)");
  expect(binaryFullMsg).toContain("public/v-51.png");
  expect(binaryFullMsg).toContain("public/v-00.png");
  expect(binaryFullMsg).not.toContain("stopped early");
  expect(binaryFullMsg).not.toContain("scanned across");
  expect(binaryFullMsg).toContain("Largest binary files:");
});

it("splits large sites with 1 MiB / 6 MiB JSON-serialized budget while keeping core code and normal sites inline", async () => {
  // Normal site stays 100% inline (0 utf8-blob files).
  const normal = planTextStorageSplit([
    { path: "src/pages/index.astro", size: 2000, content: "a".repeat(2000) },
    { path: "src/data/site.json", size: 5000, content: "b".repeat(5000) },
  ]);
  expect(normal.textBlobPaths.size).toBe(0);
  expect(normal.inlinePaths.size).toBe(2);

  // JSON escaping pushes raw bytes under 6 MiB over 6 MiB serialized JSON budget -> spills data file first, core stays inline.
  const escapedChunk = '"'.repeat(1_000_000); // 1 MB raw, ~2 MB JSON-escaped!
  const escaped = planTextStorageSplit([
    { path: "package.json", size: 100, content: "{}" },
    { path: "src/pages/index.astro", size: 1000, content: "x".repeat(1000) },
    { path: "docs/reviews/a.json", size: 1_000_000, content: escapedChunk },
    { path: "docs/reviews/b.json", size: 1_000_000, content: escapedChunk },
    { path: "docs/reviews/c.json", size: 1_000_000, content: escapedChunk },
    { path: "docs/reviews/d.json", size: 1_000_000, content: escapedChunk },
  ]);
  expect(escaped.inlinePaths.has("package.json")).toBe(true);
  expect(escaped.inlinePaths.has("src/pages/index.astro")).toBe(true);
  expect(escaped.textBlobPaths.size).toBeGreaterThan(0);
  expect(escaped.inlineJsonBytes).toBeLessThanOrEqual(
    IMPORT_INLINE_TOTAL_TEXT_JSON_BYTES,
  );

  // Large-site reviewImport keeps > 1 MiB necessary data files as byte readers (never silently excluded),
  // provides directory breakdown, and excludes only explicitly requested prefixes.
  const bigData = new Uint8Array(IMPORT_INLINE_SINGLE_TEXT_BYTES + 200_000).fill(97);
  const reviewAll = await reviewImport(
    [
      file("src/pages/index.astro", new TextEncoder().encode("<div/>")),
      file("src/data/i18n/en.json", bigData),
      file("docs/reviews/note.json", new TextEncoder().encode("{}")),
    ],
    undefined,
    { mode: "large-site" },
  );
  if ("issues" in reviewAll) throw Error("expected ready import");
  expect(reviewAll.files.map((f) => f.path)).toEqual([
    "src/pages/index.astro",
    "src/data/i18n/en.json",
    "docs/reviews/note.json",
  ]);
  expect(reviewAll.excluded).toBeUndefined();
  expect(reviewAll.textStoragePlan?.textBlobPaths.has("src/data/i18n/en.json")).toBe(true);
  expect(reviewAll.textStoragePlan?.inlinePaths.has("src/pages/index.astro")).toBe(true);
  expect(reviewAll.directoryBreakdown?.some((d) => d.prefix === "docs/reviews/")).toBe(true);
  const enEntry = reviewAll.files.find((f) => f.path === "src/data/i18n/en.json")!;
  expect("read" in enEntry).toBe(true);

  const reviewOptOut = await reviewImport(
    [
      file("src/pages/index.astro", new TextEncoder().encode("<div/>")),
      file("src/data/i18n/en.json", bigData),
      file("docs/reviews/note.json", new TextEncoder().encode("{}")),
    ],
    undefined,
    { mode: "large-site", excludePrefixes: ["docs/reviews/"] },
  );
  if ("issues" in reviewOptOut) throw Error("expected ready import");
  expect(reviewOptOut.files.map((f) => f.path)).toEqual([
    "src/pages/index.astro",
    "src/data/i18n/en.json",
  ]);
  expect(reviewOptOut.excluded?.map((f) => f.path)).toEqual(["docs/reviews/note.json"]);

  // Single text file > 25 MiB still refused in large-site mode.
  await expect(
    reviewImport(
      [
        {
          path: "src/data/huge.json",
          read: async () =>
            ({ length: IMPORT_MAX_TEXT_BLOB_FILE_BYTES + 1 }) as unknown as Uint8Array,
        },
      ],
      undefined,
      { mode: "large-site" },
    ),
  ).rejects.toThrow("src/data/huge.json");
});

it("computes exact JSON-serialized byte length for quotes, backslashes, control chars, and Unicode without JSON.stringify", () => {
  const pathA = 'src/data/a"b\\c\n中.json';
  const pathB = 'src/data/b\t\r🚀.json';
  // Each file stays under the 1 MiB single-file limit while 6 * rawSum exceeds 6 MiB, hitting the exact counter branch.
  const unit = 'quote" slash\\ tab\t nl\n cr\r ctrl\u0001\u001f CJK中文 emoji🚀';
  const contentA = unit.repeat(10_000);
  const contentB = unit.repeat(10_000);
  const plan = planTextStorageSplit([
    { path: pathA, size: utf8EncodedByteLength(contentA), content: contentA },
    { path: pathB, size: utf8EncodedByteLength(contentB), content: contentB },
  ]);
  const expected =
    utf8EncodedByteLength(JSON.stringify({ path: pathA, content: contentA })) +
    1 +
    utf8EncodedByteLength(JSON.stringify({ path: pathB, content: contentB })) +
    1;
  expect(plan.textBlobPaths.size).toBe(0);
  expect(plan.inlineJsonBytes).toBe(expected);
});

it("caps inline text files at 2,000 in large-site mode so 5,000-file commits stay under Worker subrequest limits", () => {
  const files = Array.from({ length: 2500 }, (_, i) => ({
    path: `src/data/item-${String(i).padStart(4, "0")}.json`,
    size: 16,
    content: `{"i":${i}}`,
  }));
  const plan = planTextStorageSplit(files);
  expect(plan.inlinePaths.size).toBe(MAX_IMPORT_INLINE_TEXT_FILES);
  expect(plan.textBlobPaths.size).toBe(500);
});

it("offers opt-in NUL-to-\\u0000 repair only when every NUL byte lies inside JS/TS string or template literals", async () => {
  const validSource = [
    "export function keys(a: string, b: string) {",
    '  const x = "foo\0bar";',
    "  const y = 'baz\0qux';",
    "  const z = `${a}\0${b}`;",
    "  const nested = `${({ k: `inner\0val` }).k}`;",
    "  return [x, y, z, nested];",
    "}",
  ].join("\n");
  const fix = safeTextImportFix("src/lib/keys.ts", validSource);
  expect(fix).toBeDefined();
  expect(fix!.label).toContain("4 literal NUL bytes");
  expect(fix!.label).toContain("lines 2, 3, 4, 5");
  const repaired = new TextDecoder("utf-8", { fatal: true }).decode(
    await fix!.apply(),
  );
  expect(repaired.includes("\0")).toBe(false);
  expect(repaired).toContain('"foo\\u0000bar"');
  expect(repaired).toContain("'baz\\u0000qux'");
  expect(repaired).toContain("${a}\\u0000${b}");
  expect(repaired).toContain("inner\\u0000val");

  // Hard refusals: NUL in code, comment, identifier, regex, non-JS/TS file, or after backslash.
  expect(safeTextImportFix("src/lib/bad.ts", "const x\0 = 1;")).toBeUndefined();
  expect(
    safeTextImportFix("src/lib/bad.ts", "// comment\0\nconst x = 'ok\0';"),
  ).toBeUndefined();
  expect(
    safeTextImportFix("src/lib/bad.ts", "const r = /a\0b/;"),
  ).toBeUndefined();
  expect(safeTextImportFix("src/data/bad.json", '{"a":"\0"}')).toBeUndefined();
  expect(
    safeTextImportFix("src/lib/bad.ts", 'const x = "unterminated\0'),
  ).toBeUndefined();
  expect(
    safeTextImportFix("src/lib/bad.ts", 'const x = "\\\0";'),
  ).toBeUndefined();

  // Separated ceilings & lossless NUL preservation:
  // - src/ assets allow up to 64 MiB (exceeding 64 MiB reports "source import limit"),
  // - public/ assets stay strictly at 25 MiB ("static asset limit"),
  // - genuine sparse-NUL UTF-8 source files are admitted losslessly via
  //   textStoragePlan.nulPreservedPaths / utf8-blob without altering bytes/SHA-256.
  const review = await reviewImport(
    [
      file("src/lib/keys.ts", new TextEncoder().encode(validSource)),
      {
        path: "src/assets/players/huge.jpg",
        read: async () =>
          ({ length: THEME_SOURCE_ASSET_LIMITS.maxFileBytes + 1024 }) as unknown as Uint8Array,
      },
      {
        path: "public/images/huge.jpg",
        read: async () =>
          ({ length: THEME_PUBLIC_LIMITS.maxFileBytes + 1024 }) as unknown as Uint8Array,
      },
    ],
    undefined,
    { mode: "large-site" },
  );
  if (!("issues" in review)) throw Error("expected issues");
  const hugeSrcIssue = review.issues.find(
    (i) => i.path === "src/assets/players/huge.jpg",
  );
  expect(hugeSrcIssue?.excludable).toBe(true);
  expect(hugeSrcIssue?.message).toContain("64.00 MiB");
  expect(hugeSrcIssue?.message).toContain("source import limit");
  expect(hugeSrcIssue?.message).not.toContain("static asset limit");
  const hugePublicIssue = review.issues.find(
    (i) => i.path === "public/images/huge.jpg",
  );
  expect(hugePublicIssue?.excludable).toBe(true);
  expect(hugePublicIssue?.message).toContain("25.00 MiB");
  expect(hugePublicIssue?.message).toContain("static asset limit");
  expect(review.issues.find((i) => i.path === "src/lib/keys.ts")).toBeUndefined();

  const withExcluded = await reviewImport(
    [
      file("src/lib/keys.ts", new TextEncoder().encode(validSource)),
      {
        path: "src/assets/players/huge.jpg",
        read: async () => {
          throw Error("should not read explicitly excluded file");
        },
      },
    ],
    undefined,
    {
      mode: "large-site",
      excludePaths: new Set(["src/assets/players/huge.jpg"]),
    },
  );
  if ("issues" in withExcluded) throw Error("expected lossless ready import");
  expect(withExcluded.excluded?.map((e) => e.path)).toEqual([
    "src/assets/players/huge.jpg",
  ]);
  expect(withExcluded.files.map((f) => f.path)).toEqual(["src/lib/keys.ts"]);
  expect(withExcluded.textStoragePlan?.nulPreservedPaths?.has("src/lib/keys.ts")).toBe(true);
  expect(withExcluded.textStoragePlan?.textBlobPaths.has("src/lib/keys.ts")).toBe(true);
  const firstFile = withExcluded.files[0]!;
  if (!("read" in firstFile)) throw Error("expected utf8-blob reader");
  const preservedBytes = await firstFile.read();
  expect(Buffer.from(preservedBytes)).toEqual(Buffer.from(validSource, "utf8"));
});

it("refuses NUL repair for tagged templates, ambiguous template prefixes, JSX/TSX files, and directive prologues", () => {
  // Tagged templates must never be rewritten (raw strings observe backslashes).
  expect(safeTextImportFix("src/lib/t.ts", "const x = String.raw`a\0b`;")).toBeUndefined();
  expect(safeTextImportFix("src/lib/t.ts", "const x = sql`SELECT '\0'`;")).toBeUndefined();
  expect(safeTextImportFix("src/lib/t.ts", "const x = tag /* comment */ `a\0b`;")).toBeUndefined();
  expect(safeTextImportFix("src/lib/t.ts", "const x = fn()`a\0b`;")).toBeUndefined();
  expect(safeTextImportFix("src/lib/t.ts", "const x = obj[0]`a\0b`;")).toBeUndefined();
  expect(safeTextImportFix("src/lib/t.ts", "const x = (fn)`a\0b`;")).toBeUndefined();
  expect(safeTextImportFix("src/lib/t.ts", "const x = obj.tag`a\0b`;")).toBeUndefined();
  expect(safeTextImportFix("src/lib/t.ts", "const x = async`a\0b`;")).toBeUndefined();
  // TSX/JSX attributes do not unescape \u0000.
  expect(safeTextImportFix("src/c.tsx", 'export const C = () => <div title="a\0b" />;')).toBeUndefined();
  expect(safeTextImportFix("src/c.jsx", 'export const C = () => <div title="a\0b" />;')).toBeUndefined();
  // Bare statement strings could act as directive prologues.
  expect(safeTextImportFix("src/d.ts", '"a\0b";')).toBeUndefined();
  // Nested untagged template inside tagged template expression stays refused when outer tagged template has NUL,
  // while plain untagged template after =, return, :, (, etc. is accepted.
  expect(safeTextImportFix("src/lib/t.ts", "const x = tag`${`ok`}\0`;")).toBeUndefined();
  expect(safeTextImportFix("src/lib/t.ts", "export function k(a: string) { return `${a}\0b`; }")).toBeDefined();
});

it("chooses small-site vs staged-batch transport, streams >2.8 MiB files, packs <=250/4.25 MiB, and predicts manifest bytes", () => {
  const mkFiles = (count: number, size = 10) =>
    Array.from({ length: count }, (_, i) => ({
      path: `src/f-${String(i).padStart(4, "0")}.ts`,
      size,
      content: "x".repeat(size),
    }));

  expect(chooseImportTransportMode({ files: mkFiles(499) }).mode).toBe("small-site");
  expect(chooseImportTransportMode({ files: mkFiles(500) }).mode).toBe("small-site");
  expect(chooseImportTransportMode({ files: mkFiles(501) }).mode).toBe("staged-batch");

  // Few large files also trigger staged-batch even when count <= 500.
  const largeOne = STAGED_IMPORT_SINGLE_FILE_THRESHOLD_BYTES + 1024;
  expect(
    chooseImportTransportMode({
      files: [
        { path: "public/a.bin", size: largeOne, read: async () => new Uint8Array() },
        { path: "package.json", size: 10, content: "{}" },
      ],
    }).mode,
  ).toBe("staged-batch");

  // Exact manifest byte estimate matches serialized v1 schema.
  const sample = [
    { path: "src/pages/index.tsx", size: 12, content: "export {};\n" },
    { path: "public/a.png", size: 100 },
    { path: "src/data/big.json", size: 1_200_000 },
  ];
  const est = estimateSerializedSourceManifestBytes(sample, new Set(["src/data/big.json"]));
  const exact = utf8EncodedByteLength(
    JSON.stringify({
      version: 1,
      algorithm: "sha256",
      files: [
        { path: "public/a.png", digest: "0".repeat(64), sizeBytes: 100, mimeType: "image/png", isEntry: false, encoding: "binary" },
        { path: "src/data/big.json", digest: "0".repeat(64), sizeBytes: 1_200_000, mimeType: "application/json", isEntry: false, encoding: "utf8-blob" },
        { path: "src/pages/index.tsx", digest: "0".repeat(64), sizeBytes: 12, mimeType: "text/typescript", isEntry: true },
      ],
    }),
  );
  expect(est).toBe(exact);

  // 10k realistic paths predict > 1.9 MB before any upload.
  const longFiles = Array.from({ length: 10_000 }, (_, i) => ({
    path: `src/data/items/item-${String(i).padStart(4, "0")}.json`,
    size: 500,
    read: async () => new Uint8Array(),
  }));
  const longDecision = chooseImportTransportMode({
    files: longFiles,
    textStoragePlan: {
      inlinePaths: new Set(),
      textBlobPaths: new Set(longFiles.map((f) => f.path)),
      inlineJsonBytes: 0,
      estimatedRequestBodyBytes: 0,
    },
  });
  expect(longDecision.manifestExceedsLimit).toBe(true);
  expect(longDecision.estimatedManifestBytes).toBeGreaterThan(D1_SAFE_MANIFEST_MAX_BYTES);

  // Packer enforces 250-item cap and 25 MiB streamed-verify cap (lone 25 MiB gets own batch).
  const envArgs = {
    storefrontId: "s",
    themeId: "t",
    sessionId: "00000000-0000-4000-8000-000000000001",
    expectedSourceGeneration: 1,
  };
  const many = packStagedImportBatches(
    Array.from({ length: 501 }, (_, i) => ({
      wire: { kind: "utf8" as const, path: `src/f-${i}.ts`, content: "a" },
    })),
    envArgs,
  );
  expect(many.map((b) => b.items.length)).toEqual([250, 250, 1]);

  const bigStreams = packStagedImportBatches(
    [
      { wire: { kind: "binary", path: "public/a.png", digest: "a".repeat(64) }, streamedBytes: 20 * 1024 * 1024 },
      { wire: { kind: "binary", path: "public/b.png", digest: "b".repeat(64) }, streamedBytes: 20 * 1024 * 1024 },
      { wire: { kind: "binary", path: "public/c.png", digest: "c".repeat(64) }, streamedBytes: 25 * 1024 * 1024 },
    ],
    envArgs,
  );
  expect(bigStreams.map((b) => b.items.length)).toEqual([1, 1, 1]);
});
