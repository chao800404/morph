// @vitest-environment node
import { env } from "cloudflare:workers";
import Database from "better-sqlite3";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { getDb } from "@/db";
import * as storefrontSchema from "@/db/storefront.schema";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  isBlobBackedThemeFile,
  type ThemeSourceRevisionManifest,
} from "@/lib/storefront/dto/storefront-theme-file.dto";
import {
  summarizePublicUrlRewrite,
  withPublicUrlRewrites,
} from "../editor/public-url-move-batch";
import { planConfirmedPublicUrlRewrite } from "../service/public-url-rewrite-batch";
import { copyLibraryAssetToPublic } from "../service/library-asset-to-public";
import {
  assertPublishPublicFiles,
  findPublishPublicFileProblems,
} from "../service/publish-public-files-check";
import { storefrontThemeFileDal } from "../dal/storefront-theme-file.dal";
import { normalizeRevisionSnapshot } from "../compiler/theme-build-materializer";
import {
  resolveThemeRollbackPlan,
  rollbackFileOf,
} from "../editor/theme-rollback-plan";
import { CloudflareR2ThemeSourceBlobStore } from "./cloudflare-r2-theme-source-blob-store";
import { THEME_PUBLIC_LIMITS } from "../theme-public-files";
import { declaredPng, solidPng } from "../theme-image.test-support";
import {
  createD1ThemeRevisionStore,
  d1ThemeSourceStore,
} from "./d1-theme-storage";

/**
 * Binary Theme files through the storage layer, against real SQLite with the
 * real migration and an R2 bucket held in memory: what is stored, what each
 * reader sees, and that revisions, rollback and the build never take the
 * empty `content` of a binary row for its bytes.
 */

const r2 = vi.hoisted(() => {
  const objects = new Map<string, Uint8Array>();
  const object = (bytes: Uint8Array) => ({
    body: bytes,
    size: bytes.byteLength,
    arrayBuffer: async () => new Uint8Array(bytes).buffer,
    text: async () => new TextDecoder().decode(bytes),
  });
  const bucket = {
    async get(key: string) {
      const bytes = objects.get(key);
      return bytes ? object(bytes) : null;
    },
    async head(key: string) {
      const bytes = objects.get(key);
      return bytes ? { size: bytes.byteLength } : null;
    },
    async put(
      key: string,
      value: Uint8Array,
      options?: { onlyIf?: { etagDoesNotMatch?: string } },
    ) {
      if (options?.onlyIf?.etagDoesNotMatch === "*" && objects.has(key)) {
        return null;
      }
      objects.set(key, new Uint8Array(value));
      return { key, size: value.byteLength };
    },
    async delete(key: string) {
      objects.delete(key);
    },
    async list() {
      return { objects: [], truncated: false };
    },
  };
  return { objects, bucket };
});

vi.mock("cloudflare:workers", () => ({
  env: {
    R2_BUCKET: r2.bucket,
    DATABASE: {
      prepare: (sql: string) => ({
        bind: (...args: any[]) => {
          const hasNumbered = /\?\d+/.test(sql);
          const params = hasNumbered
            ? Object.fromEntries(args.map((val, idx) => [String(idx + 1), val]))
            : args;
          return {
            run: () => {
              const stmt = sqlite.prepare(sql);
              const upper = sql.trim().toUpperCase();
              if (upper.startsWith("SELECT") || upper.includes("RETURNING")) {
                const res = hasNumbered ? stmt.all(params) : stmt.all(...args);
                return { results: res };
              }
              const res = hasNumbered ? stmt.run(params) : stmt.run(...args);
              return { meta: { changes: res.changes } };
            },
            all: () => {
              const stmt = sqlite.prepare(sql);
              const res = hasNumbered ? stmt.all(params) : stmt.all(...args);
              return { results: res };
            },
            first: () => {
              const stmt = sqlite.prepare(sql);
              return hasNumbered ? stmt.get(params) : stmt.get(...args);
            },
          };
        },
      }),
      batch: async (statements: Array<any>) =>
        sqlite.transaction(() =>
          statements.map((s) => {
            if (typeof s.run === "function") return s.run();
            if (typeof s.all === "function") return s.all();
            return {};
          }),
        )(),
    },
  },
}));
vi.mock("@/db", () => ({ getDb: vi.fn() }));
// The SVG gate, which nothing at runtime can open: these tests replace its
// module to exercise the wiring behind it through the real write path.
const svgGate = vi.hoisted(() => ({ value: "closed" as "closed" | "open" }));
vi.mock("../theme-public-svg-gate", () => ({
  themePublicSvgGate: () => svgGate.value,
}));

let sqlite: Database.Database;

beforeEach(() => {
  sqlite = new Database(":memory:");
  sqlite.exec(`
    CREATE TABLE storefronts (
      id text PRIMARY KEY NOT NULL,
      sales_channel_id text NOT NULL,
      name text NOT NULL,
      domain text,
      status text NOT NULL,
      active_theme_id text,
      active_release_id text,
      metadata text,
      created_at text NOT NULL,
      updated_at text NOT NULL,
      deleted_at text
    );
    CREATE TABLE storefront_themes (
      id text PRIMARY KEY NOT NULL,
      storefront_id text NOT NULL,
      name text NOT NULL,
      status text NOT NULL,
      published_source_revision_id text,
      source_generation integer DEFAULT 1 NOT NULL,
      source_index_version integer,
      source_index_status text,
      source_index text,
      metadata text,
      framework text,
      created_at text NOT NULL,
      updated_at text NOT NULL,
      deleted_at text
    );
    CREATE TABLE storefront_theme_files (
      id text PRIMARY KEY NOT NULL,
      storefront_id text NOT NULL,
      theme_id text NOT NULL,
      path text NOT NULL,
      content text NOT NULL,
      mime_type text,
      is_entry integer DEFAULT 0,
      version integer DEFAULT 1,
      last_write_attempt_id text,
      created_at text NOT NULL,
      updated_at text NOT NULL,
      deleted_at text
    );
    CREATE TABLE storefront_theme_revisions (
      id text PRIMARY KEY NOT NULL,
      storefront_id text NOT NULL,
      theme_id text NOT NULL,
      revision_number integer NOT NULL,
      source_generation integer,
      message text,
      source text,
      snapshot text,
      source_manifest text,
      source_index text,
      created_by text,
      created_at text NOT NULL,
      updated_at text NOT NULL,
      deleted_at text
    );
    CREATE TABLE storefront_theme_templates (
      id text PRIMARY KEY NOT NULL,
      theme_id text NOT NULL,
      type text NOT NULL,
      name text NOT NULL,
      route_path text,
      updated_at text NOT NULL,
      deleted_at text
    );
    CREATE UNIQUE INDEX storefront_theme_templates_active_name_unique
      ON storefront_theme_templates (theme_id, type, name)
      WHERE deleted_at IS NULL;
    CREATE UNIQUE INDEX storefront_theme_templates_active_route_unique
      ON storefront_theme_templates (theme_id, route_path)
      WHERE route_path IS NOT NULL AND deleted_at IS NULL;
    CREATE TABLE storefront_theme_route_document_moves (
      id text PRIMARY KEY NOT NULL,
      theme_id text NOT NULL,
      from_route_path text NOT NULL,
      to_route_path text NOT NULL,
      source_generation integer NOT NULL,
      sequence integer NOT NULL,
      created_at text NOT NULL
    );
    CREATE TABLE storefront_content_publication_items (
      id text PRIMARY KEY NOT NULL,
      item_type text NOT NULL,
      content_id text NOT NULL,
      metadata text NOT NULL DEFAULT '{}',
      deleted_at text
    );
    CREATE UNIQUE INDEX storefront_theme_files_unique_path_idx
    ON storefront_theme_files (storefront_id, theme_id, path)
    WHERE deleted_at IS NULL;
  `);

  sqlite.exec(`
    INSERT INTO storefronts (id, sales_channel_id, name, status, created_at, updated_at)
    VALUES ('storefront-a', 'channel-a', 'Store A', 'draft', 'now', 'now');
    INSERT INTO storefront_themes (id, storefront_id, name, status, source_generation, created_at, updated_at)
    VALUES ('theme-a', 'storefront-a', 'Theme A', 'draft', 1, 'now', 'now');
  `);

  applyBinaryFilesMigration();
  r2.objects.clear();

  const db = drizzle(sqlite, { schema: storefrontSchema });
  vi.mocked(getDb).mockResolvedValue(db as any);
});

afterEach(() => {
  sqlite.close();
  vi.clearAllMocks();
  svgGate.value = "closed";
});

// The real migration, applied over the table as it was before it.
function applyBinaryFilesMigration() {
  const migration = readFileSync(
    resolve(process.cwd(), "drizzle/0059_theme_binary_files.sql"),
    "utf8",
  );
  for (const statement of migration.split("--> statement-breakpoint")) {
    if (statement.replace(/--.*$/gm, "").trim()) sqlite.exec(statement);
  }
}

const sha256 = (bytes: Uint8Array | string) =>
  createHash("sha256").update(bytes).digest("hex");

/** A PNG signature followed by filler, `size` bytes in all. */
function png(size = 64, fill = 7) {
  const bytes = new Uint8Array(size).fill(fill);
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  return bytes;
}

const STORE = "storefront-a";
const THEME = "theme-a";
const blobStore = () => new CloudflareR2ThemeSourceBlobStore(r2.bucket);
const revisions = () => createD1ThemeRevisionStore({ blobStore: blobStore() });

function seedSource() {
  sqlite
    .prepare(
      `INSERT INTO storefront_theme_files
        (id, storefront_id, theme_id, path, content, mime_type, version, created_at, updated_at)
       VALUES ('file-route', ?, ?, 'src/routes/index.tsx', 'export default 1;', 'text/typescript', 1, 'now', 'now')`,
    )
    .run(STORE, THEME);
}

const generation = () =>
  (
    sqlite
      .prepare("SELECT source_generation AS g FROM storefront_themes")
      .get() as { g: number }
  ).g;
const fileRow = (path: string) =>
  sqlite
    .prepare(
      "SELECT content, encoding, blob_digest, size_bytes, mime_type, version, deleted_at FROM storefront_theme_files WHERE path = ? AND deleted_at IS NULL",
    )
    .get(path) as
    | {
        content: string;
        encoding: string;
        blob_digest: string | null;
        size_bytes: number | null;
        mime_type: string;
        version: number;
      }
    | undefined;
const latestManifest = () => {
  const row = sqlite
    .prepare(
      "SELECT source_manifest FROM storefront_theme_revisions ORDER BY revision_number DESC LIMIT 1",
    )
    .get() as { source_manifest: string | null } | undefined;
  return row?.source_manifest
    ? (JSON.parse(row.source_manifest) as ThemeSourceRevisionManifest)
    : null;
};

const latestRevisionNumber = () =>
  (
    sqlite
      .prepare(
        "SELECT MAX(revision_number) AS n FROM storefront_theme_revisions",
      )
      .get() as { n: number }
  ).n;

/** A source save that writes a revision of the workspace as it is now. */
const revisionOfWorkspace = () =>
  d1ThemeSourceStore.saveFile(
    STORE,
    THEME,
    "src/routes/index.tsx",
    "export default 2;",
    "text/typescript",
    {
      expectedSourceGeneration: generation(),
      expectedFileId: "file-route",
      expectedVersion: 1,
      createRevision: true,
    },
  );

const upload = (
  path: string,
  bytes: Uint8Array,
  expectedSourceGeneration = 1,
) =>
  d1ThemeSourceStore.saveBinaryFile(
    STORE,
    THEME,
    { path, bytes, expectMissing: true },
    { expectedSourceGeneration },
  );

describe("the binary files migration", () => {
  it("keeps every existing row source text", () => {
    seedSource();
    expect(fileRow("src/routes/index.tsx")).toMatchObject({
      encoding: "utf8",
      blob_digest: null,
      size_bytes: null,
    });
  });

  it("refuses rows whose columns disagree", () => {
    const insert = (values: string) => () =>
      sqlite.exec(
        `INSERT INTO storefront_theme_files
           (id, storefront_id, theme_id, path, content, encoding, blob_digest, size_bytes, created_at, updated_at)
         VALUES (${values}, 'now', 'now')`,
      );
    const digest = "a".repeat(64);
    // Bytes without a reference, or with a body, or a malformed digest.
    expect(insert(`'1','s','t','public/a.png','','binary',NULL,10`)).toThrow(
      "disagree",
    );
    expect(
      insert(`'2','s','t','public/a.png','x','binary','${digest}',10`),
    ).toThrow("disagree");
    expect(
      insert(`'3','s','t','public/a.png','','binary','${"A".repeat(64)}',10`),
    ).toThrow("disagree");
    expect(insert(`'4','s','t','public/a.png','','binary','abc',10`)).toThrow(
      "disagree",
    );
    expect(
      insert(`'5','s','t','public/a.png','','binary','${digest}',NULL`),
    ).toThrow("disagree");
    // Source carrying a reference.
    expect(
      insert(`'6','s','t','src/a.ts','x','utf8','${digest}',NULL`),
    ).toThrow("disagree");
    // And the one shape that is right.
    expect(
      insert(`'7','s','t','public/a.png','','binary','${digest}',10`),
    ).not.toThrow();

    seedSource();
    expect(() =>
      sqlite.exec(
        "UPDATE storefront_theme_files SET encoding = 'binary' WHERE path = 'src/routes/index.tsx'",
      ),
    ).toThrow("disagree");
  });
});

