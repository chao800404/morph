import { expect, it, vi } from "vitest";
import {
  checkImportFramework,
  classify,
  MAX_IMPORT_TEXT_FILES,
  planImport,
  validateImport,
} from "./source-import";
import { commitImport } from "./service/source-import";
import { THEME_PUBLIC_LIMITS } from "./theme-public-files";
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
  await expect(
    reviewImport([
      file("src/big.jpg", new Uint8Array(THEME_PUBLIC_LIMITS.maxFileBytes + 1)),
      { path: "src/later.ts", read: next },
    ]),
  ).rejects.toThrow("src/big.jpg");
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
