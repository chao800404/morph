import { NATIVE_PROOF_VERSION } from "../theme-framework/native-start-proof";
import Database from "better-sqlite3";
import { getDb } from "@/db";
import * as storefrontSchema from "@/db/storefront.schema";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { withThemeStartBuildIdentity } from "./theme-morph-sdk";
import { storefrontThemeBuildDal } from "../dal/storefront-theme-build.dal";
import {
  NATIVE_START_COMPILER_ID,
  materializeThemeBuildInput,
  normalizeRevisionSnapshot,
} from "./theme-build-materializer";
import {
  THEME_START_BUILD_DEPENDENCIES,
  THEME_START_RUNTIME_DEPENDENCIES,
  THEME_START_TOOLCHAIN,
} from "./theme-start-toolchain";

vi.mock("@/db", () => ({ getDb: vi.fn() }));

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
      preferences text,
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
      release_generation integer DEFAULT 1 NOT NULL,
      framework text,
      metadata text,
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
      deleted_at text,
      encoding text DEFAULT 'utf8' NOT NULL,
      blob_digest text,
      size_bytes integer
    );
    CREATE TABLE storefront_theme_revisions (
      id text PRIMARY KEY NOT NULL,
      storefront_id text NOT NULL,
      theme_id text NOT NULL,
      revision_number integer NOT NULL,
      source_generation integer,
      message text,
      source text,
      snapshot text NOT NULL,
      source_manifest text,
      source_index text,
      created_by text,
      created_at text NOT NULL,
      updated_at text NOT NULL,
      deleted_at text
    );
    CREATE TABLE storefront_theme_builds (
      id text PRIMARY KEY NOT NULL,
      storefront_id text NOT NULL,
      theme_id text NOT NULL,
      source_revision_id text NOT NULL,
      status text DEFAULT 'queued' NOT NULL,
      input_hash text,
      compiler_id text,
      compiler_version text,
      framework text,
      input_hash_format integer,
      toolchain_id text,
      dependencies_json text,
      content_publication_id text,
      content_dependency text,
      route_manifest_json text,
      route_manifest_digest text,
      artifact_prefix text,
      manifest_json text,
      diagnostics_json text,
      error_message text,
      started_at text,
      completed_at text,
      created_by text,
      created_at text NOT NULL,
      updated_at text NOT NULL,
      deleted_at text
    );
  `);

  const db = drizzle(sqlite, { schema: storefrontSchema });
  vi.mocked(getDb).mockResolvedValue(db as any);
});

afterEach(() => {
  sqlite.close();
});

describe("Theme Build Input Materializer (Phase 4B-2)", () => {
  const seedStorefront = (storefrontId = "storefront-1") => {
    sqlite
      .prepare(
        "INSERT INTO storefronts (id, sales_channel_id, name, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
      )
      .run(
        storefrontId,
        `channel-${storefrontId}`,
        "Store",
        "draft",
        new Date().toISOString(),
        new Date().toISOString(),
      );
  };

  const seedTheme = (storefrontId = "storefront-1", themeId = "theme-1") => {
    sqlite
      .prepare(
        "INSERT INTO storefront_themes (id, storefront_id, name, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
      )
      .run(
        themeId,
        storefrontId,
        "Main Theme",
        "draft",
        new Date().toISOString(),
        new Date().toISOString(),
      );
  };

  const seedRevision = (
    storefrontId: string,
    themeId: string,
    revisionId: string,
    revisionNumber: number,
    files: Array<{
      path: string;
      content: string;
      mimeType?: string;
      isEntry?: boolean;
    }>,
  ) => {
    sqlite
      .prepare(
        "INSERT INTO storefront_theme_revisions (id, storefront_id, theme_id, revision_number, message, source, snapshot, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
      )
      .run(
        revisionId,
        storefrontId,
        themeId,
        revisionNumber,
        "Checkpoint",
        "manual",
        JSON.stringify(files),
        new Date().toISOString(),
        new Date().toISOString(),
      );
  };

  const seedWorkingFile = (
    storefrontId: string,
    themeId: string,
    path: string,
    content: string,
  ) => {
    sqlite
      .prepare(
        "INSERT INTO storefront_theme_files (id, storefront_id, theme_id, path, content, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
      )
      .run(
        crypto.randomUUID(),
        storefrontId,
        themeId,
        path,
        content,
        new Date().toISOString(),
        new Date().toISOString(),
      );
  };

  it("materializes build input strictly from bound revision snapshot (ignores working tree changes)", async () => {
    seedStorefront("storefront-1");
    seedTheme("storefront-1", "theme-1");

    // 1. Freeze Revision R1 with Hero text-[48px]
    seedRevision("storefront-1", "theme-1", "rev-1", 1, [
      {
        path: "src/styles/global.css",
        content: '@import "tailwindcss";',
        mimeType: "text/css",
        isEntry: false,
      },
      {
        path: "src/components/Hero.tsx",
        content: '<div className="text-[48px]">Hero 48px</div>',
        mimeType: "text/typescript",
        isEntry: false,
      },
      {
        path: "src/pages/index.tsx",
        content:
          'import Hero from "../components/Hero"; export default () => <Hero />;',
        mimeType: "text/typescript",
        isEntry: true,
      },
    ]);

    // 2. Create Build B1 pointing to R1
    const build = await storefrontThemeBuildDal.createBuild(
      "storefront-1",
      "theme-1",
      {
        sourceRevisionId: "rev-1",
      },
    );

    // 3. Working source files are mutated to text-[80px]
    seedWorkingFile(
      "storefront-1",
      "theme-1",
      "src/components/Hero.tsx",
      '<div className="text-[80px]">Hero 80px (Working File Mutation)</div>',
    );

    // 4. Fetch source from DAL & materialize pure build input
    const source = await storefrontThemeBuildDal.getBuildMaterializationSource(
      "storefront-1",
      "theme-1",
      build.id,
    );

    const buildInput = materializeThemeBuildInput({
      build: source.build,
      revision: source.revision,
    });

    // 5. Assert: B1 must strictly contain text-[48px] and NOT text-[80px]
    expect(buildInput.buildId).toBe(build.id);
    expect(buildInput.sourceRevisionId).toBe("rev-1");
    expect(buildInput.revisionNumber).toBe(1);

    const heroFile = buildInput.files.find(
      (f) => f.path === "src/components/Hero.tsx",
    );
    expect(heroFile?.content).toBe(
      '<div className="text-[48px]">Hero 48px</div>',
    );
    expect(heroFile?.content).not.toContain("80px");
  });

  it("produces deterministic file ordering and identical inputHash on repeated materializations", async () => {
    seedStorefront("storefront-1");
    seedTheme("storefront-1", "theme-1");

    seedRevision("storefront-1", "theme-1", "rev-det", 1, [
      {
        path: "src/pages/index.tsx",
        content: "export default () => <div>Index</div>;",
      },
      { path: "package.json", content: '{"name": "theme"}' },
      {
        path: "src/components/Header.tsx",
        content: "export default () => <header />;",
      },
      { path: "src/styles/global.css", content: '@import "tailwindcss";' },
    ]);

    const build = await storefrontThemeBuildDal.createBuild(
      "storefront-1",
      "theme-1",
      { sourceRevisionId: "rev-det" },
    );

    const source = await storefrontThemeBuildDal.getBuildMaterializationSource(
      "storefront-1",
      "theme-1",
      build.id,
    );

    const input1 = materializeThemeBuildInput({
      build: source.build,
      revision: source.revision,
    });
    const input2 = materializeThemeBuildInput({
      build: source.build,
      revision: source.revision,
    });

    // Assert files are sorted alphabetically by path
    expect(input1.files.map((f) => f.path)).toEqual([
      "package.json",
      "src/components/Header.tsx",
      "src/pages/index.tsx",
      "src/styles/global.css",
    ]);

    expect(input1.inputHash).toBe(input2.inputHash);
    expect(input1.inputHash.length).toBe(64); // SHA-256 hex string
  });

  it("verifies working tree mutations do not alter build inputHash", async () => {
    seedStorefront("storefront-1");
    seedTheme("storefront-1", "theme-1");

    seedRevision("storefront-1", "theme-1", "rev-immutable", 1, [
      { path: "src/styles/global.css", content: '@import "tailwindcss";' },
      {
        path: "src/pages/index.tsx",
        content: "export default () => <div>Page</div>;",
      },
    ]);

    const build = await storefrontThemeBuildDal.createBuild(
      "storefront-1",
      "theme-1",
      { sourceRevisionId: "rev-immutable" },
    );

    const source1 = await storefrontThemeBuildDal.getBuildMaterializationSource(
      "storefront-1",
      "theme-1",
      build.id,
    );
    const initialInput = materializeThemeBuildInput({
      build: source1.build,
      revision: source1.revision,
    });

    // Mutate working tree heavily
    seedWorkingFile("storefront-1", "theme-1", "src/extra.tsx", "extra");
    seedWorkingFile(
      "storefront-1",
      "theme-1",
      "src/styles/global.css",
      "mutated",
    );

    const source2 = await storefrontThemeBuildDal.getBuildMaterializationSource(
      "storefront-1",
      "theme-1",
      build.id,
    );
    const subsequentInput = materializeThemeBuildInput({
      build: source2.build,
      revision: source2.revision,
    });

    expect(subsequentInput.inputHash).toBe(initialInput.inputHash);
    expect(subsequentInput.files).toEqual(initialInput.files);
  });

  it("produces distinct inputHash for distinct immutable revisions", async () => {
    seedStorefront("storefront-1");
    seedTheme("storefront-1", "theme-1");

    seedRevision("storefront-1", "theme-1", "rev-A", 1, [
      { path: "src/Hero.tsx", content: "Hero Version A" },
    ]);
    seedRevision("storefront-1", "theme-1", "rev-B", 2, [
      { path: "src/Hero.tsx", content: "Hero Version B" },
    ]);

    const buildA = await storefrontThemeBuildDal.createBuild(
      "storefront-1",
      "theme-1",
      { sourceRevisionId: "rev-A" },
    );
    const buildB = await storefrontThemeBuildDal.createBuild(
      "storefront-1",
      "theme-1",
      { sourceRevisionId: "rev-B" },
    );

    const sourceA = await storefrontThemeBuildDal.getBuildMaterializationSource(
      "storefront-1",
      "theme-1",
      buildA.id,
    );
    const sourceB = await storefrontThemeBuildDal.getBuildMaterializationSource(
      "storefront-1",
      "theme-1",
      buildB.id,
    );

    const inputA = materializeThemeBuildInput({
      build: sourceA.build,
      revision: sourceA.revision,
    });
    const inputB = materializeThemeBuildInput({
      build: sourceB.build,
      revision: sourceB.revision,
    });

    expect(inputA.inputHash).not.toBe(inputB.inputHash);
    expect(inputA.sourceRevisionId).toBe("rev-A");
    expect(inputB.sourceRevisionId).toBe("rev-B");
  });

  it("fails if bound source revision was deleted or does not belong to storefront/theme", async () => {
    seedStorefront("storefront-1");
    seedTheme("storefront-1", "theme-1");
    seedRevision("storefront-1", "theme-1", "rev-valid", 1, [
      { path: "src/index.tsx", content: "ok" },
    ]);

    const build = await storefrontThemeBuildDal.createBuild(
      "storefront-1",
      "theme-1",
      { sourceRevisionId: "rev-valid" },
    );

    // Soft-delete the revision
    sqlite
      .prepare(
        "UPDATE storefront_theme_revisions SET deleted_at = ? WHERE id = ?",
      )
      .run(new Date().toISOString(), "rev-valid");

    await expect(
      storefrontThemeBuildDal.getBuildMaterializationSource(
        "storefront-1",
        "theme-1",
        build.id,
      ),
    ).rejects.toThrow(/SOURCE_REVISION_NOT_FOUND/);
  });

  it("fails when revision snapshot is empty or corrupt without falling back to working files", async () => {
    seedStorefront("storefront-1");
    seedTheme("storefront-1", "theme-1");

    seedWorkingFile(
      "storefront-1",
      "theme-1",
      "src/pages/index.tsx",
      "working fallback candidate",
    );

    // Seed revision with empty snapshot
    sqlite
      .prepare(
        "INSERT INTO storefront_theme_revisions (id, storefront_id, theme_id, revision_number, message, source, snapshot, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
      )
      .run(
        "rev-empty",
        "storefront-1",
        "theme-1",
        1,
        "Empty",
        "manual",
        "[]",
        new Date().toISOString(),
        new Date().toISOString(),
      );

    const build = await storefrontThemeBuildDal.createBuild(
      "storefront-1",
      "theme-1",
      { sourceRevisionId: "rev-empty" },
    );

    const source = await storefrontThemeBuildDal.getBuildMaterializationSource(
      "storefront-1",
      "theme-1",
      build.id,
    );

    expect(() =>
      materializeThemeBuildInput({
        build: source.build,
        revision: source.revision,
      }),
    ).toThrow(/EMPTY_OR_CORRUPT_REVISION_SNAPSHOT/);
  });

  it("fails closed on unsafe paths (traversal, leading slash, null bytes)", () => {
    expect(() =>
      normalizeRevisionSnapshot(
        [{ path: "../secret.txt", content: "bad" }],
        "rev-bad-1",
      ),
    ).toThrow(/CORRUPT_REVISION_FILE_PATH/);

    expect(() =>
      normalizeRevisionSnapshot(
        [{ path: "/root/abs.txt", content: "bad" }],
        "rev-bad-2",
      ),
    ).toThrow(/CORRUPT_REVISION_FILE_PATH/);

    expect(() =>
      normalizeRevisionSnapshot(
        [{ path: "src/file\0.tsx", content: "bad" }],
        "rev-bad-3",
      ),
    ).toThrow(/CORRUPT_REVISION_FILE_PATH/);
  });

  it("fails closed on duplicate paths and multiple isEntry flags", () => {
    expect(() =>
      normalizeRevisionSnapshot(
        [
          { path: "src/Hero.tsx", content: "A" },
          { path: "src/Hero.tsx", content: "B" },
        ],
        "rev-dup",
      ),
    ).toThrow(/CORRUPT_REVISION_SNAPSHOT: Duplicate file path/);

    expect(() =>
      normalizeRevisionSnapshot(
        [
          { path: "src/PageA.tsx", content: "A", isEntry: true },
          { path: "src/PageB.tsx", content: "B", isEntry: true },
        ],
        "rev-multi-entry",
      ),
    ).toThrow(/CORRUPT_REVISION_SNAPSHOT: Multiple entry files/);
  });

  it("uses a manifest entry as the immutable entry SSOT before legacy isEntry", () => {
    const result = normalizeRevisionSnapshot(
      [
        {
          path: "morph.theme.json",
          content: JSON.stringify({ entry: "src/routes/index.tsx" }),
        },
        {
          path: "src/pages/index.tsx",
          content: "export default function Legacy() {}",
          isEntry: true,
        },
        {
          path: "src/routes/index.tsx",
          content: "export default function Home() {}",
        },
      ],
      "rev-manifest-entry",
    );

    expect(result.entry).toBe("src/routes/index.tsx");
  });

  it("fails closed when a manifest entry is missing", () => {
    expect(() =>
      normalizeRevisionSnapshot(
        [
          {
            path: "morph.theme.json",
            content: JSON.stringify({ entry: "src/routes/index.tsx" }),
          },
          {
            path: "src/pages/index.tsx",
            content: "export default function Legacy() {}",
          },
        ],
        "rev-missing-manifest-entry",
      ),
    ).toThrow(/MANIFEST_ENTRY_NOT_FOUND/);
  });

  it("validates the complete TanStack Start package and router contract", () => {
    const files = [
      {
        path: "morph.theme.json",
        content: JSON.stringify({
          entry: "src/routes/index.tsx",
          router: { framework: "tanstack-start" },
        }),
      },
      {
        path: "package.json",
        content: JSON.stringify({
          dependencies: THEME_START_RUNTIME_DEPENDENCIES,
          devDependencies: THEME_START_BUILD_DEPENDENCIES,
        }),
      },
      {
        path: "src/router.tsx",
        content: "export function getRouter() { return {}; }",
      },
      {
        path: "src/routes/__root.tsx",
        content:
          'import { createRootRoute } from "@tanstack/react-router"; export const Route = createRootRoute({ component: () => null });',
      },
      {
        path: "src/routes/index.tsx",
        content:
          'import { createFileRoute } from "@tanstack/react-router"; export const Route = createFileRoute("/")({ component: () => null });',
      },
    ];

    const native = [
      ...files.filter((file) => file.path !== "package.json"),
      { path: "package.json", content: '{"dependencies":{"react":"18.0.0"}}' },
      { path: "vite.config.ts", content: "export default {}" },
    ];
    const checkNative = () => normalizeRevisionSnapshot(native, "rev-native", {
      nativeStartBuild: true,
    });
    expect(checkNative).toThrow(/INVALID_START_PACKAGE:.*NATIVE_WRANGLER_CONFIG/);
    native.push({
      path: "wrangler.jsonc",
      content: '{"compatibility_date":"2025-09-02","migrations":[{"tag":"v1"}]}',
    });
    expect(checkNative).toThrow(/INVALID_START_PACKAGE:.*NATIVE_BINDINGS_UNMAPPED:.*migrations/);
    expect(() => normalizeRevisionSnapshot(files, "rev-start")).not.toThrow();
    expect(() =>
      normalizeRevisionSnapshot(
        files.filter((file) => file.path !== "package.json"),
        "rev-start-missing-package",
      ),
    ).toThrow(/INVALID_START_PACKAGE/);
    expect(() =>
      normalizeRevisionSnapshot(
        files.filter((file) => file.path !== "src\/router.tsx"),
        "rev-start-missing-router",
      ),
    ).toThrow(/MISSING_START_ROUTER/);
  });

  it("rejects customer-authored platform entry files", () => {
    expect(() =>
      normalizeRevisionSnapshot(
        [
          { path: "src/index.tsx", content: "export default () => null;" },
          { path: "__entry.tsx", content: "export {};" },
        ],
        "rev-platform-entry",
      ),
    ).toThrow(/PLATFORM_OWNED_THEME_BUILD_PATH/);
  });

  it("leaves a committed route tree out of the build, which regenerates it", () => {
    const { files } = normalizeRevisionSnapshot(
      [
        { path: "src/index.tsx", content: "export default () => null;" },
        { path: "src/routeTree.gen.ts", content: "export {};" },
      ],
      "rev-committed-route-tree",
    );
    expect(files.map((file) => file.path)).toEqual(["src/index.tsx"]);
  });

  it.each(["vite.config.ts", "wrangler.jsonc", "wrangler.json"])(
    "refuses to build a Theme that carries its own %s rather than ignore it",
    (path) => {
      expect(() =>
        normalizeRevisionSnapshot(
          [
            { path: "src/index.tsx", content: "export default () => null;" },
            { path, content: "{}" },
          ],
          "rev-own-config",
        ),
      ).toThrow(
        new RegExp(
          `^NATIVE_START_BUILD_UNAVAILABLE: .*\\(${path.replace(".", "\\.")}\\)`,
        ),
      );
    },
  );

  describe("with native Start builds enabled", () => {
    const NATIVE_VITE = `import { defineConfig } from "vite";