describe("storing a binary file", () => {
  it("puts the bytes in the blob store and the reference in the workspace", async () => {
    seedSource();
    const bytes = png(300);
    const saved = await upload("public/images/hero.png", bytes);

    const digest = sha256(bytes);
    expect(saved).toMatchObject({
      path: "public/images/hero.png",
      encoding: "binary",
      blobDigest: digest,
      sizeBytes: 300,
      mimeType: "image/png",
      version: 1,
      sourceGeneration: 2,
    });
    expect(r2.objects.get(`theme-source/${digest}`)).toEqual(bytes);
    expect(fileRow("public/images/hero.png")).toMatchObject({
      content: "",
      encoding: "binary",
      blob_digest: digest,
      size_bytes: 300,
      mime_type: "image/png",
    });
    expect(generation()).toBe(2);
  });

  it("shows source readers source only, and whole-workspace readers both kinds", async () => {
    seedSource();
    await upload("public/images/hero.png", png());

    const source = await storefrontThemeFileDal.listFiles(STORE, THEME);
    expect(source.map((file) => file.path)).toEqual(["src/routes/index.tsx"]);
    expect(
      await storefrontThemeFileDal.getFileByPath(
        STORE,
        THEME,
        "public/images/hero.png",
      ),
    ).toBeNull();

    const entries = await storefrontThemeFileDal.listWorkspaceEntries(
      STORE,
      THEME,
    );
    const binary = entries.find(
      (entry) => entry.path === "public/images/hero.png",
    );
    expect(binary).toMatchObject({ encoding: "binary", sizeBytes: 64 });
    // Never the empty string the row keeps.
    expect(binary && "content" in binary).toBe(false);
  });

  it("reads one binary file's reference by path, for its own storefront only", async () => {
    seedSource();
    const bytes = png(90);
    await upload("public/images/hero.png", bytes);

    expect(
      await d1ThemeSourceStore.getBinaryFileByPath(
        STORE,
        THEME,
        "public/images/hero.png",
      ),
    ).toMatchObject({
      encoding: "binary",
      blobDigest: sha256(bytes),
      sizeBytes: 90,
      mimeType: "image/png",
    });
    // A source file is not a binary one, and another storefront's view of
    // this Theme finds nothing.
    expect(
      await d1ThemeSourceStore.getBinaryFileByPath(
        STORE,
        THEME,
        "src/routes/index.tsx",
      ),
    ).toBeNull();
    sqlite.exec(`
      INSERT INTO storefronts (id, sales_channel_id, name, status, created_at, updated_at)
      VALUES ('storefront-b', 'channel-a', 'Store B', 'draft', 'now', 'now');
    `);
    expect(
      await d1ThemeSourceStore.getBinaryFileByPath(
        "storefront-b",
        THEME,
        "public/images/hero.png",
      ),
    ).toBeNull();
  });

  it("records the bytes' digest in the revision, not the empty body's", async () => {
    seedSource();
    const bytes = png(128);
    await upload("public/images/hero.png", bytes);

    const entry = latestManifest()?.files.find(
      (file) => file.path === "public/images/hero.png",
    );
    expect(entry).toEqual({
      path: "public/images/hero.png",
      digest: sha256(bytes),
      sizeBytes: 128,
      mimeType: "image/png",
      isEntry: false,
      encoding: "binary",
    });
    expect(entry?.digest).not.toBe(sha256(""));
  });

  it("refuses what the public file contract refuses, and writes nothing", async () => {
    seedSource();
    const svg = new TextEncoder().encode("<svg onload=alert(1)>");
    await expect(upload("public/logo.svg", svg)).rejects.toThrow(
      "THEME_PUBLIC_FILE_REFUSED",
    );
    await expect(upload("public/logo.png", svg)).rejects.toThrow(
      "not the format",
    );
    await expect(upload("public/assets/logo.png", png())).rejects.toThrow(
      "THEME_PUBLIC_FILE_REFUSED",
    );
    await expect(upload("public/_headers", png())).rejects.toThrow(
      "THEME_PUBLIC_FILE_REFUSED",
    );
    await expect(
      upload("public/huge.png", png(25 * 1024 * 1024 + 1)),
    ).rejects.toThrow("limited to 25 MB");

    expect(r2.objects.size).toBe(0);
    expect(
      (await storefrontThemeFileDal.listWorkspaceEntries(STORE, THEME)).map(
        (entry) => entry.path,
      ),
    ).toEqual(["src/routes/index.tsx"]);
    expect(generation()).toBe(1);
  });

  it("lets neither kind of file take the other's place", async () => {
    seedSource();
    // A path source already holds.
    sqlite.exec(
      `INSERT INTO storefront_theme_files (id, storefront_id, theme_id, path, content, created_at, updated_at)
       VALUES ('text-png', 'storefront-a', 'theme-a', 'public/taken.png', 'text', 'now', 'now')`,
    );
    await expect(upload("public/taken.png", png())).rejects.toThrow(
      "CONFLICT_VERSION_MISMATCH",
    );

    // A source write aimed at a binary file, with its real id and version.
    // Refused before the rows are compared: no text is written in public/ at
    // all, which is what keeps a text SVG away from `validateSvg`. It used to
    // reach the row guard and fail as a version conflict; the file is kept
    // either way, and that is what this asserts.
    const saved = await upload("public/images/hero.png", png(), 1);
    await expect(
      storefrontThemeFileDal.saveFilesBatch(
        STORE,
        THEME,
        [
          {
            path: "public/images/hero.png",
            content: "not bytes",
            expectedFileId: saved.id,
            expectedVersion: saved.version,
          },
        ],
        { expectedSourceGeneration: saved.sourceGeneration },
      ),
    ).rejects.toThrow("Files in public/ are uploaded, not written as text");
    expect(fileRow("public/images/hero.png")).toMatchObject({
      encoding: "binary",
      content: "",
      version: 1,
    });
  });

  it("refuses a revision that could not name the bytes", async () => {
    seedSource();
    await upload("public/images/hero.png", png());
    const revisionsBefore = sqlite
      .prepare("SELECT COUNT(*) AS n FROM storefront_theme_revisions")
      .get();

    // A revision written without a manifest keeps source text only.
    await expect(
      storefrontThemeFileDal.saveFilesBatch(
        STORE,
        THEME,
        [
          {
            path: "src/routes/index.tsx",
            content: "export default 2;",
            expectedFileId: "file-route",
            expectedVersion: 1,
          },
        ],
        { expectedSourceGeneration: 2, createRevision: true },
      ),
    ).rejects.toThrow();
    expect(
      sqlite
        .prepare("SELECT COUNT(*) AS n FROM storefront_theme_revisions")
        .get(),
    ).toEqual(revisionsBefore);
    expect(fileRow("src/routes/index.tsx")?.content).toBe("export default 1;");
  });
});

describe("revisions of a workspace with binary files", () => {
  it("keeps the binary file in a revision a later source save writes", async () => {
    seedSource();
    const bytes = png(90);
    await upload("public/images/hero.png", bytes);

    await d1ThemeSourceStore.saveFile(
      STORE,
      THEME,
      "src/routes/index.tsx",
      "export default 2;",
      "text/typescript",
      {
        expectedSourceGeneration: 2,
        expectedFileId: "file-route",
        expectedVersion: 1,
        createRevision: true,
      },
    );

    const manifest = latestManifest();
    expect(manifest?.files.map((file) => file.path)).toEqual([
      "public/images/hero.png",
      "src/routes/index.tsx",
    ]);
    expect(
      manifest?.files.find((file) => file.path === "public/images/hero.png"),
    ).toMatchObject({ digest: sha256(bytes), encoding: "binary" });
  });

  it("reads only UTF-8 source files via listFiles when saveFile skips creating a revision, preserving sourceIndex and getSourceFilesWithGeneration", async () => {
    seedSource();
    const bytes = png(90);
    await upload("public/images/hero.png", bytes);
    const listEntriesSpy = vi.spyOn(
      storefrontThemeFileDal,
      "listWorkspaceEntries",
    );
    const listFilesSpy = vi.spyOn(storefrontThemeFileDal, "listFiles");

    try {
      const saved = await d1ThemeSourceStore.saveFile(
        STORE,
        THEME,
        "src/routes/index.tsx",
        "export default 2;",
        "text/typescript",
        {
          expectedSourceGeneration: 2,
          expectedFileId: "file-route",
          expectedVersion: 1,
          createRevision: false,
        },
      );
      expect(saved.version).toBe(2);
      expect(listEntriesSpy).not.toHaveBeenCalled();
      expect(listFilesSpy).toHaveBeenCalledTimes(1);

      const sourceSnap = await d1ThemeSourceStore.getSourceFilesWithGeneration?.(
        STORE,
        THEME,
      );
      expect(sourceSnap).not.toBeNull();
      expect(sourceSnap?.sourceGeneration).toBe(3);
      expect(sourceSnap?.files.map((file) => file.path)).toEqual([
        "src/routes/index.tsx",
      ]);
      expect(sourceSnap?.binaryRoutePaths).toEqual([]);
    } finally {
      listEntriesSpy.mockRestore();
      listFilesSpy.mockRestore();
    }
  });

  it("compares published media by digest and reads only changed text for the editor", async () => {
    seedSource();
    const bytes = png(40);
    await upload("public/images/hero.png", bytes);
    sqlite.exec(`UPDATE storefront_themes SET published_source_revision_id =
      (SELECT id FROM storefront_theme_revisions WHERE revision_number = 1)`);
    const reads: string[] = [];
    const store = createD1ThemeRevisionStore({
      blobStore: {
        putImmutable: async () => {},
        getImmutable: async (digest) => {
          reads.push(digest);
          return r2.objects.get("theme-source/" + digest) ?? null;
        },
      },
    });
    const text = "export default 1;";
    const path = "src/routes/index.tsx";
    const compare = (content: string) => store.getLatestPublishedRevision(
      STORE, THEME, { compareWith: new Map([[path, content]]) },
    );
    const same = await compare(text);
    expect(same?.snapshot).toMatchObject([
      { encoding: "binary", blobDigest: sha256(bytes) },
      { path, content: text },
    ]);
    expect(reads).toEqual([]);
    const edited = await compare("export default 2;");
    expect(edited?.snapshot).toEqual(same?.snapshot);
    expect(reads).toEqual([sha256(text)]);

    // omitMatchingContent: unchanged text omits content on the wire, while
    // modified text still returns the original published bytes from R2.
    reads.length = 0;
    const sameCompact = await store.getLatestPublishedRevision(STORE, THEME, {
      compareWith: new Map([[path, text]]),
      omitMatchingContent: true,
    });
    expect(sameCompact?.snapshot).toMatchObject([
      { encoding: "binary", blobDigest: sha256(bytes) },
      { path, encoding: "same-as-workspace", mimeType: "text/typescript", isEntry: false },
    ]);
    expect(
      "content" in (sameCompact?.snapshot[1] ?? {}),
    ).toBe(false);
    expect(reads).toEqual([]);
    const editedCompact = await store.getLatestPublishedRevision(STORE, THEME, {
      compareWith: new Map([[path, "export default 2;"]]),
      omitMatchingContent: true,
    });
    expect(editedCompact?.snapshot).toMatchObject([
      { encoding: "binary", blobDigest: sha256(bytes) },
      { path, content: text },
    ]);
    expect(reads).toEqual([sha256(text)]);

    reads.length = 0;
    await store.getLatestPublishedRevision(STORE, THEME);
    expect(reads).toContain(sha256(bytes));
  });

  it("reads a binary file back by reference once its bytes check out", async () => {
    seedSource();
    const bytes = png(40);
    await upload("public/images/hero.png", bytes);
    const revision = await revisions().materializeRevisionByNumber(
      STORE,
      THEME,
      1,
    );

    expect(
      revision.snapshot.find((file) => file.path === "public/images/hero.png"),
    ).toEqual({
      path: "public/images/hero.png",
      encoding: "binary",
      blobDigest: sha256(bytes),
      sizeBytes: 40,
      mimeType: "image/png",
      isEntry: false,
    });

    // Different bytes of the same length under that digest.
    r2.objects.set(`theme-source/${sha256(bytes)}`, png(40, 9));
    await expect(
      revisions().materializeRevisionByNumber(STORE, THEME, 1),
      // Caught by the blob store's own read; the materializer checks again
      // for stores that do not.
    ).rejects.toThrow("THEME_SOURCE_BLOB_INTEGRITY_FAILURE");
  });

  it("refills the revision read window while the first digest is still pending", async () => {
    seedSource();
    for (let i = 0; i < 8; i++) {
      await upload(`public/${i}.png`, png(40, i), generation());
    }
    await revisionOfWorkspace();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let started = 0;
    let active = 0;
    let peak = 0;
    const store = createD1ThemeRevisionStore({
      blobStore: {
        putImmutable: async () => {},
        getImmutable: async (digest) => {
          peak = Math.max(peak, ++active);
          if (++started === 1) await gate;
          await Promise.resolve();
          active--;
          return r2.objects.get(`theme-source/${digest}`) ?? null;
        },
      },
    });
    const pending = store.materializeRevisionByNumber(STORE, THEME, latestRevisionNumber());
    await new Promise<void>((resolve) => setImmediate(resolve));
    const beforeRelease = started;
    release();
    const revision = await pending;
    expect(beforeRelease).toBe(9);
    // As many as one Worker invocation has open at once.
    expect(peak).toBe(6);
    expect(revision.snapshot).toEqual(
      (await revisions().materializeRevisionByNumber(STORE, THEME, latestRevisionNumber())).snapshot,
    );
  });

  it("limits concurrent bytes to 4 MiB and reads oversized source blobs alone", async () => {
    seedSource();
    const mib = 1024 * 1024;
    for (const [i, size] of [2, 2, 1, 5, 1].entries()) {
      await upload(`public/${i}.png`, png(size * mib, i), generation());
    }
    await revisionOfWorkspace();
    let bytes = 0;
    let active = 0;
    const store = createD1ThemeRevisionStore({
      blobStore: {
        putImmutable: async () => {},
        getImmutable: async (digest) => {
          const body = r2.objects.get(`theme-source/${digest}`)!;
          bytes += body.byteLength;
          active++;
          if (bytes > 4 * mib) expect(active).toBe(1);
          await Promise.resolve();
          bytes -= body.byteLength;
          active--;
          return body;
        },
      },
    });
    const revision = await store.materializeRevisionByNumber(STORE, THEME, latestRevisionNumber());
    expect(revision.snapshot).toHaveLength(6);
  });

  it("drains started reads and reports the first failure in manifest order", async () => {
    seedSource();
    for (let i = 0; i < 7; i++) {
      await upload(`public/${i}.png`, png(40, i), generation());
    }
    await revisionOfWorkspace();
    let started = 0;
    const finished: number[] = [];
    const store = createD1ThemeRevisionStore({
      blobStore: {
        putImmutable: async () => {},
        getImmutable: async () => {
          const n = ++started;
          if (n !== 2) await new Promise<void>((resolve) => setImmediate(resolve));
          finished.push(n);
          throw new Error(`failure-${n}`);
        },
      },
    });
    await expect(store.materializeRevisionByNumber(STORE, THEME, latestRevisionNumber()))
      .rejects.toThrow("failure-1");
    expect(started).toBe(6);
    expect(finished).toEqual([2, 1, 3, 4, 5, 6]);
  });

  it("reads a blob once per digest when a revision is read back, however many files name it", async () => {
    seedSource();
    const shared = png(40);
    await upload("public/images/a.png", shared);
    await upload("public/images/b.png", shared, generation());
    await upload("public/images/c.png", shared, generation());
    await upload("public/images/other.png", png(40, 3), generation());
    await revisionOfWorkspace();
    const gets: string[] = [];
    let active = 0;
    let peak = 0;
    const counting = {
      putImmutable: async () => {},
      getImmutable: async (digest: string) => {
        gets.push(digest);
        peak = Math.max(peak, ++active);
        await Promise.resolve();
        active--;
        return r2.objects.get(`theme-source/${digest}`) ?? null;
      },
    };
    const revision = await createD1ThemeRevisionStore({
      blobStore: counting,
    }).materializeRevisionByNumber(STORE, THEME, latestRevisionNumber());

    expect(peak).toBe(3);
    // Five files, three blobs: a read is a request to the blob store, and an
    // invocation has a bounded number of them.
    expect(revision.snapshot.map((file) => file.path).sort()).toEqual([
      "public/images/a.png",
      "public/images/b.png",
      "public/images/c.png",
      "public/images/other.png",
      "src/routes/index.tsx",
    ]);
    expect(gets).toHaveLength(3);
    expect(new Set(gets).size).toBe(3);
    for (const path of ["a", "b", "c"]) {
      expect(
        revision.snapshot.find(
          (file) => file.path === `public/images/${path}.png`,
        ),
      ).toMatchObject({ encoding: "binary", blobDigest: sha256(shared) });
    }
  });

  it("reads no binary bytes for a caller that only carries them by reference", async () => {
    seedSource();
    const hero = png(40);
    await upload("public/images/a.png", hero);
    await upload("public/images/b.png", png(40, 3), generation());
    await revisionOfWorkspace();
    const gets: string[] = [];
    const store = (corruptText = false) =>
      createD1ThemeRevisionStore({
        blobStore: {
          putImmutable: async () => {},
          getImmutable: async (digest: string) => {
            gets.push(digest);
            const bytes = r2.objects.get(`theme-source/${digest}`) ?? null;
            return corruptText && bytes ? new Uint8Array([0xff]) : bytes;
          },
        },
      });
    const full = await store().materializeRevisionByNumber(
      STORE, THEME, latestRevisionNumber(),
    );
    expect(gets).toHaveLength(3);
    gets.length = 0;
    // The same snapshot. The bytes are checked by whoever loads them.
    expect((await store().materializeRevision(STORE, THEME, full.id)).snapshot)
      .toEqual(full.snapshot);
    expect(gets).toHaveLength(1);
    expect(gets).not.toContain(sha256(hero));
    // Text is what the caller is handed, so text is still checked here.
    await expect(store(true).materializeRevision(STORE, THEME, full.id))
      .rejects.toThrow(/SOURCE_BLOB_/);
  });

  it("reads only the files a caller asks for", async () => {
    seedSource();
    await upload("public/images/a.png", png(40));
    await revisionOfWorkspace();
    const gets: string[] = [];
    const store = createD1ThemeRevisionStore({
      blobStore: {
        putImmutable: async () => {},
        getImmutable: async (digest: string) => {
          gets.push(digest);
          return r2.objects.get(`theme-source/${digest}`) ?? null;
        },
      },
    });
    const full = await store.materializeRevisionByNumber(
      STORE, THEME, latestRevisionNumber(),
    );
    const text = full.snapshot.find((file) => file.encoding !== "binary")!;
    gets.length = 0;
    const none = await store.materializeRevision(
      STORE, THEME, full.id, (path) => path.endsWith(".sql"),
    );
    expect(none.snapshot).toEqual([]);
    expect(gets).toEqual([]);
    const one = await store.materializeRevision(
      STORE, THEME, full.id, (path) => path === text.path,
    );
    expect(one.snapshot).toEqual([text]);
    expect(gets).toHaveLength(1);
  });

  it("reads a large object on its own and leaves the snapshot in manifest order", async () => {
    seedSource();
    await upload("public/images/a.png", png(4 * 1024 * 1024), generation());
    await upload("public/images/b.png", png(40), generation());
    await revisionOfWorkspace();
    let active = 0;
    const sizes: number[] = [];
    const store = createD1ThemeRevisionStore({
      blobStore: {
        putImmutable: async () => {},
        getImmutable: async (digest: string) => {
          const bytes = r2.objects.get(`theme-source/${digest}`)!;
          active += bytes.byteLength;
          sizes.push(active);
          await Promise.resolve();
          active -= bytes.byteLength;
          return bytes;
        },
      },
    });
    const result = await store.materializeRevisionByNumber(STORE, THEME, latestRevisionNumber());
    expect(Math.max(...sizes)).toBe(4 * 1024 * 1024);
    expect(result.snapshot.map((f) => f.path)).toEqual(
      result.sourceManifest!.files.map((f) => f.path),
    );
  });

  it("refuses every file of a blob that does not hash to its digest, read once", async () => {
    seedSource();
    const shared = png(40);
    await upload("public/images/a.png", shared);
    await upload("public/images/b.png", shared, generation());
    await revisionOfWorkspace();
    let gets = 0;
    const trusting = {
      putImmutable: async () => {},
      getImmutable: async (digest: string) => {
        gets += 1;
        return digest === sha256(shared)
          ? png(40, 9)
          : (r2.objects.get(`theme-source/${digest}`) ?? null);
      },
    };
    await expect(
      createD1ThemeRevisionStore({
        blobStore: trusting,
      }).materializeRevisionByNumber(STORE, THEME, latestRevisionNumber()),
    ).rejects.toThrow(/SOURCE_BLOB_DIGEST_MISMATCH: .*"public\/images\/a\.png"/);
    expect(gets).toBeLessThanOrEqual(2);
  });

  it("checks the bytes itself when a blob store does not", async () => {
    seedSource();
    const bytes = png(40);
    await upload("public/images/hero.png", bytes);
    // A store that hands back whatever it holds, unverified.
    const trusting = {
      putImmutable: async () => {},
      getImmutable: async (digest: string) =>
        digest === sha256(bytes)
          ? png(40, 9)
          : (r2.objects.get(`theme-source/${digest}`) ?? null),
    };
    await expect(
      createD1ThemeRevisionStore({
        blobStore: trusting,
      }).materializeRevisionByNumber(STORE, THEME, 1),
    ).rejects.toThrow("SOURCE_BLOB_DIGEST_MISMATCH");
  });

  it("brings a removed binary file back as the reference it was", async () => {
    seedSource();
    const bytes = png(55);
    const saved = await upload("public/images/hero.png", bytes);
    await d1ThemeSourceStore.deleteFile(
      STORE,
      THEME,
      "public/images/hero.png",
      saved.id,
      saved.version,
      { expectedSourceGeneration: saved.sourceGeneration },
    );
    expect(fileRow("public/images/hero.png")).toBeUndefined();

    await revisions().rollbackToRevision(STORE, THEME, 1, {
      expectedSourceGeneration: generation(),
    });

    expect(fileRow("public/images/hero.png")).toMatchObject({
      content: "",
      encoding: "binary",
      blob_digest: sha256(bytes),
      size_bytes: 55,
      mime_type: "image/png",
    });
    expect(fileRow("src/routes/index.tsx")).toMatchObject({
      encoding: "utf8",
      content: "export default 1;",
    });
  });
});

describe("previewing a rollback over binary files", () => {
  // What `previewStorefrontThemeRollback` compares: the stored workspace
  // against the stored revision, both read from D1 and R2 as they are.
  it("names an image replaced since the revision as rewritten", async () => {
    seedSource();
    const saved = await upload("public/images/hero.png", png(55));
    await d1ThemeSourceStore.saveBinaryFile(
      STORE,
      THEME,
      {
        path: "public/images/hero.png",
        bytes: png(80, 3),
        expectedFileId: saved.id,
        expectedVersion: saved.version,
      },
      { expectedSourceGeneration: saved.sourceGeneration },
    );

    const [current, revision] = await Promise.all([
      d1ThemeSourceStore.getWorkspaceSnapshot(STORE, THEME),
      revisions().materializeRevisionByNumber(STORE, THEME, 1),
    ]);
    const plan = resolveThemeRollbackPlan({
      current: current.map(rollbackFileOf),
      target: revision.snapshot.map(rollbackFileOf),
    });

    expect(plan.rewritten).toEqual(["public/images/hero.png"]);
    expect(plan.unchanged).toEqual(["src/routes/index.tsx"]);
    expect(plan.restored).toEqual([]);
    expect(plan.removed).toEqual([]);
  });
});