import { cloudflare } from "@cloudflare/vite-plugin";
export default defineConfig({ plugins: [cloudflare({ viteEnvironment: { name: "ssr" } })] });
`;
    const NATIVE_WRANGLER = `{ "name": "native", "compatibility_date": "2025-09-02" }`;
    const page = {
      path: "src/index.tsx",
      content: "export default () => null;",
    };

    it("keeps the project's own configuration in the build and marks it native", () => {
      const result = normalizeRevisionSnapshot(
        [
          page,
          { path: "vite.config.ts", content: NATIVE_VITE },
          { path: "wrangler.jsonc", content: NATIVE_WRANGLER },
        ],
        "rev-native",
        { nativeStartBuild: true },
      );
      expect(result.buildMode).toBe("native");
      expect(result.files.map((file) => file.path)).toEqual([
        "src/index.tsx",
        "vite.config.ts",
        "wrangler.jsonc",
      ]);
    });

    it("refuses a configuration it cannot build, with the plan's own reason", () => {
      expect(() =>
        normalizeRevisionSnapshot(
          [page, { path: "vite.config.ts", content: NATIVE_VITE }],
          "rev-native-incomplete",
          { nativeStartBuild: true },
        ),
      ).toThrow(/^NATIVE_WRANGLER_CONFIG: .*rev-native-incomplete/);
    });

    it("leaves a Theme without its own configuration exactly as before", () => {
      const enabled = normalizeRevisionSnapshot([page], "rev-platform", {
        nativeStartBuild: true,
      });
      const disabled = normalizeRevisionSnapshot([page], "rev-platform");
      expect(enabled).toEqual(disabled);
      expect(enabled.buildMode).toBeUndefined();
    });

    it("gives a native build a compiler identity of its own", () => {
      const input = materializeThemeBuildInput({
        build: {
          id: "build-native",
          storefrontId: "storefront-1",
          themeId: "theme-1",
          sourceRevisionId: "rev-native",
          status: "queued",
          compilerId: null,
          compilerVersion: null,
          inputHash: null,
          contentPublicationId: null,
        } as never,
        revision: {
          id: "rev-native",
          storefrontId: "storefront-1",
          themeId: "theme-1",
          revisionNumber: 1,
          snapshot: [
            page,
            { path: "vite.config.ts", content: NATIVE_VITE },
            { path: "wrangler.jsonc", content: NATIVE_WRANGLER },
          ],
        } as never,
        nativeStartBuild: true,
      });
      expect(input.buildMode).toBe("native");
      expect(input.compilerId).toBe(NATIVE_START_COMPILER_ID);
      // The pinned Start version, with the injected SDK named after it.
      // ...and the SDK resolution proof it carries (native-start-proof.ts).
      expect(input.compilerVersion).toBe(
        `${withThemeStartBuildIdentity(THEME_START_TOOLCHAIN.reactStart)}.${NATIVE_PROOF_VERSION}`,
      );
      expect(input.compilerVersion.startsWith(
        `${THEME_START_TOOLCHAIN.reactStart}+morph-sdk.`,
      )).toBe(true);
    });
  });

  it("enforces identity freeze: locked build strictly rejects conflicting compilerIdentity overrides", async () => {
    seedStorefront("storefront-1");
    seedTheme("storefront-1", "theme-1");
    seedRevision("storefront-1", "theme-1", "rev-freeze", 1, [
      {
        path: "src/index.tsx",
        content: "export default () => <h1>Frozen</h1>;",
      },
    ]);

    const build = await storefrontThemeBuildDal.createBuild(
      "storefront-1",
      "theme-1",
      { sourceRevisionId: "rev-freeze" },
    );

    const source = await storefrontThemeBuildDal.getBuildMaterializationSource(
      "storefront-1",
      "theme-1",
      build.id,
    );

    // Initial materialization for queued build
    const input = materializeThemeBuildInput({
      build: source.build,
      revision: source.revision,
      compilerIdentity: {
        compilerId: "tailwind-v4-build",
        compilerVersion: "4.1.17",
      },
    });

    // Mark build started (atomic identity freeze)
    const startedBuild = await storefrontThemeBuildDal.markBuildStarted(
      "storefront-1",
      "theme-1",
      build.id,
      {
        inputHash: input.inputHash,
        compilerId: input.compilerId,
        compilerVersion: input.compilerVersion,
      },
    );

    expect(startedBuild.status).toBe("building");
    expect(startedBuild.compilerVersion).toBe("4.1.17");

    // Later materialization on building build MUST retain original identity
    const lockedInput = materializeThemeBuildInput({
      build: startedBuild,
      revision: source.revision,
    });
    expect(lockedInput.inputHash).toBe(input.inputHash);
    expect(lockedInput.compilerVersion).toBe("4.1.17");

    // If caller attempts to pass conflicting compiler version to locked build, MUST throw!
    expect(() =>
      materializeThemeBuildInput({
        build: startedBuild,
        revision: source.revision,
        compilerIdentity: { compilerVersion: "99.0.0" },
      }),
    ).toThrow(/COMPILER_IDENTITY_MISMATCH/);
  });

  it("prevents identity race on concurrent markBuildStarted attempts", async () => {
    seedStorefront("storefront-1");
    seedTheme("storefront-1", "theme-1");
    seedRevision("storefront-1", "theme-1", "rev-race", 1, [
      { path: "src/index.tsx", content: "export default () => <h1>Race</h1>;" },
    ]);

    const build = await storefrontThemeBuildDal.createBuild(
      "storefront-1",
      "theme-1",
      { sourceRevisionId: "rev-race" },
    );

    // Worker 1 starts the build with version 4.1.17
    const worker1 = await storefrontThemeBuildDal.markBuildStarted(
      "storefront-1",
      "theme-1",
      build.id,
      {
        inputHash: "1".repeat(64),
        compilerId: "tailwind-v4",
        compilerVersion: "4.1.17",
      },
    );
    expect(worker1.status).toBe("building");

    // Worker 2 attempting to start the same queued build with version 4.2.0 MUST fail CAS conflict
    await expect(
      storefrontThemeBuildDal.markBuildStarted(
        "storefront-1",
        "theme-1",
        build.id,
        {
          inputHash: "2".repeat(64),
          compilerId: "tailwind-v4",
          compilerVersion: "4.2.0",
        },
      ),
    ).rejects.toThrow(/INVALID_STATE_TRANSITION/);
  });
});