describe("copying a library asset into public/", () => {
  const ASSET_ID = "22222222-2222-4222-8222-222222222222";

  /** A library asset whose bytes sit where the library keeps them. */
  function libraryAsset(bytes: Uint8Array, extension = "png") {
    const url = `/assets/${ASSET_ID}.${extension}`;
    r2.objects.set(url.slice(1), new Uint8Array(bytes));
    return {
      findAsset: async (id: string) =>
        id === ASSET_ID ? { id, url, size: bytes.byteLength } : null,
      readAssetBytes: async (key: string) => {
        const object = await r2.bucket.get(key);
        return object ? new Uint8Array(await object.arrayBuffer()) : null;
      },
      saveBinaryFile: d1ThemeSourceStore.saveBinaryFile,
    };
  }

  it("stores the library's bytes as the Theme's own, by their digest", async () => {
    seedSource();
    const bytes = png(120, 3);
    const before = generation();

    const result = await copyLibraryAssetToPublic(libraryAsset(bytes), {
      storefrontId: STORE,
      themeId: THEME,
      assetId: ASSET_ID,
      path: "public/images/logo.png",
      expectedSourceGeneration: before,
    });

    expect(result).toMatchObject({ ok: true, sourceGeneration: before + 1 });
    expect(fileRow("public/images/logo.png")).toMatchObject({
      encoding: "binary",
      blob_digest: sha256(bytes),
      size_bytes: 120,
      mime_type: "image/png",
    });
    // A copy: the Theme's blob, apart from the library's object.
    expect(r2.objects.has(`theme-source/${sha256(bytes)}`)).toBe(true);
    expect(r2.objects.has(`assets/${ASSET_ID}.png`)).toBe(true);
  });

  it("refuses a format public/ does not serve, and writes nothing", async () => {
    seedSource();
    const before = generation();
    const svg = new TextEncoder().encode("<svg onload=alert(1)>");

    await expect(
      copyLibraryAssetToPublic(libraryAsset(svg, "svg"), {
        storefrontId: STORE,
        themeId: THEME,
        assetId: ASSET_ID,
        path: "public/images/logo.png",
        expectedSourceGeneration: before,
      }),
    ).rejects.toThrow("THEME_PUBLIC_FILE_REFUSED");
    expect(generation()).toBe(before);
    expect(fileRow("public/images/logo.png")).toBeUndefined();
  });

  it("does not write over a file already at the path", async () => {
    seedSource();
    const existing = png(50, 1);
    await upload("public/images/logo.png", existing);

    await expect(
      copyLibraryAssetToPublic(libraryAsset(png(60, 2)), {
        storefrontId: STORE,
        themeId: THEME,
        assetId: ASSET_ID,
        path: "public/images/logo.png",
        expectedSourceGeneration: generation(),
      }),
    ).rejects.toThrow("CONFLICT");
    expect(fileRow("public/images/logo.png")?.blob_digest).toBe(
      sha256(existing),
    );
  });
});

describe("moving and copying binary files in a batch", () => {
  const rows = (path: string) =>
    sqlite
      .prepare(
        "SELECT id, blob_digest, size_bytes, mime_type, deleted_at FROM storefront_theme_files WHERE path = ?",
      )
      .all(path) as Array<{
      id: string;
      blob_digest: string;
      size_bytes: number;
      mime_type: string;
      deleted_at: string | null;
    }>;

  it("moves one in a single transaction: new row, same bytes, old one gone, one revision", async () => {
    seedSource();
    const bytes = png(55);
    const saved = await upload("public/images/hero.png", bytes);
    const before = generation();

    await d1ThemeSourceStore.saveFilesBatch(STORE, THEME, [], {
      expectedSourceGeneration: before,
      binaryCopies: [
        {
          from: "public/images/hero.png",
          to: "public/img/hero.png",
          expectedFileId: saved.id,
          expectedVersion: saved.version,
        },
      ],
      deletions: [
        {
          path: "public/images/hero.png",
          expectedFileId: saved.id,
          expectedVersion: saved.version,
        },
      ],
    });

    expect(fileRow("public/images/hero.png")).toBeUndefined();
    expect(fileRow("public/img/hero.png")).toMatchObject({
      encoding: "binary",
      blob_digest: sha256(bytes),
      size_bytes: 55,
      mime_type: "image/png",
      version: 1,
    });
    expect(generation()).toBe(before + 1);
    // The revision it leaves names the moved file, by the same digest.
    expect(
      latestManifest()?.files.map((file) => [file.path, file.digest]),
    ).toContainEqual(["public/img/hero.png", sha256(bytes)]);
    // Nothing was uploaded again: the one blob is the one there was.
    expect(
      [...r2.objects.keys()].filter((key) => key.endsWith(sha256(bytes))),
    ).toHaveLength(1);
  });

  it("copies one and keeps the source", async () => {
    seedSource();
    const saved = await upload("public/images/hero.png", png(55));

    await d1ThemeSourceStore.saveFilesBatch(STORE, THEME, [], {
      expectedSourceGeneration: generation(),
      binaryCopies: [
        {
          from: "public/images/hero.png",
          to: "public/images/hero-copy.png",
          expectedFileId: saved.id,
          expectedVersion: saved.version,
        },
      ],
    });

    expect(fileRow("public/images/hero.png")).toBeDefined();
    expect(fileRow("public/images/hero-copy.png")?.blob_digest).toBe(
      fileRow("public/images/hero.png")?.blob_digest,
    );
  });

  it("writes nothing when the source changed after it was planned", async () => {
    seedSource();
    const saved = await upload("public/images/hero.png", png(55));
    const planned = {
      from: "public/images/hero.png",
      to: "public/img/hero.png",
      sourceFileId: saved.id,
      sourceVersion: saved.version,
      blobDigest: saved.blobDigest,
      sizeBytes: saved.sizeBytes,
      mimeType: saved.mimeType,
    };
    // Replaced between the store's check and the batch.
    sqlite
      .prepare(
        "UPDATE storefront_theme_files SET version = version + 1 WHERE path = 'public/images/hero.png'",
      )
      .run();

    await expect(
      storefrontThemeFileDal.saveFilesBatch(STORE, THEME, [], {
        expectedSourceGeneration: generation(),
        binaryCopies: [planned],
        deletions: [
          {
            path: "public/images/hero.png",
            expectedFileId: saved.id,
            expectedVersion: saved.version + 1,
          },
        ],
      }),
    ).rejects.toThrow("CONFLICT_VERSION_MISMATCH");
    expect(rows("public/img/hero.png")).toEqual([]);
    expect(fileRow("public/images/hero.png")).toBeDefined();
  });

  it("refuses a new name in another format, and changes nothing", async () => {
    seedSource();
    const saved = await upload("public/images/hero.png", png(55));
    const before = generation();

    await expect(
      d1ThemeSourceStore.saveFilesBatch(STORE, THEME, [], {
        expectedSourceGeneration: before,
        binaryCopies: [
          {
            from: "public/images/hero.png",
            to: "public/images/hero.jpg",
            expectedFileId: saved.id,
            expectedVersion: saved.version,
          },
        ],
      }),
    ).rejects.toThrow("THEME_PUBLIC_FILE_REFUSED");
    expect(generation()).toBe(before);
    expect(rows("public/images/hero.jpg")).toEqual([]);
  });
});

describe("moving a binary file with its URL references rewritten", () => {
  const HERO_SOURCE = 'export default () => <img src="/images/hero.png" />;';
  const MOVE = { from: "public/images/hero.png", to: "public/img/hero.png" };

  function seedHero() {
    sqlite
      .prepare(
        `INSERT INTO storefront_theme_files
          (id, storefront_id, theme_id, path, content, mime_type, version, created_at, updated_at)
         VALUES ('file-hero', ?, ?, 'src/Hero.tsx', ?, 'text/typescript', 3, 'now', 'now')`,
      )
      .run(STORE, THEME, HERO_SOURCE);
  }

  /** What the batch server function does with `publicUrlRewrite`. */
  async function confirmFromSnapshot(
    expected: ReturnType<typeof summarizePublicUrlRewrite>,
    binary: { id: string; version: number },
    expectedSourceGeneration = generation(),
  ) {
    const copy = {
      ...MOVE,
      expectedFileId: binary.id,
      expectedVersion: binary.version,
    };
    const deletions = [
      {
        path: MOVE.from,
        expectedFileId: binary.id,
        expectedVersion: binary.version,
      },
    ];
    const confirmed = await planConfirmedPublicUrlRewrite(d1ThemeSourceStore, {
      storefrontId: STORE,
      themeId: THEME,
      expectedSourceGeneration,
      files: [],
      deletions,
      binaryCopies: [copy],
      publicUrlRewrite: {
        moves: [MOVE],
        expected,
        acknowledgeUnresolved: false,
      },
    });
    return { confirmed, copy, deletions };
  }

  async function review() {
    const entries = await d1ThemeSourceStore.getWorkspaceSnapshot(STORE, THEME);
    const planned = withPublicUrlRewrites({
      saved: entries
        .filter((entry) => !isBlobBackedThemeFile(entry))
        .map((entry) => ({
          id: entry.id,
          path: entry.path,
          content: entry.content,
          version: entry.version,
        })),
      files: [],
      deletions: [{ path: MOVE.from }],
      binaryCopies: [MOVE],
      rewrites: [MOVE],
    });
    if (!planned.ok) throw new Error(planned.reason);
    return summarizePublicUrlRewrite(planned.plan);
  }

  it("moves the file and rewrites the reference in one transaction", async () => {
    seedSource();
    seedHero();
    const saved = await upload("public/images/hero.png", png(40));
    const expected = await review();
    expect(expected).toEqual({
      paths: ["src/Hero.tsx"],
      rewriteCount: 1,
      unresolvedCount: 0,
    });
    const before = generation();

    const { confirmed, copy, deletions } = await confirmFromSnapshot(
      expected,
      saved,
    );
    if (!confirmed.ok) throw new Error(confirmed.reason);
    const files = confirmed.files;
    await d1ThemeSourceStore.saveFilesBatch(STORE, THEME, files, {
      expectedSourceGeneration: before,
      binaryCopies: [copy],
      deletions,
      createRevision: true,
    });

    expect(fileRow("public/images/hero.png")).toBeUndefined();
    expect(fileRow("public/img/hero.png")?.blob_digest).toBe(saved.blobDigest);
    expect(fileRow("src/Hero.tsx")).toMatchObject({
      content: HERO_SOURCE.replace("/images/hero.png", "/img/hero.png"),
      version: 4,
    });
    expect(generation()).toBe(before + 1);
    const manifest = latestManifest()?.files.map((file) => file.path);
    expect(manifest).toContain("public/img/hero.png");
    expect(manifest).not.toContain("public/images/hero.png");
  });

  it("writes nothing when the referencing file is saved before the batch lands", async () => {
    seedSource();
    seedHero();
    const saved = await upload("public/images/hero.png", png(40));
    const expected = await review();
    const before = generation();
    const { confirmed, copy, deletions } = await confirmFromSnapshot(
      expected,
      saved,
    );
    if (!confirmed.ok) throw new Error(confirmed.reason);
    const files = confirmed.files;

    // Someone else saves the file between the server's plan and its write.
    sqlite
      .prepare(
        "UPDATE storefront_theme_files SET version = version + 1, content = 'export default 2;' WHERE path = 'src/Hero.tsx'",
      )
      .run();

    await expect(
      d1ThemeSourceStore.saveFilesBatch(STORE, THEME, files, {
        expectedSourceGeneration: before,
        binaryCopies: [copy],
        deletions,
      }),
    ).rejects.toThrow("CONFLICT_VERSION_MISMATCH");
    expect(fileRow("public/images/hero.png")).toBeDefined();
    expect(rows("public/img/hero.png")).toEqual([]);
    expect(fileRow("src/Hero.tsx")?.content).toBe("export default 2;");
  });

  it("refuses to plan against a Theme saved since the review, and writes nothing", async () => {
    seedSource();
    seedHero();
    const saved = await upload("public/images/hero.png", png(40));
    const expected = await review();
    const reviewedAt = generation();

    // A save through the store, which advances the generation.
    await d1ThemeSourceStore.saveFile(
      STORE,
      THEME,
      "src/Other.tsx",
      'export const logo = "/images/hero.png";',
      "text/typescript",
      { expectedSourceGeneration: reviewedAt, expectMissing: true },
    );

    const { confirmed } = await confirmFromSnapshot(
      expected,
      saved,
      reviewedAt,
    );
    expect(confirmed).toMatchObject({
      ok: false,
      error: "SOURCE_GENERATION_CONFLICT",
    });

    // Reviewed again at the new generation, the new reference is seen and
    // the old summary no longer matches.
    const { confirmed: again } = await confirmFromSnapshot(expected, saved);
    expect(again).toMatchObject({
      ok: false,
      error: "PUBLIC_URL_REWRITE_STALE",
    });
    expect(fileRow("public/images/hero.png")).toBeDefined();
    expect(fileRow("src/Hero.tsx")?.content).toBe(HERO_SOURCE);
  });

  const rows = (path: string) =>
    sqlite
      .prepare("SELECT id FROM storefront_theme_files WHERE path = ?")
      .all(path);
});

describe("building a revision with binary files", () => {
  it("carries them by reference, apart from the source", () => {
    const result = normalizeRevisionSnapshot(
      [
        {
          path: "src/routes/index.tsx",
          content: "x",
          mimeType: "text/typescript",
          isEntry: false,
        },
        {
          path: "public/a.png",
          encoding: "binary",
          blobDigest: "a".repeat(64),
          sizeBytes: 1,
          mimeType: "image/png",
          isEntry: false,
        },
      ],
      "revision-1",
    );
    expect(result.files.map((file) => file.path)).toEqual([
      "src/routes/index.tsx",
    ]);
    expect(result.binaryFiles).toEqual([
      {
        path: "public/a.png",
        digest: "a".repeat(64),
        sizeBytes: 1,
        mimeType: "image/png",
      },
    ]);
  });
});

describe("SVG in public/, behind the gate", () => {
  const encode = (text: string) => new TextEncoder().encode(text);
  const CLEAN = encode(
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><rect width="10" height="10" fill="#c00"/></svg>',
  );
  const HANDLER = encode(
    '<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"><rect width="1" height="1"/></svg>',
  );
  const DOCTYPE = encode(
    '<?xml version="1.0"?><!DOCTYPE svg PUBLIC "-//W3C//DTD SVG 1.1//EN" "http://www.w3.org/Graphics/SVG/1.1/DTD/svg11.dtd"><svg xmlns="http://www.w3.org/2000/svg"/>',
  );
  const ASSET_ID = "33333333-3333-4333-8333-333333333333";
  const librarySvg = (bytes: Uint8Array) => {
    const url = `/assets/${ASSET_ID}.svg`;
    r2.objects.set(url.slice(1), new Uint8Array(bytes));
    return {
      findAsset: async (id: string) =>
        id === ASSET_ID ? { id, url, size: bytes.byteLength } : null,
      readAssetBytes: async (key: string) => {
        const object = await r2.bucket.get(key);
        return object ? new Uint8Array(await object.arrayBuffer()) : null;
      },
      saveBinaryFile: d1ThemeSourceStore.saveBinaryFile,
    };
  };
  const copy = (bytes: Uint8Array) =>
    copyLibraryAssetToPublic(librarySvg(bytes), {
      storefrontId: STORE,
      themeId: THEME,
      assetId: ASSET_ID,
      path: "public/images/logo.svg",
      expectedSourceGeneration: generation(),
    });
  const themeBlobs = () =>
    [...r2.objects.keys()].filter((key) => key.startsWith("theme-source/"));

  it("refuses every SVG while the gate is closed, however clean", async () => {
    seedSource();
    await expect(upload("public/logo.svg", CLEAN)).rejects.toThrow(
      "SVG files are not supported yet",
    );
    await expect(copy(CLEAN)).rejects.toThrow(
      "SVG files are not supported yet",
    );
    expect(themeBlobs()).toEqual([]);
    expect(generation()).toBe(1);
  });

  it("stores a clean SVG byte for byte once the gate is open", async () => {
    svgGate.value = "open";
    seedSource();
    const saved = await upload("public/logo.svg", CLEAN);
    expect(saved).toMatchObject({
      mimeType: "image/svg+xml",
      blobDigest: sha256(CLEAN),
      sizeBytes: CLEAN.byteLength,
    });
    expect(r2.objects.get(`theme-source/${sha256(CLEAN)}`)).toEqual(CLEAN);
  });

  it("refuses what validateSvg refuses, with its reason, and writes nothing", async () => {
    svgGate.value = "open";
    seedSource();
    await expect(upload("public/a.svg", HANDLER)).rejects.toThrow(
      "Event handler attributes are not allowed",
    );
    await expect(upload("public/b.svg", DOCTYPE)).rejects.toThrow("DOCTYPE");
    const oversized = new Uint8Array(2 * 1024 * 1024 + 1).fill(0x20);
    oversized.set(CLEAN);
    await expect(upload("public/c.svg", oversized)).rejects.toThrow(
      "SVG files are limited to 2 MB",
    );
    // Compressed SVG cannot be parsed before it is stored.
    await expect(upload("public/d.svgz", CLEAN)).rejects.toThrow(
      "THEME_PUBLIC_FILE_REFUSED",
    );
    expect(themeBlobs()).toEqual([]);
    expect(generation()).toBe(1);
  });

  it("checks a library SVG's own bytes on copy, whatever the library recorded", async () => {
    svgGate.value = "open";
    seedSource();
    // The library's metadata is not consulted: only the bytes read here are.
    await expect(copy(HANDLER)).rejects.toThrow(
      "Event handler attributes are not allowed",
    );
    expect(fileRow("public/images/logo.svg")).toBeUndefined();
    await expect(copy(CLEAN)).resolves.toMatchObject({ ok: true });
    expect(fileRow("public/images/logo.svg")).toMatchObject({
      mime_type: "image/svg+xml",
      blob_digest: sha256(CLEAN),
    });
  });
});

describe("the check before a publish activates a revision", () => {
  const encode = (text: string) => new TextEncoder().encode(text);
  const CLEAN = encode(
    '<svg xmlns="http://www.w3.org/2000/svg"><circle r="4"/></svg>',
  );
  const HANDLER = encode(
    '<svg xmlns="http://www.w3.org/2000/svg"><circle r="4" onclick="x()"/></svg>',
  );
  let reads = 0;
  const deps = {
    getRevision: (id: string) => revisions().getRevision(STORE, THEME, id),
    readBlob: (digest: string) => {
      reads += 1;
      return d1ThemeSourceStore.readBinaryFile(digest);
    },
  };
  const latestRevisionId = () =>
    (
      sqlite
        .prepare(
          "SELECT id FROM storefront_theme_revisions ORDER BY revision_number DESC LIMIT 1",
        )
        .get() as { id: string }
    ).id;
  /** Rewrites one manifest entry, as a revision stored under other rules. */
  const editManifest = (
    revisionId: string,
    edit: (manifest: ThemeSourceRevisionManifest) => void,
  ) => {
    const row = sqlite
      .prepare(
        "SELECT source_manifest FROM storefront_theme_revisions WHERE id = ?",
      )
      .get(revisionId) as { source_manifest: string };
    const manifest = JSON.parse(
      row.source_manifest,
    ) as ThemeSourceRevisionManifest;
    edit(manifest);
    sqlite
      .prepare(
        "UPDATE storefront_theme_revisions SET source_manifest = ? WHERE id = ?",
      )
      .run(JSON.stringify(manifest), revisionId);
  };

  beforeEach(() => {
    reads = 0;
  });

  it("stores the decoded MIME and rechecks mismatched rasters at publication", async () => {
    seedSource();
    const bytes = Uint8Array.from(Buffer.from("/9j/2wBDAAYEBQYFBAYGBQYHBwYIChAKCgkJChQODwwQFxQYGBcUFhYaHSUfGhsjHBYWICwgIyYnKSopGR8tMC0oMCUoKSj/2wBDAQcHBwoIChMKChMoGhYaKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCj/wAARCAACAAIDASIAAhEBAxEB/8QAFQABAQAAAAAAAAAAAAAAAAAAAAf/xAAUEAEAAAAAAAAAAAAAAAAAAAAA/8QAFAEBAAAAAAAAAAAAAAAAAAAABP/EABQRAQAAAAAAAAAAAAAAAAAAAAD/2gAMAwEAAhEDEQA/AKWAaI//2Q==", "base64"));
    await upload("public/images/hero.png", bytes);
    expect(fileRow("public/images/hero.png")).toMatchObject({mime_type:"image/jpeg"});
    expect(await findPublishPublicFileProblems(deps, latestRevisionId())).toEqual([]);
    expect(reads).toBe(1);
  });

  it("passes raster files without reading their bytes", async () => {
    seedSource();
    await upload("public/images/hero.png", png());
    expect(
      await findPublishPublicFileProblems(deps, latestRevisionId()),
    ).toEqual([]);
    expect(reads).toBe(0);
  });

  it.each([
    ["robots.txt", "User-agent: *\nDisallow:\n", "text/plain; charset=utf-8"],
    [
      "sitemap.xml",
      '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"/>',
      "application/xml; charset=utf-8",
    ],
    ["data.json", '{"hello":"世界"}', "application/json; charset=utf-8"],
    [
      "site.webmanifest",
      '{"name":"Shop"}',
      "application/manifest+json; charset=utf-8",
    ],
  ])(
    "stores, freezes and checks uploaded %s through the existing bytes path",
    async (name, content, mimeType) => {
      seedSource();
      const bytes = new TextEncoder().encode(content);
      const saved = await upload(`public/${name}`, bytes);
      expect(saved).toMatchObject({
        mimeType,
        blobDigest: sha256(bytes),
        sizeBytes: bytes.byteLength,
      });
      expect(r2.objects.get(`theme-source/${sha256(bytes)}`)).toEqual(bytes);
      // Metadata-only revisions intentionally have no inline source snapshot.
      // Exercise the same blob-backed materialization used by the build.
      const revision = await revisions().materializeRevision(
        STORE,
        THEME,
        latestRevisionId(),
      );
      expect(revision).not.toBeNull();
      const input = normalizeRevisionSnapshot(revision!.snapshot, revision!.id);
      expect(input.binaryFiles).toEqual([
        expect.objectContaining({
          path: `public/${name}`,
          mimeType,
          digest: sha256(bytes),
        }),
      ]);
      expect(await findPublishPublicFileProblems(deps, revision!.id)).toEqual(
        [],
      );
      expect(reads).toBe(1);
    },
  );

  it("rejects invalid text before any blob or workspace write", async () => {
    seedSource();
    const before = generation();
    await expect(
      upload("public/site.webmanifest", new TextEncoder().encode("[]")),
    ).rejects.toThrow("A web manifest must be a JSON object");
    expect(generation()).toBe(before);
    expect(fileRow("public/site.webmanifest")).toBeUndefined();
    expect(r2.objects.size).toBe(0);
  });

  it("rechecks data text content, digest and size before publishing", async () => {
    seedSource();
    await upload("public/data.json", new TextEncoder().encode("{}"));
    const revisionId = latestRevisionId();
    const invalid = new TextEncoder().encode("{broken");
    await blobStore().putImmutable({
      digest: sha256(invalid),
      content: invalid,
      mimeType: "application/json",
    });
    editManifest(revisionId, (manifest) => {
      const entry = manifest.files.find(
        (file) => file.path === "public/data.json",
      )!;
      entry.digest = sha256(invalid);
      entry.sizeBytes = invalid.byteLength;
    });
    await expect(assertPublishPublicFiles(deps, revisionId)).rejects.toThrow(
      "valid JSON",
    );
    editManifest(revisionId, (manifest) => {
      manifest.files.find(
        (file) => file.path === "public/data.json",
      )!.sizeBytes = 26 * 1024 * 1024;
    });
    const previousReads = reads;
    await expect(assertPublishPublicFiles(deps, revisionId)).rejects.toThrow(
      "Files are limited to 25 MB",
    );
    expect(reads).toBe(previousReads);
  });

  it("reads and re-checks an SVG, under the gate and rules as they are now", async () => {
    svgGate.value = "open";
    seedSource();
    await upload("public/logo.svg", CLEAN);
    const revisionId = latestRevisionId();
    expect(await findPublishPublicFileProblems(deps, revisionId)).toEqual([]);
    expect(reads).toBe(1);

    // Stored while SVG was served; the gate closed again since.
    svgGate.value = "closed";
    await expect(assertPublishPublicFiles(deps, revisionId)).rejects.toThrow(
      "PUBLISH_PUBLIC_FILE_REFUSED: public/logo.svg: SVG files are not supported yet",
    );
  });

  it("refuses an SVG that rules stricter than its writer's refuse", async () => {
    svgGate.value = "open";
    seedSource();
    await upload("public/logo.svg", CLEAN);
    const revisionId = latestRevisionId();
    // Bytes that passed whatever checked them then, and fail today's rules.
    await blobStore().putImmutable({
      digest: sha256(HANDLER),
      content: HANDLER,
      mimeType: "image/svg+xml",
    });
    editManifest(revisionId, (manifest) => {
      const entry = manifest.files.find(
        (file) => file.path === "public/logo.svg",
      )!;
      entry.digest = sha256(HANDLER);
      entry.sizeBytes = HANDLER.byteLength;
    });
    expect(await findPublishPublicFileProblems(deps, revisionId)).toEqual([
      expect.stringContaining(
        "public/logo.svg: Event handler attributes are not allowed",
      ),
    ]);
  });

  it("refuses by name a blob the store cannot produce intact", async () => {
    svgGate.value = "open";
    seedSource();
    await upload("public/logo.svg", CLEAN);
    const revisionId = latestRevisionId();
    // Other bytes under the same key: this store verifies, and refuses them.
    r2.objects.set(`theme-source/${sha256(CLEAN)}`, HANDLER);
    expect(await findPublishPublicFileProblems(deps, revisionId)).toEqual([
      expect.stringMatching(
        /^public\/logo\.svg: The stored bytes could not be read \(THEME_SOURCE_BLOB_INTEGRITY_FAILURE/,
      ),
    ]);
    // And none at all.
    r2.objects.delete(`theme-source/${sha256(CLEAN)}`);
    expect(await findPublishPublicFileProblems(deps, revisionId)).toEqual([
      expect.stringContaining(
        "public/logo.svg: The stored bytes could not be read",
      ),
    ]);
  });

  it("checks the digest itself when the store does not", async () => {
    svgGate.value = "open";
    seedSource();
    await upload("public/logo.svg", CLEAN);
    const trusting = { ...deps, readBlob: async () => HANDLER };
    expect(
      await findPublishPublicFileProblems(trusting, latestRevisionId()),
    ).toEqual([
      "public/logo.svg: The stored bytes do not match the revision's digest.",
    ]);
  });

  it("refuses an oversized SVG without reading it", async () => {
    svgGate.value = "open";
    seedSource();
    await upload("public/logo.svg", CLEAN);
    const revisionId = latestRevisionId();
    editManifest(revisionId, (manifest) => {
      manifest.files.find(
        (file) => file.path === "public/logo.svg",
      )!.sizeBytes = 2 * 1024 * 1024 + 1;
    });
    expect(await findPublishPublicFileProblems(deps, revisionId)).toEqual([
      "public/logo.svg: SVG files are limited to 2 MB.",
    ]);
    expect(reads).toBe(0);
  });

  it("refuses a text file in public/, however it got into the revision", async () => {
    seedSource();
    await upload("public/images/hero.png", png());
    const revisionId = latestRevisionId();
    editManifest(revisionId, (manifest) => {
      manifest.files.push({
        path: "public/evil.svg",
        digest: sha256("<svg/>"),
        sizeBytes: 6,
        mimeType: "image/svg+xml",
        isEntry: false,
      });
    });
    expect(await findPublishPublicFileProblems(deps, revisionId)).toEqual([
      "public/evil.svg: Files in public/ are uploaded, not written as text.",
    ]);
  });

  it("refuses a revision it cannot find", async () => {
    await expect(
      assertPublishPublicFiles(deps, "00000000-0000-4000-8000-000000000000"),
    ).rejects.toThrow("PUBLISH_PUBLIC_FILE_REFUSED");
  });
});

describe("binary files under src/ (docs/astro-theme-plan.md 5.2.5)", () => {
  const source = (
    path: string,
    bytes: Uint8Array,
    expectedSourceGeneration = generation(),
    extra: { expectedFileId?: string; expectedVersion?: number } = {},
  ) =>
    d1ThemeSourceStore.saveBinaryFile(
      STORE,
      THEME,
      {
        path,
        bytes,
        ...(extra.expectedFileId
          ? extra
          : { expectMissing: true }),
      },
      { expectedSourceGeneration, allowSourceAssets: true },
    );
  /** A binary row as a write would leave it, without the write: for quotas. */
  const seedBinary = (path: string, sizeBytes: number) =>
    sqlite
      .prepare(
        `INSERT INTO storefront_theme_files
          (id, storefront_id, theme_id, path, content, encoding, blob_digest, size_bytes, mime_type, version, created_at, updated_at)
         VALUES (?, ?, ?, ?, '', 'binary', ?, ?, 'image/png', 1, 'now', 'now')`,
      )
      .run(`seed-${path}`, STORE, THEME, path, "c".repeat(64), sizeBytes);

  it("are refused by every caller that has not opted in, as before", async () => {
    seedSource();
    await expect(upload("src/assets/hero.png", solidPng(4, 4))).rejects.toThrow(
      "THEME_PUBLIC_FILE_REFUSED: src/assets/hero.png: Only files under public/",
    );
    expect(r2.objects.size).toBe(0);
    expect(generation()).toBe(1);
  });

  it("are stored by reference for a caller that has, and carried into the revision and the build", async () => {
    seedSource();
    const bytes = solidPng(16, 9);
    const saved = await source("src/assets/hero.png", bytes);
    expect(saved).toMatchObject({
      encoding: "binary",
      blobDigest: sha256(bytes),
      mimeType: "image/png",
    });
    expect(r2.objects.get(`theme-source/${sha256(bytes)}`)).toEqual(bytes);
    const revision = await revisions().materializeRevision(
      STORE,
      THEME,
      (
        sqlite
          .prepare(
            "SELECT id FROM storefront_theme_revisions ORDER BY revision_number DESC LIMIT 1",
          )
          .get() as { id: string }
      ).id,
    );
    const input = normalizeRevisionSnapshot(revision!.snapshot, revision!.id);
    expect(input.binaryFiles).toEqual([
      expect.objectContaining({ path: "src/assets/hero.png", digest: sha256(bytes) }),
    ]);
  });

  it("refuses SVG, other formats, oversized images and unreadable headers, and writes nothing", async () => {
    seedSource();
    const svg = new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg"/>');
    await expect(source("src/assets/logo.svg", svg)).rejects.toThrow("keep them in public/");
    await expect(source("src/assets/clip.mp4", png())).rejects.toThrow("Under src/, only PNG");
    await expect(
      source("src/assets/bomb.png", declaredPng(20_000, 20_000)),
    ).rejects.toThrow("16383 pixels a side");
    await expect(source("src/assets/bad.png", png())).rejects.toThrow(
      "dimensions could not be read",
    );
    await expect(source("src/.cache/x.png", solidPng(2, 2))).rejects.toThrow(
      "THEME_PUBLIC_FILE_REFUSED",
    );
    expect(r2.objects.size).toBe(0);
    expect(generation()).toBe(1);
  });

  it("share public/'s quota: count and total", async () => {
    seedSource();
    for (let index = 0; index < THEME_PUBLIC_LIMITS.maxFiles - 1; index++) {
      seedBinary(`public/seed/${index}.png`, 1);
    }
    await source("src/assets/last.png", solidPng(2, 2));
    await expect(source("src/assets/over.png", solidPng(2, 2))).rejects.toThrow(
      "public/ and src/ hold at most 5000 binary files together",
    );

    sqlite.exec("DELETE FROM storefront_theme_files WHERE id LIKE 'seed-%'");
    seedBinary("public/big.png", THEME_PUBLIC_LIMITS.maxTotalBytes - 10);
    await expect(source("src/assets/more.png", solidPng(8, 8))).rejects.toThrow(
      "MB of binary files together",
    );
  });

  it("let only one of two writes from the same generation land", async () => {
    seedSource();
    for (let index = 0; index < THEME_PUBLIC_LIMITS.maxFiles - 1; index++) {
      seedBinary(`public/seed/${index}.png`, 1);
    }
    // Each fits the quota on its own; together they would exceed it.
    const from = generation();
    const results = await Promise.allSettled([
      source("src/assets/a.png", solidPng(3, 3), from),
      source("src/assets/b.png", solidPng(4, 4), from),
    ]);
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    expect(results.filter((result) => result.status === "rejected")).toHaveLength(1);
    expect(
      sqlite
        .prepare(
          "SELECT COUNT(*) AS n FROM storefront_theme_files WHERE encoding = 'binary' AND deleted_at IS NULL",
        )
        .get(),
    ).toEqual({ n: THEME_PUBLIC_LIMITS.maxFiles });
    expect(generation()).toBe(from + 1);
  });

  it("keep OCC: a replace from a stale version changes nothing", async () => {
    seedSource();
    const first = await source("src/assets/hero.png", solidPng(4, 4));
    const second = await source("src/assets/hero.png", solidPng(5, 5), generation(), {
      expectedFileId: first.id,
      expectedVersion: first.version,
    });
    expect(second.version).toBe(first.version + 1);
    // Another tab still holds the first version.
    await expect(
      source("src/assets/hero.png", solidPng(6, 6), generation(), {
        expectedFileId: first.id,
        expectedVersion: first.version,
      }),
    ).rejects.toThrow("CONFLICT_VERSION_MISMATCH");
    expect(fileRow("src/assets/hero.png")?.blob_digest).toBe(sha256(solidPng(5, 5)));
  });

  it("pass the publish check by path, unread, and are refused there when the rules refuse them", async () => {
    seedSource();
    await source("src/assets/hero.png", solidPng(4, 4));
    const revisionId = (
      sqlite
        .prepare(
          "SELECT id FROM storefront_theme_revisions ORDER BY revision_number DESC LIMIT 1",
        )
        .get() as { id: string }
    ).id;
    let reads = 0;
    const deps = {
      getRevision: (id: string) => revisions().getRevision(STORE, THEME, id),
      readBlob: (digest: string) => {
        reads += 1;
        return d1ThemeSourceStore.readBinaryFile(digest);
      },
    };
    expect(await findPublishPublicFileProblems(deps, revisionId)).toEqual([]);
    expect(reads).toBe(0);

    // A revision stored under other rules: a binary SVG under src/.
    const row = sqlite
      .prepare("SELECT source_manifest FROM storefront_theme_revisions WHERE id = ?")
      .get(revisionId) as { source_manifest: string };
    const manifest = JSON.parse(row.source_manifest) as ThemeSourceRevisionManifest;
    manifest.files.push({
      path: "src/assets/logo.svg",
      digest: "d".repeat(64),
      sizeBytes: 10,
      mimeType: "image/svg+xml",
      isEntry: false,
      encoding: "binary",
    });
    sqlite
      .prepare("UPDATE storefront_theme_revisions SET source_manifest = ? WHERE id = ?")
      .run(JSON.stringify(manifest), revisionId);
    expect(await findPublishPublicFileProblems(deps, revisionId)).toEqual([
      "src/assets/logo.svg: SVG files are not accepted under src/; keep them in public/.",
    ]);
  });

  it("keep history: an earlier revision reads its own bytes, and rollback restores them", async () => {
    seedSource();
    const original = solidPng(4, 4, [10, 20, 30]);
    const saved = await source("src/assets/hero.png", original);
    const atOriginal = (
      sqlite
        .prepare("SELECT MAX(revision_number) AS n FROM storefront_theme_revisions")
        .get() as { n: number }
    ).n;
    await source("src/assets/hero.png", solidPng(4, 4, [200, 200, 200]), generation(), {
      expectedFileId: saved.id,
      expectedVersion: saved.version,
    });

    const earlier = await revisions().materializeRevisionByNumber(STORE, THEME, atOriginal);
    const entry = earlier.snapshot.find((file) => file.path === "src/assets/hero.png") as
      | { blobDigest: string }
      | undefined;
    expect(entry?.blobDigest).toBe(sha256(original));
    expect(await d1ThemeSourceStore.readBinaryFile(sha256(original))).toEqual(original);

    await revisions().rollbackToRevision(STORE, THEME, atOriginal, {
      expectedSourceGeneration: generation(),
    });
    expect(fileRow("src/assets/hero.png")?.blob_digest).toBe(sha256(original));
  });
});

describe("text in public/", () => {
  it("is refused at the write every text save goes through", async () => {
    seedSource();
    // Below every request schema: the DAL itself refuses.
    await expect(
      storefrontThemeFileDal.saveFilesBatch(
        STORE,
        THEME,
        [
          {
            path: "public/evil.svg",
            content: '<svg xmlns="http://www.w3.org/2000/svg" onload="x()"/>',
            expectMissing: true,
          },
        ],
        { expectedSourceGeneration: 1 },
      ),
    ).rejects.toThrow("Files in public/ are uploaded, not written as text");
    expect(fileRow("public/evil.svg")).toBeUndefined();
    expect(generation()).toBe(1);
  });

  it("is refused by the build, whatever wrote it into the revision", () => {
    expect(() =>
      normalizeRevisionSnapshot(
        [
          {
            path: "src/routes/index.tsx",
            content: "x",
            mimeType: "text/typescript",
            isEntry: false,
          },
          {
            path: "public/evil.svg",
            content: "<svg/>",
            mimeType: "image/svg+xml",
            isEntry: false,
          },
        ],
        "revision-1",
      ),
    ).toThrow("PUBLIC_FILE_REFUSED");
  });
});

describe("route collisions by the Theme's recorded framework", () => {
  const seedText = (path: string, content: string) =>
    sqlite
      .prepare(
        `INSERT INTO storefront_theme_files
          (id, storefront_id, theme_id, path, content, mime_type, version, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, 'text/plain', 1, 'now', 'now')`,
      )
      .run(`text-${path}`, STORE, THEME, path, content);
  const recordFramework = (framework: string | null) =>
    sqlite
      .prepare("UPDATE storefront_themes SET framework = ? WHERE id = ?")
      .run(framework, THEME);
  const START_ROUTE = `import { createFileRoute } from "@tanstack/react-router";
export const Route = createFileRoute("/lookbook.png")({ component: () => null });`;
  /** Astro's pages beside the Starter's leftover Start routes. */
  const seedHybrid = () => {
    seedSource();
    seedText(
      "src/routes/__root.tsx",
      'import { createRootRoute } from "@tanstack/react-router"; export const Route = createRootRoute({});',
    );
    seedText("src/routes/lookbook[.]png.tsx", START_ROUTE);
    seedText("astro.config.mjs", "export default {};");
    seedText("src/pages/index.astro", "<h1>Home</h1>");
    seedText("src/pages/og.png.ts", "export const GET = () => new Response();");
  };

  it("refuses on an Astro Theme an upload an Astro page would shadow, and writes nothing", async () => {
    seedHybrid();
    recordFramework("astro");
    await expect(upload("public/og.png", png())).rejects.toThrow(
      "THEME_PUBLIC_FILE_REFUSED: public/og.png: A page of the Theme already answers this URL.",
    );
    expect(r2.objects.size).toBe(0);
    expect(fileRow("public/og.png")).toBeUndefined();
    expect(generation()).toBe(1);

    // Start's leftover route is not one of this Theme's pages.
    await expect(upload("public/lookbook.png", png())).resolves.toMatchObject({
      path: "public/lookbook.png",
    });
  });

  it("refuses on an Astro Theme a copy onto an Astro page, and changes nothing", async () => {
    seedHybrid();
    recordFramework("astro");
    const saved = await upload("public/images/hero.png", png());
    const before = generation();
    await expect(
      d1ThemeSourceStore.saveFilesBatch(STORE, THEME, [], {
        expectedSourceGeneration: before,
        binaryCopies: [
          {
            from: "public/images/hero.png",
            to: "public/og.png",
            expectedFileId: saved.id,
            expectedVersion: saved.version,
          },
        ],
      }),
    ).rejects.toThrow("THEME_PUBLIC_FILE_REFUSED: public/og.png");
    expect(fileRow("public/og.png")).toBeUndefined();
    expect(generation()).toBe(before);
  });

  it("keeps judging a Start Theme, recorded or not, by its Start routes only", async () => {
    seedHybrid();
    for (const framework of [null, "tanstack-start"]) {
      recordFramework(framework);
      await expect(upload("public/lookbook.png", png())).rejects.toThrow(
        "A page of the Theme already answers this URL.",
      );
    }
    // Astro's page is no route of a Start Theme.
    await expect(upload("public/og.png", png())).resolves.toMatchObject({
      path: "public/og.png",
    });
  });

  it("refuses an upload to a Theme recorded with a framework Morph does not know", async () => {
    seedSource();
    recordFramework("nuxt");
    await expect(upload("public/hero.png", png())).rejects.toThrow(
      "THEME_FRAMEWORK_UNKNOWN",
    );
    expect(r2.objects.size).toBe(0);
    expect(generation()).toBe(1);
  });
});

describe("a revision's source blobs, against the Theme's last committed manifest", () => {
  const spies: Array<{ mockRestore: () => void }> = [];
  const spyOnPut = () => {
    const spy = vi.spyOn(r2.bucket, "put");
    spies.push(spy);
    return spy;
  };
  afterEach(() => {
    for (const spy of spies.splice(0)) spy.mockRestore();
  });
  const revisionCount = () =>
    (
      sqlite
        .prepare("SELECT COUNT(*) AS n FROM storefront_theme_revisions")
        .get() as { n: number }
    ).n;
  const sourceBlobPuts = (put: { mock: { calls: unknown[][] } }) =>
    put.mock.calls.filter(([key]) =>
      String(key).startsWith("theme-source/"),
    ).length;

  it("puts only what that manifest does not already name", async () => {
    seedSource();
    await revisions().createRevision(STORE, THEME, {
      expectedSourceGeneration: 1,
    });
    const put = spyOnPut();

    await revisions().createRevision(STORE, THEME, {
      expectedSourceGeneration: 1,
    });
    expect(sourceBlobPuts(put)).toBe(0);

    await d1ThemeSourceStore.saveFile(
      STORE,
      THEME,
      "src/routes/index.tsx",
      "export default 2;",
      "text/typescript",
      {
        expectedSourceGeneration: 1,
        expectedFileId: "file-route",
        expectedVersion: 1,
        createRevision: true,
      },
    );
    expect(sourceBlobPuts(put)).toBe(1);
    expect(r2.objects.has(`theme-source/${sha256("export default 2;")}`)).toBe(
      true,
    );
  });

  it("puts everything when the last revision is a legacy snapshot", async () => {
    seedSource();
    await revisions().createRevision(STORE, THEME, {
      expectedSourceGeneration: 1,
    });
    sqlite
      .prepare(
        `INSERT INTO storefront_theme_revisions
          (id, storefront_id, theme_id, revision_number, message, source, snapshot, created_at, updated_at)
         VALUES ('legacy', ?, ?, 99, 'legacy', 'manual', '[]', 'now', 'now')`,
      )
      .run(STORE, THEME);
    const put = spyOnPut();

    await revisions().createRevision(STORE, THEME, {
      expectedSourceGeneration: 1,
    });

    expect(sourceBlobPuts(put)).toBe(1);
  });

  it("never takes another Theme's manifest as proof a blob exists", async () => {
    seedSource();
    sqlite.exec(`
      INSERT INTO storefront_themes (id, storefront_id, name, status, source_generation, created_at, updated_at)
      VALUES ('theme-b', 'storefront-a', 'Theme B', 'draft', 1, 'now', 'now');
    `);
    sqlite
      .prepare(
        `INSERT INTO storefront_theme_revisions
          (id, storefront_id, theme_id, revision_number, message, source, snapshot, source_manifest, created_at, updated_at)
         VALUES ('other', ?, 'theme-b', 1, 'other', 'manual', '[]', ?, 'now', 'now')`,
      )
      .run(
        STORE,
        JSON.stringify({
          version: 1,
          algorithm: "sha256",
          files: [
            {
              path: "src/routes/index.tsx",
              digest: sha256("export default 1;"),
              sizeBytes: 17,
              mimeType: "text/typescript",
              isEntry: false,
            },
          ],
        }),
      );

    await revisions().createRevision(STORE, THEME, {
      expectedSourceGeneration: 1,
    });

    expect(r2.objects.has(`theme-source/${sha256("export default 1;")}`)).toBe(
      true,
    );
  });

  it("deletes a page under exactly one revision", async () => {
    seedSource();
    sqlite
      .prepare(
        `INSERT INTO storefront_theme_files
          (id, storefront_id, theme_id, path, content, mime_type, version, created_at, updated_at)
         VALUES ('file-about', ?, ?, 'src/routes/about.tsx', 'export default 3;', 'text/typescript', 1, 'now', 'now')`,
      )
      .run(STORE, THEME);

    await d1ThemeSourceStore.deleteFile(
      STORE,
      THEME,
      "src/routes/about.tsx",
      "file-about",
      1,
      {
        expectedSourceGeneration: 1,
        requireRevision: true,
        revisionMessage: "Delete page /about",
      },
    );

    expect(revisionCount()).toBe(1);
    expect(fileRow("src/routes/about.tsx")).toBeUndefined();
    expect(latestManifest()?.files.map((file) => file.path)).toEqual([
      "src/routes/about.tsx",
      "src/routes/index.tsx",
    ]);
  });

  it("refuses a page delete whose revision cannot be written, and keeps the file", async () => {
    seedSource();
    spyOnPut().mockRejectedValue(new Error("R2_PUT_FAILED"));

    await expect(
      d1ThemeSourceStore.deleteFile(
        STORE,
        THEME,
        "src/routes/index.tsx",
        "file-route",
        1,
        { expectedSourceGeneration: 1, requireRevision: true },
      ),
    ).rejects.toThrow("R2_PUT_FAILED");

    expect(fileRow("src/routes/index.tsx")).toBeDefined();
    expect(revisionCount()).toBe(0);
    expect(generation()).toBe(1);
  });
});

describe("staging binary files by digest, then committing the set", () => {
  const stage = (path: string, bytes: Uint8Array) =>
    d1ThemeSourceStore.stageBinaryFile({ path, bytes });
  const commit = (
    files: Array<{
      path: string;
      digest: string;
      expectMissing?: boolean;
      expectedFileId?: string;
      expectedVersion?: number;
    }>,
    expectedSourceGeneration = generation(),
  ) =>
    d1ThemeSourceStore.saveFilesBatch(STORE, THEME, [], {
      expectedSourceGeneration,
      binaryFiles: files,
    });
  const binaryRows = () =>
    sqlite
      .prepare(
        "SELECT path FROM storefront_theme_files WHERE encoding = 'binary' AND deleted_at IS NULL ORDER BY path",
      )
      .all() as Array<{ path: string }>;
  const revisionCount = () =>
    (
      sqlite
        .prepare("SELECT COUNT(*) AS n FROM storefront_theme_revisions")
        .get() as { n: number }
    ).n;
  const blobCount = (digest: string) =>
    [...r2.objects.keys()].filter((key) => key.endsWith(digest)).length;

  it("stores bytes by digest once, and says so when asked again", async () => {
    const bytes = png(40, 3);
    const putSpy = vi.spyOn(r2.bucket, "put");

    const first = await stage("public/a.png", bytes);
    const again = await stage("public/a.png", bytes);
    // The same bytes under another name are the same blob.
    const renamed = await stage("public/b.png", bytes);

    expect(first).toMatchObject({
      digest: sha256(bytes),
      sizeBytes: 40,
      mimeType: "image/png",
      stored: true,
    });
    expect(again.stored).toBe(false);
    expect(renamed.stored).toBe(false);
    expect(putSpy).toHaveBeenCalledTimes(1);
    expect(blobCount(sha256(bytes))).toBe(1);
    // Staging names no Theme row and checks no generation.
    expect(binaryRows()).toEqual([]);
    expect(generation()).toBe(1);
  });

  it("refuses at staging what the file contract refuses, and stores nothing", async () => {
    await expect(stage("public/a.png", new Uint8Array(16).fill(1))).rejects.toThrow(
      "THEME_PUBLIC_FILE_REFUSED",
    );
    await expect(stage("src/a.png", png())).rejects.toThrow(
      "THEME_PUBLIC_FILE_REFUSED",
    );
    await expect(stage("public/.secret.png", png())).rejects.toThrow(
      "THEME_PUBLIC_FILE_REFUSED",
    );
    await expect(
      stage("public/big.png", png(THEME_PUBLIC_LIMITS.maxFileBytes + 1)),
    ).rejects.toThrow("THEME_PUBLIC_FILE_REFUSED");
    expect(r2.objects.size).toBe(0);
  });

  it("commits many files with one generation bump, one revision and no big statement", async () => {
    seedSource();
    const files = await Promise.all(
      Array.from({ length: 30 }, async (_, index) => {
        const bytes = png(32 + index, index + 1);
        const staged = await stage(`public/img/${index}.png`, bytes);
        return { path: staged.path, digest: staged.digest, expectMissing: true };
      }),
    );
    const before = generation();
    const revisionsBefore = revisionCount();
    let widest = 0;
    const original = env.DATABASE.prepare.bind(env.DATABASE);
    vi.spyOn(env.DATABASE, "prepare").mockImplementation((sql: string) => {
      const statement = original(sql);
      return {
        ...statement,
        bind: (...args: unknown[]) => {
          widest = Math.max(widest, args.length);
          return statement.bind(...args);
        },
      } as ReturnType<typeof env.DATABASE.prepare>;
    });

    const saved = await commit(files);

    expect(generation()).toBe(before + 1);
    expect(saved.sourceGeneration).toBe(before + 1);
    expect(revisionCount()).toBe(revisionsBefore + 1);
    expect(binaryRows()).toHaveLength(30);
    expect(saved.binaryFiles).toHaveLength(30);
    expect(fileRow("public/img/7.png")).toMatchObject({
      encoding: "binary",
      blob_digest: sha256(png(39, 8)),
      size_bytes: 39,
      mime_type: "image/png",
      version: 1,
    });
    expect(widest).toBeGreaterThan(0);
    expect(widest).toBeLessThan(100);
    // The revision names every file, by digest.
    expect(latestManifest()?.files.filter((f) => f.path.startsWith("public/"))).toHaveLength(30);
  });

  it("replaces a file at its version in the same commit as new ones", async () => {
    seedSource();
    const existing = await upload("public/hero.png", png(50, 9));
    const next = await stage("public/hero.png", png(60, 9));
    const added = await stage("public/new.png", png(61, 4));
    const before = generation();

    const saved = await commit([
      {
        path: "public/hero.png",
        digest: next.digest,
        expectedFileId: existing.id,
        expectedVersion: existing.version,
      },
      { path: "public/new.png", digest: added.digest, expectMissing: true },
    ]);

    expect(generation()).toBe(before + 1);
    expect(fileRow("public/hero.png")).toMatchObject({
      blob_digest: next.digest,
      version: 2,
    });
    expect(saved.binaryFiles).toContainEqual({
      path: "public/hero.png",
      id: existing.id,
      version: 2,
    });
    expect(fileRow("public/new.png")?.version).toBe(1);
  });

  it("refuses the whole set when one file's version moved, and writes nothing", async () => {
    seedSource();
    const existing = await upload("public/hero.png", png(50, 9));
    const staged = await Promise.all(
      [1, 2, 3].map((n) => stage(`public/set/${n}.png`, png(70 + n, n))),
    );
    const replacement = await stage("public/hero.png", png(80, 9));
    const before = generation();
    const revisionsBefore = revisionCount();

    await expect(
      commit([
        ...staged.map((file) => ({
          path: file.path,
          digest: file.digest,
          expectMissing: true,
        })),
        {
          path: "public/hero.png",
          digest: replacement.digest,
          expectedFileId: existing.id,
          // Someone saved it since the plan was made.
          expectedVersion: existing.version + 1,
        },
      ]),
    ).rejects.toThrow("CONFLICT_VERSION_MISMATCH");

    expect(binaryRows()).toEqual([{ path: "public/hero.png" }]);
    expect(fileRow("public/hero.png")?.blob_digest).toBe(sha256(png(50, 9)));
    expect(generation()).toBe(before);
    expect(revisionCount()).toBe(revisionsBefore);
  });

  it("holds the set to the database's own guards when the workspace moves after it was read", async () => {
    seedSource();
    const staged = await Promise.all(
      [1, 2].map((n) => stage(`public/set/${n}.png`, png(70 + n, n))),
    );
    const stale = generation();
    // The generation advances between the caller's read and its commit.
    await upload("public/other.png", png(33, 2), stale);
    const before = generation();

    await expect(
      commit(
        staged.map((file) => ({
          path: file.path,
          digest: file.digest,
          expectMissing: true,
        })),
        stale,
      ),
    ).rejects.toThrow("CONFLICT_SOURCE_GENERATION_MISMATCH");

    expect(binaryRows()).toEqual([{ path: "public/other.png" }]);
    expect(generation()).toBe(before);
  });

  it("refuses the whole set when one file is not what its path says", async () => {
    seedSource();
    const good = await stage("public/good.png", png(50, 2));
    // Staged as a PNG, then named as a font at commit: the bytes are judged
    // against the commit's path, not the staging's.
    const pngBytes = await stage("public/real.png", png(51, 3));
    const before = generation();

    await expect(
      commit([
        { path: good.path, digest: good.digest, expectMissing: true },
        { path: "public/fake.woff2", digest: pngBytes.digest, expectMissing: true },
      ]),
    ).rejects.toThrow("THEME_PUBLIC_FILE_REFUSED");

    expect(binaryRows()).toEqual([]);
    expect(generation()).toBe(before);
  });

  it("refuses a digest that was never staged, and a path the contract refuses", async () => {
    seedSource();
    const good = await stage("public/good.png", png(50, 2));
    const before = generation();

    await expect(
      commit([
        { path: good.path, digest: good.digest, expectMissing: true },
        { path: "public/ghost.png", digest: "e".repeat(64), expectMissing: true },
      ]),
    ).rejects.toThrow("BINARY_NOT_STAGED");
    await expect(
      commit([
        { path: good.path, digest: good.digest, expectMissing: true },
        { path: "public/assets/x.png", digest: good.digest, expectMissing: true },
      ]),
    ).rejects.toThrow("THEME_PUBLIC_FILE_REFUSED");
    await expect(
      commit([{ path: "src/x.png", digest: good.digest, expectMissing: true }]),
    ).rejects.toThrow("THEME_PUBLIC_FILE_REFUSED");

    expect(binaryRows()).toEqual([]);
    expect(generation()).toBe(before);
  });

  it("tells which digests still need their bytes", async () => {
    const stored = await stage("public/a.png", png(40, 3));
    const absent = sha256(png(41, 4));

    expect(
      await d1ThemeSourceStore.missingBinaryDigests([
        stored.digest,
        absent,
        absent,
      ]),
    ).toEqual([absent]);
  });

  it("commits the owner's 364-file site, reading staged bytes back one file at a time", async () => {
    seedSource();
    const files = [];
    for (let index = 0; index < 364; index++) {
      const staged = await stage(
        `public/many/${index}.png`,
        png(40 + (index % 100), 1 + Math.floor(index / 100)),
      );
      files.push({
        path: staged.path,
        digest: staged.digest,
        expectMissing: true,
      });
    }
    const original = r2.bucket.get.bind(r2.bucket);
    let inFlight = 0;
    let widest = 0;
    let reads = 0;
    let heldBytes = 0;
    let mostHeldBytes = 0;
    vi.spyOn(r2.bucket, "get").mockImplementation(async (key: string) => {
      inFlight += 1;
      widest = Math.max(widest, inFlight);
      reads += 1;
      const object = await original(key);
      if (!object) {
        inFlight -= 1;
        return object;
      }
      return {
        ...object,
        arrayBuffer: async () => {
          const buffer = await object.arrayBuffer();
          heldBytes += buffer.byteLength;
          mostHeldBytes = Math.max(mostHeldBytes, heldBytes);
          // A read is over once the next one starts: the commit keeps no
          // bytes between files.
          queueMicrotask(() => {
            heldBytes -= buffer.byteLength;
          });
          inFlight -= 1;
          return buffer;
        },
      };
    });
    const before = generation();

    const saved = await commit(files);

    expect(saved.binaryFiles).toHaveLength(364);
    expect(binaryRows()).toHaveLength(364);
    expect(generation()).toBe(before + 1);
    expect(reads).toBe(364);
    // Never two reads open together, and never more than one file's bytes
    // outstanding at once (the largest here is 139 bytes).
    expect(widest).toBe(1);
    expect(mostHeldBytes).toBeLessThanOrEqual(139);
  });

  // Each read of staged bytes is a request to the blob store, and one
  // invocation may make 10,000 by default. A set may put the same bytes at
  // many paths; they are read once.
  it("reads staged bytes once per digest, however many paths name them", async () => {
    seedSource();
    const digests: string[] = [];
    for (let index = 0; index < 40; index++) {
      digests.push(
        (await stage(`public/seed/${index}.png`, png(40 + index, 2))).digest,
      );
    }
    const files = Array.from({ length: 2000 }, (_, index) => ({
      path: `public/many/${index}.png`,
      digest: digests[index % digests.length]!,
      expectMissing: true,
    }));
    const original = r2.bucket.get.bind(r2.bucket);
    const read: string[] = [];
    vi.spyOn(r2.bucket, "get").mockImplementation(async (key: string) => {
      read.push(key);
      return original(key);
    });
    const { env } = await import("cloudflare:workers");
    const batch = vi.spyOn((env as any).DATABASE, "batch");
    const before = generation();

    const saved = await commit(files);

    expect(saved.binaryFiles).toHaveLength(2000);
    expect(binaryRows()).toHaveLength(2000);
    expect(generation()).toBe(before + 1);
    expect(read).toHaveLength(40);
    expect(new Set(read).size).toBe(40);
    // And the rows are one transaction, one request to the database.
    expect(batch).toHaveBeenCalledTimes(1);
  });

  it("reports the first refused file in the commit's order, whatever order the bytes are read in", async () => {
    seedSource();
    const staged = await stage("public/a.png", png(52, 4));
    const never = sha256(png(53, 5));
    const before = generation();

    await expect(
      commit([
        { path: "public/a.png", digest: staged.digest, expectMissing: true },
        { path: "public/b.png", digest: never, expectMissing: true },
        // The first digest again, at a path whose format it is not.
        { path: "public/c.jpg", digest: staged.digest, expectMissing: true },
      ]),
    ).rejects.toThrow(/BINARY_NOT_STAGED: "public\/b\.png"/);
    await expect(
      commit([
        { path: "public/a.png", digest: staged.digest, expectMissing: true },
        { path: "public/c.jpg", digest: staged.digest, expectMissing: true },
        { path: "public/b.png", digest: never, expectMissing: true },
      ]),
    ).rejects.toThrow(/THEME_PUBLIC_FILE_REFUSED: public\/c\.jpg/);

    expect(binaryRows()).toEqual([]);
    expect(generation()).toBe(before);
  });

  it("refuses a set over 5000 files cleanly, and writes nothing", async () => {
    seedSource();
    const shared = await stage("public/one.png", png(40, 6));
    const files = Array.from(
      { length: THEME_PUBLIC_LIMITS.maxFiles + 1 },
      (_, index) => ({
        path: `public/many/${index}.png`,
        digest: shared.digest,
        expectMissing: true,
      }),
    );
    const before = generation();

    await expect(commit(files)).rejects.toThrow(
      "public/ and src/ hold at most 5000 binary files together",
    );

    expect(binaryRows()).toEqual([]);
    expect(generation()).toBe(before);
    expect(revisionCount()).toBe(0);
  });

  it("refuses a file one byte over 25 MiB at staging", async () => {
    await expect(
      stage("public/big.png", png(25 * 1024 * 1024 + 1)),
    ).rejects.toThrow("THEME_PUBLIC_FILE_REFUSED");
    expect(r2.objects.size).toBe(0);
  });

  it("refuses a path under /__morph/ at staging", async () => {
    await expect(stage("public/__morph/api/v1/x", png())).rejects.toThrow(
      "THEME_PUBLIC_FILE_REFUSED",
    );
    expect(r2.objects.size).toBe(0);
  });
});

describe("confirmed external assets and concurrent writes", () => {
  const asset = (name: string, digest = "b") => ({
    requestUrl: `https://images.example.org/${name}.jpg`,
    finalUrl: `https://images.example.org/${name}.jpg`,
    origin: "https://images.example.org",
    kind: "image" as const,
    digest: digest.repeat(64),
    sizeBytes: 450,
    mimeType: "image/jpeg",
    acquiredAt: "2026-12-28T00:00:00.000Z",
  });
  const A = asset("a", "a");
  const B = asset("b", "b");
  const meta = () =>
    storefrontThemeFileDal.getLatestRevisionManifestMeta(STORE, THEME);
  const saveAssets = (
    externalAssets: ReturnType<typeof asset>[],
    externalAssetsBaseRevisionId: string | null,
  ) =>
    revisions().createRevision(STORE, THEME, {
      expectedSourceGeneration: generation(),
      externalAssets,
      externalAssetsBaseRevisionId,
    });
  const urls = () =>
    (latestManifest()?.externalAssets ?? []).map((entry) => entry.requestUrl);
  const save = (content: string, sourceImport = false) =>
    d1ThemeSourceStore.saveFilesBatch(
      STORE,
      THEME,
      [
        {
          path: "src/routes/index.tsx",
          content,
          expectedFileId: "file-route",
          expectedVersion: 1,
        },
      ],
      {
        expectedSourceGeneration: generation(),
        createRevision: true,
        sourceImport,
      },
    );
  /** Runs `other` once, between a write's reads and its batch. */
  const beforeNextBatch = (other: () => Promise<unknown>) => {
    const database = env.DATABASE as unknown as {
      batch: (statements: unknown[]) => Promise<unknown>;
    };
    const real = database.batch;
    database.batch = async (statements) => {
      database.batch = real;
      await other();
      return real(statements);
    };
  };

  beforeEach(seedSource);

  it.each([
    ["A then B", [A], [B]],
    ["B then A", [B], [A]],
  ])("refuses the second of two saves from the same list: %s", async (_name, first, second) => {
    const base = (await meta()).revisionId;
    expect(base).toBeNull();
    await saveAssets(first, base);
    const stored = latestRevisionNumber();

    await expect(saveAssets(second, base)).rejects.toThrow(
      "CONFLICT_EXTERNAL_ASSETS_CHANGED",
    );
    expect(latestRevisionNumber()).toBe(stored);
    expect(urls()).toEqual(first.map((entry) => entry.requestUrl));

    await saveAssets([...first, ...second], (await meta()).revisionId);
    expect(urls()).toHaveLength(2);
  });

  it("accepts an asset save after a revision that left the list alone", async () => {
    await saveAssets([A], null);
    const base = (await meta()).revisionId;
    await revisions().createRevision(STORE, THEME, {
      expectedSourceGeneration: generation(),
      message: "checkpoint",
    });
    await saveAssets([A, B], base);
    expect(urls()).toHaveLength(2);
  });

  it("names a source change as such, not as an asset change", async () => {
    beforeNextBatch(() => save("export default 2;"));
    await expect(saveAssets([A], null)).rejects.toThrow(
      "CONFLICT_SOURCE_GENERATION_MISMATCH",
    );
  });

  it("keeps assets confirmed while an ordinary save was being prepared", async () => {
    await saveAssets([A], null);
    const base = (await meta()).revisionId;
    beforeNextBatch(() => saveAssets([A, B], base));
    await save("export default 2;");
    expect(urls()).toEqual([A.requestUrl, B.requestUrl]);
    expect(latestManifest()?.externalAssets).toEqual([A, B]);
    expect(latestManifest()?.files).toHaveLength(1);
  });

  it("does not bring back assets removed while an ordinary save was prepared", async () => {
    await saveAssets([A], null);
    const base = (await meta()).revisionId;
    beforeNextBatch(() => saveAssets([], base));
    await save("export default 2;");
    expect(latestManifest()).not.toHaveProperty("externalAssets");
  });

  it("keeps assets confirmed while a checkpoint was being prepared", async () => {
    beforeNextBatch(() => saveAssets([A], null));
    await revisions().createRevision(STORE, THEME, {
      expectedSourceGeneration: generation(),
      message: "checkpoint",
    });
    expect(urls()).toEqual([A.requestUrl]);
  });

  it("still clears the list on a whole-site import", async () => {
    await saveAssets([A], null);
    await save("export default 2;", true);
    expect(urls()).toEqual([]);
  });
});
