import { COLLECTIONS_DECLARATION_PATH } from "../collections/collection-declaration";
import {
  CONFLICT_HIDDEN_SECTIONS_CHANGED,
  THEME_HIDDEN_SECTION_UNGUARDED,
  THEME_HIDDEN_SECTIONS_UNCONFIRMABLE,
} from "../theme-write-errors";
import type { ResolvedThemeBinaryCopy } from "../storage/theme-binary-copies";
import type {
  ResolvedThemeBinaryFile,
  ThemeBinaryFileWritten,
} from "../storage/theme-binary-commit";
import { env } from "cloudflare:workers";
import { getDb } from "@/db";
import {
  storefrontThemeFiles,
  storefrontThemeRevisions,
  storefrontThemes,
  storefronts,
} from "@/db/storefront.schema";
import type {
  ResolvedThemeTextBlobFile,
  ThemeTextBlobFileWritten,
} from "../storage/theme-text-blob-commit";
import {
  isBinaryThemeFile,
  isBlobBackedThemeFile,
  isUtf8BlobThemeFile,
  type StorefrontThemeBinaryFileDTO,
  type StorefrontThemeUtf8BlobFileDTO,
  type StorefrontThemeWorkspaceEntryDTO,
  type StorefrontThemeFileDTO,
  type ThemeSourceRevisionManifest,
  type StorefrontThemeRevisionDTO,
} from "@/lib/storefront/dto/storefront-theme-file.dto";
import { buildFileTree } from "../theme-file-tree";
import { starterThemeWorkspaceFiles } from "@/lib/storefront/starter-theme-files";
import {
  PREVIEW_RUNTIME_START_REQUIRED,
  starterPlanFilesRequiringStartPreview,
} from "../starter-upgrade-start-preview";
import { deriveThemeSourceIndex } from "../theme-source-index";
import { requiresPublicAssetUpload } from "../theme-public-files";
import { paginationOf, type Pagination } from "@/lib/db/server-result";
import { firstOrNull } from "@/lib/db/single-row";
import { and, asc, count, desc, eq, inArray, isNull } from "drizzle-orm";
import { themeRevisionMessage } from "../theme-revision-message";
import type { ThemeSourceIndex } from "../theme-source-index";
import {
  routeSourceContentTarget,
  routeSourcePathInfo,
} from "../theme-framework/theme-routes";
import {
  finalDocumentRoutePaths,
  planRouteDocumentRollback,
  type RouteDocumentMove,
  type RouteDocumentRollbackPlan,
} from "../route-document-moves";
import {
  findAstroHiddenSectionsUnguarded,
  type AstroHiddenDraftSection,
} from "../content/section-hide-check";
import { astroParserForFiles } from "../source-language/astro-parser-client";

type StorefrontThemeRevisionRow = typeof storefrontThemeRevisions.$inferSelect;

/** One file `initStarterTheme` writes into an empty workspace. */
export type StarterThemeInitFile = Readonly<{
  path: string;
  content: string;
  mimeType: string;
  isEntry?: boolean;
}>;

function mapRevisionRowToDTO(
  row: StorefrontThemeRevisionRow,
): StorefrontThemeRevisionDTO {
  return {
    id: row.id,
    storefrontId: row.storefrontId,
    themeId: row.themeId,
    revisionNumber: row.revisionNumber,
    sourceGeneration: row.sourceGeneration,
    message: row.message,
    source: row.source as "manual" | "ai" | "publish" | "rollback",
    sourceManifest: (row.sourceManifest ??
      null) as StorefrontThemeRevisionDTO["sourceManifest"],
    sourceIndex: (row.sourceIndex ??
      null) as StorefrontThemeRevisionDTO["sourceIndex"],
    snapshot: (row.snapshot ?? []) as StorefrontThemeRevisionDTO["snapshot"],
    createdBy: row.createdBy,
    createdAt: row.createdAt,
  };
}

function mapWorkspaceRowToDTO(row: {
  id: string;
  storefrontId: string;
  themeId: string;
  path: string;
  content: string;
  mimeType: string | null;
  isEntry: number | boolean | null;
  version: number | null;
  encoding?: string | null;
  blobDigest: string | null;
  sizeBytes: number | null;
  lastWriteAttemptId?: string | null;
  createdAt: string;
  updatedAt: string;
}): StorefrontThemeWorkspaceEntryDTO {
  const common = {
    id: row.id,
    storefrontId: row.storefrontId,
    themeId: row.themeId,
    path: row.path,
    mimeType: row.mimeType ?? "text/plain",
    isEntry: Boolean(row.isEntry),
    version: row.version ?? 1,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
  if (row.encoding === "binary") {
    if (!row.blobDigest || row.sizeBytes === null) {
      throw new Error(
        `CORRUPT_BINARY_THEME_FILE: "${row.path}" is binary but has no blob reference.`,
      );
    }
    return {
      ...common,
      encoding: "binary",
      blobDigest: row.blobDigest,
      sizeBytes: row.sizeBytes,
    };
  }
  if (row.encoding === "utf8-blob") {
    if (!row.blobDigest || row.sizeBytes === null) {
      throw new Error(
        `CORRUPT_UTF8_BLOB_THEME_FILE: "${row.path}" is utf8-blob but has no blob reference.`,
      );
    }
    return {
      ...common,
      encoding: "utf8-blob",
      blobDigest: row.blobDigest,
      sizeBytes: row.sizeBytes,
    };
  }
  return {
    ...common,
    content: row.content,
    ...(row.lastWriteAttemptId
      ? { lastWriteAttemptId: row.lastWriteAttemptId }
      : {}),
  };
}

type PackedThemeFileRow = Readonly<{
  id: string;
  path: string;
  content: string;
  mimeType: string;
  isEntry: number;
  version: number;
  encoding: "utf8" | "binary" | "utf8-blob";
  blobDigest: string | null;
  sizeBytes: number | null;
}>;

const PACKED_MAX_ROWS_PER_STATEMENT = 10; // 3 shared params + 10 * 9 = 93 <= 100 D1 param limit
const PACKED_MAX_BYTES_PER_STATEMENT = 512 * 1024;
const _packedUtf8Encoder = new TextEncoder();

function packThemeFileUpserts(
  storefrontId: string,
  themeId: string,
  now: string,
  rows: readonly PackedThemeFileRow[],
  upsertOnIdConflict: boolean,
): D1PreparedStatement[] {
  const statements: D1PreparedStatement[] = [];
  let chunk: PackedThemeFileRow[] = [];
  let chunkBytes = 0;

  const flush = () => {
    if (chunk.length === 0) return;
    const binds: unknown[] = [storefrontId, themeId, now];
    const tuples: string[] = [];
    for (const r of chunk) {
      const base = binds.length + 1;
      tuples.push(
        `(?${base}, ?1, ?2, ?${base + 1}, ?${base + 2}, ?${base + 3}, ?${base + 4}, ?${base + 5}, ?3, ?3, ?${base + 6}, ?${base + 7}, ?${base + 8}, NULL)`,
      );
      binds.push(
        r.id,
        r.path,
        r.content,
        r.mimeType,
        r.isEntry,
        r.version,
        r.encoding,
        r.blobDigest,
        r.sizeBytes,
      );
    }
    const conflictClause = upsertOnIdConflict
      ? ` ON CONFLICT(\`id\`) DO UPDATE SET
          \`path\` = excluded.\`path\`,
          \`content\` = excluded.\`content\`,
          \`mime_type\` = excluded.\`mime_type\`,
          \`is_entry\` = excluded.\`is_entry\`,
          \`version\` = excluded.\`version\`,
          \`updated_at\` = excluded.\`updated_at\`,
          \`encoding\` = excluded.\`encoding\`,
          \`blob_digest\` = excluded.\`blob_digest\`,
          \`size_bytes\` = excluded.\`size_bytes\`,
          \`last_write_attempt_id\` = NULL,
          \`deleted_at\` = NULL
        WHERE storefront_theme_files.\`storefront_id\` = excluded.\`storefront_id\`
          AND storefront_theme_files.\`theme_id\` = excluded.\`theme_id\``
      : "";
    statements.push(
      env.DATABASE.prepare(
        `INSERT INTO storefront_theme_files (
          id, storefront_id, theme_id, path, content, mime_type,
          is_entry, version, created_at, updated_at,
          encoding, blob_digest, size_bytes, last_write_attempt_id
        ) VALUES ${tuples.join(", ")}${conflictClause}`,
      ).bind(...binds),
    );
    chunk = [];
    chunkBytes = 0;
  };

  for (const r of rows) {
    const rowBytes =
      r.encoding === "utf8" ? _packedUtf8Encoder.encode(r.content).byteLength : 0;
    if (
      chunk.length >= PACKED_MAX_ROWS_PER_STATEMENT ||
      (chunk.length > 0 && chunkBytes + rowBytes > PACKED_MAX_BYTES_PER_STATEMENT)
    ) {
      flush();
    }
    chunk.push(r);
    chunkBytes += rowBytes;
  }
  flush();
  return statements;
}

function detectThemeMimeType(path: string, mimeType?: string | null) {
  if (mimeType) return mimeType;
  if (path.endsWith(".tsx") || path.endsWith(".ts")) return "text/typescript";
  if (path.endsWith(".css")) return "text/css";
  if (path.endsWith(".json")) return "application/json";
  return "text/plain";
}

type D1BatchMetaSummary = {
  sqlDurationMs: number;
  wallMs: number;
  statements: number;
};

function sumD1BatchSqlDurationMs(results: readonly unknown[]): number {
  let total = 0;
  for (const entry of results) {
    const duration = Number(
      (entry as { meta?: { duration?: unknown } } | null | undefined)?.meta
        ?.duration ?? 0,
    );
    if (Number.isFinite(duration) && duration > 0) total += duration;
  }
  return Math.round(total * 100) / 100;
}

/**
 * Lists active files for a theme while enforcing storefront+theme ownership and
 * non-deleted predicates in the same SQL query, avoiding an extra D1 round-trip.
 */
async function listOwnedThemeFileRows(
  storefrontId: string,
  themeId: string,
  options?: { encoding?: "utf8" },
) {
  const db = await getDb();
  const rows = await db
    .select({ file: storefrontThemeFiles })
    .from(storefrontThemeFiles)
    .innerJoin(
      storefrontThemes,
      and(
        eq(storefrontThemes.id, storefrontThemeFiles.themeId),
        eq(storefrontThemes.storefrontId, storefrontThemeFiles.storefrontId),
        isNull(storefrontThemes.deletedAt),
      ),
    )
    .innerJoin(
      storefronts,
      and(
        eq(storefronts.id, storefrontThemes.storefrontId),
        isNull(storefronts.deletedAt),
      ),
    )
    .where(
      and(
        eq(storefrontThemeFiles.storefrontId, storefrontId),
        eq(storefrontThemeFiles.themeId, themeId),
        isNull(storefrontThemeFiles.deletedAt),
        ...(options?.encoding
          ? [eq(storefrontThemeFiles.encoding, options.encoding)]
          : []),
      ),
    )
    .orderBy(asc(storefrontThemeFiles.path));
  return rows.map((row) => row.file);
}

/**
 * Raises inside a batch unless the theme belongs to the storefront and
 * neither is soft-deleted (the same rule as `verifyOwnership`).
 */
export function prepareThemeOwnershipGuard(
  storefrontId: string,
  themeId: string,
  expectedSourceGeneration?: number,
) {
  if (expectedSourceGeneration !== undefined) {
    return env.DATABASE.prepare(
      `
      SELECT CASE WHEN EXISTS (
        SELECT 1 FROM storefront_themes th
        INNER JOIN storefronts s ON s.id = th.storefront_id
        WHERE th.id = ?1
          AND th.storefront_id = ?2
          AND th.source_generation = ?3
          AND th.deleted_at IS NULL
          AND s.deleted_at IS NULL
      ) THEN 1 ELSE json('') END AS ok
    `,
    ).bind(themeId, storefrontId, expectedSourceGeneration);
  }

  return env.DATABASE.prepare(
    `
    SELECT CASE WHEN EXISTS (
      SELECT 1 FROM storefront_themes th
      INNER JOIN storefronts s ON s.id = th.storefront_id
      WHERE th.id = ?1
        AND th.storefront_id = ?2
        AND th.deleted_at IS NULL
        AND s.deleted_at IS NULL
    ) THEN 1 ELSE json('') END AS ok
  `,
  ).bind(themeId, storefrontId);
}

/**
 * Raises inside a batch unless the Theme records `previewRuntime`. Placed in
 * the same batch as the source-generation guard, so a Starter write whose
 * files need the full Start preview commits only while the Theme still
 * records `start` (`PREVIEW_RUNTIME_START_REQUIRED`): a switch back to client
 * that lands first leaves nothing of the write.
 */
export function prepareThemePreviewRuntimeGuard(
  storefrontId: string,
  themeId: string,
  previewRuntime: "start",
) {
  return env.DATABASE.prepare(
    `
    SELECT CASE WHEN EXISTS (
      SELECT 1 FROM storefront_themes
      WHERE id = ?1
        AND storefront_id = ?2
        AND preview_runtime = ?3
        AND deleted_at IS NULL
    ) THEN 1 ELSE json('') END AS ok
  `,
  ).bind(themeId, storefrontId, previewRuntime);
}

/**
 * Every section a draft Document of the Theme stores as hidden: each live
 * template's draft revision, or its row document when it has none (the
 * document `findEditorContext` reads). `?1` is the Theme id.
 */
const HIDDEN_DRAFT_SECTIONS_SQL = `
  SELECT t.id AS templateId,
         t.type AS templateType,
         t.route_path AS templateRoutePath,
         json_extract(s.value, '$.id') AS sectionId
  FROM storefront_theme_templates t,
       json_each(
         COALESCE(
           (SELECT r.document FROM storefront_theme_template_revisions r
             WHERE r.id = t.draft_revision_id AND r.template_id = t.id),
           t.document
         ),
         '$.sections'
       ) s
  WHERE t.theme_id = ?1
    AND t.deleted_at IS NULL
    AND json_type(s.value, '$.enabled') = 'false'
`;

/** One hidden draft section as the guard compares it. */
function hiddenDraftKey(section: {
  templateId: string;
  sectionId: string;
}): string {
  return `${section.templateId}\u001f${section.sectionId}`;
}

/** The Theme's hidden draft sections now, sorted for a stable comparison. */
async function readThemeHiddenDraftSections(
  themeId: string,
): Promise<AstroHiddenDraftSection[]> {
  const result = await env.DATABASE.prepare(
    `${HIDDEN_DRAFT_SECTIONS_SQL} ORDER BY t.id, sectionId`,
  )
    .bind(themeId)
    .all<{
      templateId: string;
      templateType: string;
      templateRoutePath: string | null;
      sectionId: unknown;
    }>();
  return (result.results ?? [])
    .filter(
      (row): row is typeof row & { sectionId: string } =>
        typeof row.sectionId === "string",
    )
    .map((row) => ({
      templateId: row.templateId,
      templateType: row.templateType,
      templateRoutePath: row.templateRoutePath ?? null,
      sectionId: row.sectionId,
    }));
}

/**
 * D3 (M3b) D5: raises inside a batch unless the Theme's hidden draft
 * sections are exactly `expected`, an empty list included ("nothing is
 * hidden"). Placed beside the source-generation guard, so a source write
 * judged against one set of hidden sections commits only while that set
 * stands: a Hide that commits between the judgement and the write fails
 * the write, and one that commits after it fails on its own source
 * generation CAS.
 */
function prepareThemeHiddenDraftGuard(
  themeId: string,
  expected: readonly AstroHiddenDraftSection[],
) {
  return env.DATABASE.prepare(
    `
    SELECT CASE WHEN
      (SELECT COUNT(*) FROM (${HIDDEN_DRAFT_SECTIONS_SQL})) = json_array_length(?2)
      AND NOT EXISTS (
        SELECT 1 FROM (${HIDDEN_DRAFT_SECTIONS_SQL}) h
        WHERE (h.templateId || char(31) || h.sectionId)
          NOT IN (SELECT value FROM json_each(?2))
      )
    THEN 1 ELSE json('') END AS ok
  `,
  ).bind(themeId, JSON.stringify(expected.map(hiddenDraftKey)));
}

/** The recorded framework, or null for a Theme this storefront does not own. */
async function readOwnedThemeFramework(
  storefrontId: string,
  themeId: string,
): Promise<string | null> {
  const row = await env.DATABASE.prepare(
    `SELECT framework FROM storefront_themes
      WHERE id = ?1 AND storefront_id = ?2 AND deleted_at IS NULL LIMIT 1`,
  )
    .bind(themeId, storefrontId)
    .first<{ framework: string | null }>();
  return row?.framework ?? null;
}

export {
  CONFLICT_HIDDEN_SECTIONS_CHANGED,
  THEME_HIDDEN_SECTION_UNGUARDED,
  THEME_HIDDEN_SECTIONS_UNCONFIRMABLE,
};

/** How a refusal names the Document a hidden section belongs to. */
function hiddenSectionPlace(section: AstroHiddenDraftSection): string {
  return section.templateRoutePath
    ? `the ${section.templateRoutePath} page`
    : section.templateType === "index"
      ? "the home page"
      : `the ${section.templateType}`;
}

/**
 * D3 (M3b) D5, the source half of Hide on an Astro Theme: a source write
 * (save, delete, workspace rollback) whose result would leave a hidden
 * section unguarded is refused, and the write carries a guard that the
 * hidden sections it was judged against still stand.
 *
 * `prospective` is the Theme's text source as the write would leave it,
 * and `routeMoves` the route Documents it moves (a moved template is judged
 * at its new page). Returns the batch guard, or null for a Theme that is
 * not Astro (Start keeps its behaviour: no check on source writes). The
 * guard is returned even when nothing is hidden, so a Hide racing the write
 * cannot slip in between.
 */
async function prepareAstroHiddenSourceGuard(args: {
  storefrontId: string;
  themeId: string;
  framework: string | null;
  prospective: () => Promise<
    readonly Readonly<{ path: string; content: string | null }>[]
  >;
  routeMoves?: ReadonlyArray<{ fromRoutePath: string; toRoutePath: string }>;
  /**
   * A rollback's ordered Document moves (`planRouteDocumentRollback`): each
   * template is judged where its last move leaves it, so a chain lands at
   * its final page (Codex D2 diff review, finding 8). Takes the place of
   * `routeMoves` for the templates it moves.
   */
  documentMoves?: readonly RouteDocumentMove[];
}) {
  if (args.framework !== "astro") return null;
  const hidden = await readThemeHiddenDraftSections(args.themeId);
  const guard = prepareThemeHiddenDraftGuard(args.themeId, hidden);
  if (hidden.length === 0) return { guard, hidden };
  const moved = new Map(
    (args.routeMoves ?? []).map((move) => [
      move.fromRoutePath,
      move.toRoutePath,
    ]),
  );
  const finalPlacement = finalDocumentRoutePaths(args.documentMoves ?? []);
  // Judged, and read with the parser of the toolchain, as the files will be
  // after this change.
  const files = await args.prospective();
  const judged = await findAstroHiddenSectionsUnguarded({
    files,
    hidden: hidden.map((section) => ({
      ...section,
      templateRoutePath:
        finalPlacement.get(section.templateId) ??
        (section.templateRoutePath !== null
          ? (moved.get(section.templateRoutePath) ?? section.templateRoutePath)
          : null),
    })),
    binding: astroParserForFiles(env, files),
  });
  if (!judged.ok) {
    throw new Error(
      `${THEME_HIDDEN_SECTIONS_UNCONFIRMABLE}: Morph cannot read this Theme's pages right now (${judged.detail}), so it cannot confirm that its hidden sections stay hidden after this change. Nothing was saved. Try again in a moment.`,
    );
  }
  const first = judged.unguarded[0];
  if (first) {
    const others = judged.unguarded.length - 1;
    throw new Error(
      `${THEME_HIDDEN_SECTION_UNGUARDED}: The section "${first.sectionId}" of ${hiddenSectionPlace(first)} is hidden, and after this change Morph could no longer keep it hidden (${first.reason}: ${first.message})${
        others > 0
          ? `, and ${others} other hidden section${others === 1 ? "" : "s"} likewise`
          : ""
      }. Show it again first, or keep the mount guardable. Nothing was saved.`,
    );
  }
  return { guard, hidden };
}

/**
 * After a refused batch whose generation stood: whether the hidden sections
 * it was judged against changed, so the refusal names that, not a file.
 */
async function hiddenDraftChangedSince(
  themeId: string,
  hiddenSource: { hidden: readonly AstroHiddenDraftSection[] } | null,
): Promise<boolean> {
  if (!hiddenSource) return false;
  const judged = hiddenSource.hidden;
  const now = await readThemeHiddenDraftSections(themeId);
  const key = (list: readonly AstroHiddenDraftSection[]) =>
    list.map(hiddenDraftKey).sort().join("\n");
  return key(now) !== key(judged);
}

function hiddenDraftChangedError() {
  return new Error(
    `${CONFLICT_HIDDEN_SECTIONS_CHANGED}: A section of this Theme was hidden or shown while this change was being checked. Nothing was saved. Try again.`,
  );
}

/** The preview runtime column as stored, to name a refused write. */
async function readStoredPreviewRuntime(
  storefrontId: string,
  themeId: string,
): Promise<string | null> {
  const row = await env.DATABASE.prepare(
    `SELECT preview_runtime AS previewRuntime FROM storefront_themes
     WHERE id = ?1 AND storefront_id = ?2 AND deleted_at IS NULL LIMIT 1`,
  )
    .bind(themeId, storefrontId)
    .first<{ previewRuntime: string | null }>();
  return row?.previewRuntime ?? null;
}

/** The paths that need it, when the writer named them; the caller knows. */
function previewRuntimeStartRequiredError(paths: readonly string[] | null) {
  return new Error(
    `${PREVIEW_RUNTIME_START_REQUIRED}: ${
      paths ? `${paths.join(", ")} need` : "this write needs"
    } the full Start preview, and the Theme does not record start.`,
  );
}

/**
 * Rewrites one saved file, guarded on the version the writer read.
 *
 * Two statements because a batch only rolls back on an error: the guard
 * raises one when the file is not at `expectedVersion`, while the `UPDATE`
 * matching no row would pass as zero changes and leave the rest of the batch
 * committed. Shared by the file save and by writes that change a file
 * together with something else, so both hold the same precondition.
 */
export function prepareThemeFileUpdate(args: {
  storefrontId: string;
  themeId: string;
  path: string;
  fileId: string;
  expectedVersion: number;
  content: string;
  mimeType?: string | null;
  now: string;
  writeAttemptId?: string;
}) {
  return {
    guard: env.DATABASE.prepare(
      `
      SELECT CASE WHEN EXISTS (
        SELECT 1 FROM storefront_theme_files
        WHERE storefront_id = ?1
          AND theme_id = ?2
          AND path = ?3
          AND id = ?4
          AND version = ?5
          AND encoding = 'utf8'
          AND deleted_at IS NULL
      ) THEN 1 ELSE json('') END AS ok
    `,
    ).bind(
      args.storefrontId,
      args.themeId,
      args.path,
      args.fileId,
      args.expectedVersion,
    ),
    mutation: env.DATABASE.prepare(
      `
      UPDATE storefront_theme_files
      SET content = ?1,
          mime_type = ?2,
          version = version + 1,
          updated_at = ?3,
          last_write_attempt_id = ?4
      WHERE storefront_id = ?5
        AND theme_id = ?6
        AND path = ?7
        AND id = ?8
        AND version = ?9
        AND encoding = 'utf8'
        AND deleted_at IS NULL
      RETURNING id, storefront_id, theme_id, path, content, mime_type, is_entry, version, created_at, updated_at, last_write_attempt_id
    `,
    ).bind(
      args.content,
      detectThemeMimeType(args.path, args.mimeType),
      args.now,
      args.writeAttemptId ?? null,
      args.storefrontId,
      args.themeId,
      args.path,
      args.fileId,
      args.expectedVersion,
    ),
  };
}

/**
 * Whether a page document takes route path `?{n}`, by binding or by name.
 *
 * A route-owned document is created named after its path, and page names are
 * unique per theme as route paths are; either one already taken is a
 * conflict for a document arriving there.
 */
function pageDocumentTakesPath(parameter: number): string {
  return `(route_path = ?${parameter} OR (type = 'page' AND name = ?${parameter}))`;
}

/**
 * Moves a static route, with the document it holds if any, and records it.
 *
 * The move is recorded even when the route has no document yet: its document
 * is created by the first content write, which may come after the move, and a
 * later rollback has to know which path that content belongs to. Releases
 * published before the move keep answering the path they were published
 * under: they are stamped with it before the document's route path changes.
 * The document's name follows its path, since the name is what a document
 * created for the old path would otherwise collide on.
 */
function prepareRouteDocumentMove(args: {
  themeId: string;
  fromRoutePath: string;
  toRoutePath: string;
  sourceGeneration: number;
  sequence: number;
  now: string;
}) {
  const templateAtFromPath = `(
    SELECT id FROM storefront_theme_templates
    WHERE theme_id = ?2 AND route_path = ?1 AND deleted_at IS NULL
    LIMIT 1
  )`;
  return [
    env.DATABASE.prepare(
      `UPDATE storefront_content_publication_items
       SET metadata = json_set(
         CASE WHEN json_valid(metadata) THEN metadata ELSE '{}' END,
         '$.routePath', ?1
       )
       WHERE item_type = 'template'
         AND content_id = ${templateAtFromPath}
         AND deleted_at IS NULL
         AND json_type(metadata, '$.routePath') IS NULL`,
    ).bind(args.fromRoutePath, args.themeId),
    env.DATABASE.prepare(
      `INSERT INTO storefront_theme_route_document_moves (
         id, theme_id, from_route_path, to_route_path,
         source_generation, sequence, created_at
       )
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)`,
    ).bind(
      crypto.randomUUID(),
      args.themeId,
      args.fromRoutePath,
      args.toRoutePath,
      args.sourceGeneration,
      args.sequence,
      args.now,
    ),
    env.DATABASE.prepare(
      `UPDATE storefront_theme_templates
       SET route_path = ?1, name = ?1, updated_at = ?2
       WHERE theme_id = ?3 AND route_path = ?4 AND deleted_at IS NULL`,
    ).bind(args.toRoutePath, args.now, args.themeId, args.fromRoutePath),
  ];
}

/**
 * The content-owning static route paths a set of source files declares, read
 * as the Theme's recorded framework reads its routes (D7).
 */
function routeOwnedPathsOf(
  framework: string | null | undefined,
  paths: readonly string[],
): Set<string> {
  const routePaths = new Set<string>();
  for (const path of paths) {
    const info = routeSourcePathInfo(framework, path);
    if (!info?.standalone || !info.routePath) continue;
    const target = routeSourceContentTarget(info);
    if (target.kind === "route") routePaths.add(target.routePath);
  }
  return routePaths;
}

/**
 * The framework a Theme records, read for route Document moves. Recorded
 * once and never converted, so reading it apart from the write races
 * nothing (as `pageWritesUnavailableReason`). Read only through the Theme's
 * own live storefront, as every Theme read is; a Theme that is not this
 * storefront's, or whose storefront or own row is deleted, is refused
 * rather than read as the unrecorded (Start) default.
 */
async function readRecordedFramework(
  storefrontId: string,
  themeId: string,
): Promise<string | null> {
  const row = await env.DATABASE.prepare(
    `SELECT th.framework AS framework
       FROM storefront_themes th
       INNER JOIN storefronts s ON s.id = th.storefront_id
      WHERE th.id = ?1 AND s.id = ?2
        AND th.deleted_at IS NULL AND s.deleted_at IS NULL
      LIMIT 1`,
  )
    .bind(themeId, storefrontId)
    .first<{ framework: string | null }>();
  if (!row) {
    throw new Error("THEME_NOT_FOUND: Theme is not owned by this storefront.");
  }
  return row.framework;
}

export function prepareIncrementThemeSourceGeneration(
  storefrontId: string,
  themeId: string,
  now: string,
  sourceIndex?: ThemeSourceIndex,
) {
  if (sourceIndex) {
    return env.DATABASE.prepare(
      `
      UPDATE storefront_themes
      SET source_generation = source_generation + 1,
          source_index_version = ?1,
          source_index_status = ?2,
          source_index = ?3,
          updated_at = ?4
      WHERE id = ?5 AND storefront_id = ?6 AND deleted_at IS NULL
    `,
    ).bind(
      sourceIndex.derivationVersion,
      sourceIndex.status,
      JSON.stringify(sourceIndex),
      now,
      themeId,
      storefrontId,
    );
  }
  return env.DATABASE.prepare(
    `
    UPDATE storefront_themes
    SET source_generation = source_generation + 1, updated_at = ?1
    WHERE id = ?2 AND storefront_id = ?3 AND deleted_at IS NULL
  `,
  ).bind(now, themeId, storefrontId);
}

/**
 * The stored text of the newest revision's confirmed external assets (`?2`
 * storefront, `?3` theme), NULL when there is none. Read inside the write's
 * own batch: saving assets does not advance `source_generation`, so a list
 * read before the batch can already be out of date.
 */
const LATEST_EXTERNAL_ASSETS_SQL = `(
        SELECT CASE WHEN json_valid(source_manifest)
          THEN json_extract(source_manifest, '$.externalAssets') END
        FROM storefront_theme_revisions
        WHERE storefront_id = ?2 AND theme_id = ?3 AND deleted_at IS NULL
        ORDER BY revision_number DESC
        LIMIT 1
      )`;

/**
 * Fails the batch unless the newest revision still holds the asset list the
 * caller merged into (`baseRevisionId`; null: there was no revision).
 */
function prepareExternalAssetsGuard(
  storefrontId: string,
  themeId: string,
  baseRevisionId: string | null,
) {
  return env.DATABASE.prepare(
    `
    SELECT CASE WHEN ${LATEST_EXTERNAL_ASSETS_SQL} IS (
        SELECT CASE WHEN json_valid(source_manifest)
          THEN json_extract(source_manifest, '$.externalAssets') END
        FROM storefront_theme_revisions
        WHERE id = ?1 AND storefront_id = ?2 AND theme_id = ?3
      ) THEN 1 ELSE json('') END AS ok
  `,
  ).bind(baseRevisionId, storefrontId, themeId);
}

export function prepareRevisionInsert(args: {
  storefrontId: string;
  themeId: string;
  revisionId: string;
  message: string;
  source: "manual" | "ai" | "publish" | "rollback";
  createdBy?: string | null;
  now: string;
  sourceGeneration?: number;
  sourceManifest?: ThemeSourceRevisionManifest;
  sourceIndex?: ThemeSourceIndex;
  /**
   * An ordinary source write keeps whatever external assets are confirmed at
   * the moment it commits, not the list its manifest was prepared with. Left
   * out by the writers that decide the list: a source import (clears it), a
   * rollback (restores the old one) and an asset save.
   */
  inheritExternalAssets?: boolean;
}) {
  const sourceManifestJson = args.sourceManifest
    ? JSON.stringify(args.sourceManifest)
    : null;
  const sourceIndexJson = args.sourceIndex
    ? JSON.stringify(args.sourceIndex)
    : null;
  // Only a manifest can name a binary file's bytes. A revision written
  // without one while the workspace holds any would silently leave them out,
  // so the value is made malformed JSON instead, which fails the whole batch.
  const withoutBinaryFiles = (snapshot: string) =>
    args.sourceManifest
      ? snapshot
      : `CASE WHEN EXISTS (
          SELECT 1 FROM storefront_theme_files
          WHERE storefront_id = ?2 AND theme_id = ?3 AND deleted_at IS NULL
            AND encoding = 'binary'
        ) THEN json('') ELSE ${snapshot} END`;
  const manifestValue =
    args.sourceManifest && args.inheritExternalAssets
      ? `(
        SELECT CASE WHEN assets IS NULL
          THEN json_remove(?7, '$.externalAssets')
          ELSE json_set(?7, '$.externalAssets', json(assets)) END
        FROM (SELECT ${LATEST_EXTERNAL_ASSETS_SQL} AS assets)
      )`
      : "?7";
  const statement =
    args.sourceManifest || args.sourceIndex
      ? `
    INSERT INTO storefront_theme_revisions (
      id, storefront_id, theme_id, revision_number, message, source,
      snapshot, source_generation, source_manifest, source_index, created_by, created_at, updated_at
    )
    SELECT
      ?1, ?2, ?3,
      COALESCE((
        SELECT MAX(revision_number) + 1
        FROM storefront_theme_revisions
        WHERE theme_id = ?3 AND deleted_at IS NULL
      ), 1),
      ?4, ?5,
      ${withoutBinaryFiles("json('[]')")},
      ?6, ${manifestValue}, ?8, ?9, ?10, ?10
  `
      : `
    INSERT INTO storefront_theme_revisions (
      id, storefront_id, theme_id, revision_number, message, source,
      snapshot, source_generation, created_by, created_at, updated_at
    )
    SELECT
      ?1, ?2, ?3,
      COALESCE((
        SELECT MAX(revision_number) + 1
        FROM storefront_theme_revisions
        WHERE theme_id = ?3 AND deleted_at IS NULL
      ), 1),
      ?4, ?5,
      ${withoutBinaryFiles(`COALESCE((
        SELECT json_group_array(
          json_object(
            'path', path,
            'content', content,
            'mimeType', COALESCE(mime_type, 'text/plain'),
            'isEntry', json(CASE WHEN is_entry = 1 THEN 'true' ELSE 'false' END)
          )
        )
        FROM (
          SELECT path, content, mime_type, is_entry
          FROM storefront_theme_files
          WHERE storefront_id = ?2 AND theme_id = ?3 AND deleted_at IS NULL
            AND encoding = 'utf8'
          ORDER BY path
        )
      ), json('[]'))`)},
      ?6, ?7, ?8, ?8
  `;

  return env.DATABASE.prepare(statement).bind(
    args.revisionId,
    args.storefrontId,
    args.themeId,
    args.message,
    args.source,
    args.sourceGeneration ?? null,
    ...(args.sourceManifest || args.sourceIndex
      ? [sourceManifestJson, sourceIndexJson]
      : []),
    args.createdBy ?? null,
    args.now,
  );
}

export { buildFileTree };

/** See `getActiveThemeRouteSources`. */
export type ActiveThemeRouteSources = Readonly<{
  storefrontId: string;
  themeId: string;
  framework: string | null;
  files: readonly Readonly<{
    path: string;
    content: string;
    createdAt: string;
    updatedAt: string;
  }>[];
  publishedPaths: readonly string[];
}>;

export const storefrontThemeFileDal = {
  /**
   * The Theme's recorded framework, or null for a Theme this storefront does
   * not own (or one recording none). One row, no Document read: a source
   * path (a Live Preview file sync) can ask it without depending on every
   * draft Document still parsing.
   */
  readOwnedFramework(storefrontId: string, themeId: string) {
    return readOwnedThemeFramework(storefrontId, themeId);
  },

  /**
   * Strictly verify that the theme belongs to the given storefront and that
   * neither is soft-deleted: a live theme of a deleted storefront is not
   * owned by anyone who can still act on it.
   */
  async verifyOwnership(
    storefrontId: string,
    themeId: string,
  ): Promise<boolean> {
    const db = await getDb();
    const [theme] = await db
      .select({ id: storefrontThemes.id })
      .from(storefrontThemes)
      .innerJoin(storefronts, eq(storefrontThemes.storefrontId, storefronts.id))
      .where(
        and(
          eq(storefrontThemes.id, themeId),
          eq(storefrontThemes.storefrontId, storefrontId),
          isNull(storefrontThemes.deletedAt),
          isNull(storefronts.deletedAt),
        ),
      )
      .limit(1);

    return Boolean(theme);
  },

  /**
   * Explicitly initialize starter theme workspace files.
   *
   * `options.files` replaces the current Starter's files with a given set
   * (the client E2E lane's pinned Starter 31 workspace); every guard below
   * runs on that set exactly as on the current Starter's. Without it the
   * current Starter is written.
   */
  async initStarterTheme(
    storefrontId: string,
    themeId: string,
    createdBy?: string,
    options?: { files?: readonly StarterThemeInitFile[] },
  ): Promise<StorefrontThemeFileDTO[]> {
    const isOwner = await this.verifyOwnership(storefrontId, themeId);
    if (!isOwner)
      throw new Error("Theme not found or does not belong to storefront");

    const now = new Date().toISOString();
    const revisionId = crypto.randomUUID();
    const starterFiles: readonly StarterThemeInitFile[] =
      options?.files ?? starterThemeWorkspaceFiles();
    const sourceIndex = deriveThemeSourceIndex({
      files: starterFiles,
      scope: "workspace",
      sourceGeneration: 2,
    });
    // The Starter write rule (`PREVIEW_RUNTIME_START_REQUIRED`), asked here so
    // that no caller initialises a Theme without it.
    const startOnlyPaths = starterPlanFilesRequiringStartPreview(starterFiles);

    const statements = [
      prepareThemeOwnershipGuard(storefrontId, themeId),
      env.DATABASE.prepare(
        `
        SELECT CASE WHEN NOT EXISTS (
          SELECT 1 FROM storefront_theme_files
          WHERE storefront_id = ?1 AND theme_id = ?2 AND deleted_at IS NULL
        ) THEN 1 ELSE json('') END AS ok
      `,
      ).bind(storefrontId, themeId),
      ...(startOnlyPaths.length > 0
        ? [prepareThemePreviewRuntimeGuard(storefrontId, themeId, "start")]
        : []),
    ];

    for (const f of starterFiles) {
      statements.push(
        env.DATABASE.prepare(
          `
          INSERT INTO storefront_theme_files (
            id, storefront_id, theme_id, path, content, mime_type,
            is_entry, version, created_at, updated_at
          )
          VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, 1, ?8, ?8)
        `,
        ).bind(
          crypto.randomUUID(),
          storefrontId,
          themeId,
          f.path,
          f.content,
          f.mimeType,
          f.isEntry ? 1 : 0,
          now,
        ),
      );
    }

    statements.push(
      prepareRevisionInsert({
        storefrontId,
        themeId,
        revisionId,
        message: "Initialize starter theme files",
        source: "manual",
        createdBy,
        now,
      }),
    );

    statements.push(
      prepareIncrementThemeSourceGeneration(
        storefrontId,
        themeId,
        now,
        sourceIndex,
      ),
    );

    try {
      await env.DATABASE.batch(statements);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (
        message.includes("malformed JSON") ||
        message.includes("constraint")
      ) {
        const existing = await this.listFiles(storefrontId, themeId);
        if (existing.length > 0) {
          return existing;
        }
        if (
          startOnlyPaths.length > 0 &&
          (await this.verifyOwnership(storefrontId, themeId)) &&
          (await readStoredPreviewRuntime(storefrontId, themeId)) !== "start"
        ) {
          throw previewRuntimeStartRequiredError(startOnlyPaths);
        }
        throw new Error(
          "CONFLICT_OWNERSHIP_MISMATCH: Theme does not exist or was deleted.",
        );
      }
      throw error;
    }

    return this.listFiles(storefrontId, themeId);
  },

  /** The saved version and content of the given paths that exist. */
  async listSavedFiles(
    storefrontId: string,
    themeId: string,
    paths: readonly string[],
  ): Promise<
    Map<string, { version: number; content: string; savedAt: string | null }>
  > {
    const saved = new Map<
      string,
      { version: number; content: string; savedAt: string | null }
    >();
    const unique = [...new Set(paths)];
    if (unique.length === 0) return saved;
    const db = await getDb();
    // Bound parameters are limited on D1; three go to the scope below.
    const batchSize = 50;
    for (let index = 0; index < unique.length; index += batchSize) {
      const rows = await db
        .select({
          path: storefrontThemeFiles.path,
          version: storefrontThemeFiles.version,
          content: storefrontThemeFiles.content,
          savedAt: storefrontThemeFiles.updatedAt,
        })
        .from(storefrontThemeFiles)
        .where(
          and(
            eq(storefrontThemeFiles.storefrontId, storefrontId),
            eq(storefrontThemeFiles.themeId, themeId),
            isNull(storefrontThemeFiles.deletedAt),
            // Source readers; binary files are listed by `listWorkspaceEntries`.
            eq(storefrontThemeFiles.encoding, "utf8"),
            inArray(
              storefrontThemeFiles.path,
              unique.slice(index, index + batchSize),
            ),
          ),
        );
      for (const row of rows) {
        saved.set(row.path, {
          version: row.version ?? 1,
          content: row.content,
          savedAt: row.savedAt,
        });
      }
    }
    return saved;
  },

  /**
   * List files without any auto-seed side effects.
   */
  async listFiles(
    storefrontId: string,
    themeId: string,
  ): Promise<StorefrontThemeFileDTO[]> {
    // Source readers; binary files are listed by `listWorkspaceEntries`.
    const rows = await listOwnedThemeFileRows(storefrontId, themeId, {
      encoding: "utf8",
    });

    return rows.map((row) => ({
      id: row.id,
      storefrontId: row.storefrontId,
      themeId: row.themeId,
      path: row.path,
      content: row.content,
      mimeType: row.mimeType ?? "text/plain",
      isEntry: Boolean(row.isEntry),
      version: row.version ?? 1,
      ...(row.lastWriteAttemptId
        ? { lastWriteAttemptId: row.lastWriteAttemptId }
        : {}),
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
    }));
  },

  /**
   * Every file the workspace holds, source and binary alike.
   *
   * For what must see the whole workspace — a revision, a rollback, a build.
   * A binary entry carries its blob reference and never `content`: the empty
   * string the row keeps there is not the file.
   */
  async listWorkspaceEntries(
    storefrontId: string,
    themeId: string,
  ): Promise<StorefrontThemeWorkspaceEntryDTO[]> {
    const rows = await listOwnedThemeFileRows(storefrontId, themeId);

    return rows.map(mapWorkspaceRowToDTO);
  },

  /**
   * Adds or replaces one binary file, whose bytes are already in the blob
   * store under `blobDigest`.
   *
   * Held by the same guards as a source write — the Theme's source
   * generation, and the file's id and version or its absence — and written
   * with the same revision and generation steps, in one batch. A new file
   * requires that nothing, source or binary, holds the path; a replacement
   * requires that the row is binary, so neither kind can overwrite the other.
   */
  async saveBinaryFile(
    storefrontId: string,
    themeId: string,
    file: {
      path: string;
      blobDigest: string;
      sizeBytes: number;
      mimeType: string;
      expectedFileId?: string;
      expectedVersion?: number;
      expectMissing?: boolean;
    },
    options: {
      expectedSourceGeneration: number;
      createRevision?: boolean;
      revisionMessage?: string;
      createdBy?: string;
      sourceManifest?: ThemeSourceRevisionManifest;
      sourceIndex?: ThemeSourceIndex;
    },
  ): Promise<StorefrontThemeBinaryFileDTO & { sourceGeneration: number }> {
    const expectsExisting =
      Boolean(file.expectedFileId) && file.expectedVersion !== undefined;
    if (Boolean(file.expectMissing) === expectsExisting) {
      throw new Error(
        `INVALID_WRITE_PRECONDITION: "${file.path}" requires either expectedFileId+expectedVersion or expectMissing=true.`,
      );
    }
    const now = new Date().toISOString();
    const fileId = file.expectedFileId ?? crypto.randomUUID();
    const statements = [
      prepareThemeOwnershipGuard(
        storefrontId,
        themeId,
        options.expectedSourceGeneration,
      ),
      expectsExisting
        ? env.DATABASE.prepare(
            `SELECT CASE WHEN EXISTS (
               SELECT 1 FROM storefront_theme_files
               WHERE storefront_id = ?1 AND theme_id = ?2 AND path = ?3
                 AND id = ?4 AND version = ?5 AND encoding = 'binary'
                 AND deleted_at IS NULL
             ) THEN 1 ELSE json('') END AS ok`,
          ).bind(
            storefrontId,
            themeId,
            file.path,
            fileId,
            file.expectedVersion!,
          )
        : env.DATABASE.prepare(
            `SELECT CASE WHEN NOT EXISTS (
               SELECT 1 FROM storefront_theme_files
               WHERE storefront_id = ?1 AND theme_id = ?2 AND path = ?3
                 AND deleted_at IS NULL
             ) THEN 1 ELSE json('') END AS ok`,
          ).bind(storefrontId, themeId, file.path),
      expectsExisting
        ? env.DATABASE.prepare(
            `UPDATE storefront_theme_files
             SET blob_digest = ?1, size_bytes = ?2, mime_type = ?3,
                 version = version + 1, updated_at = ?4,
                 last_write_attempt_id = NULL
             WHERE storefront_id = ?5 AND theme_id = ?6 AND path = ?7
               AND id = ?8 AND version = ?9 AND encoding = 'binary'
               AND deleted_at IS NULL`,
          ).bind(
            file.blobDigest,
            file.sizeBytes,
            file.mimeType,
            now,
            storefrontId,
            themeId,
            file.path,
            fileId,
            file.expectedVersion!,
          )
        : env.DATABASE.prepare(
            `INSERT INTO storefront_theme_files (
               id, storefront_id, theme_id, path, content, mime_type,
               is_entry, version, created_at, updated_at,
               encoding, blob_digest, size_bytes
             )
             VALUES (?1, ?2, ?3, ?4, '', ?5, 0, 1, ?6, ?6, 'binary', ?7, ?8)`,
          ).bind(
            fileId,
            storefrontId,
            themeId,
            file.path,
            file.mimeType,
            now,
            file.blobDigest,
            file.sizeBytes,
          ),
    ];
    if (options.createRevision) {
      statements.push(
        prepareRevisionInsert({
          storefrontId,
          themeId,
          revisionId: crypto.randomUUID(),
          message: options.revisionMessage ?? `Upload ${file.path}`,
          inheritExternalAssets: true,
          source: "manual",
          createdBy: options.createdBy,
          now,
          sourceGeneration: options.expectedSourceGeneration + 1,
          sourceManifest: options.sourceManifest,
          sourceIndex: options.sourceIndex,
        }),
      );
    }
    statements.push(
      prepareIncrementThemeSourceGeneration(
        storefrontId,
        themeId,
        now,
        options.sourceIndex,
      ),
    );

    try {
      await env.DATABASE.batch(statements);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (
        message.includes("malformed JSON") ||
        message.includes("constraint")
      ) {
        const current = await this.getSourceGeneration(storefrontId, themeId);
        if (current !== null && current !== options.expectedSourceGeneration) {
          throw new Error(
            `CONFLICT_SOURCE_GENERATION_MISMATCH: Server source generation is ${current}, but expected ${options.expectedSourceGeneration}.`,
          );
        }
        throw new Error(
          `CONFLICT_VERSION_MISMATCH: "${file.path}" changed, or its path is taken. ${message}`,
        );
      }
      throw error;
    }

    return {
      id: fileId,
      storefrontId,
      themeId,
      path: file.path,
      encoding: "binary",
      blobDigest: file.blobDigest,
      sizeBytes: file.sizeBytes,
      mimeType: file.mimeType,
      isEntry: false,
      version: expectsExisting ? file.expectedVersion! + 1 : 1,
      createdAt: now,
      updatedAt: now,
      sourceGeneration: options.expectedSourceGeneration + 1,
    };
  },

  async getFileByPath(
    storefrontId: string,
    themeId: string,
    path: string,
  ): Promise<StorefrontThemeFileDTO | null> {
    const isOwner = await this.verifyOwnership(storefrontId, themeId);
    if (!isOwner) return null;

    const db = await getDb();
    const [row] = await db
      .select()
      .from(storefrontThemeFiles)
      .where(
        and(
          eq(storefrontThemeFiles.storefrontId, storefrontId),
          eq(storefrontThemeFiles.themeId, themeId),
          eq(storefrontThemeFiles.path, path),
          isNull(storefrontThemeFiles.deletedAt),
          // Source readers; binary files are listed by `listWorkspaceEntries`.
          eq(storefrontThemeFiles.encoding, "utf8"),
        ),
      )
      .limit(1);

    if (!row) return null;

    return {
      id: row.id,
      storefrontId: row.storefrontId,
      themeId: row.themeId,
      path: row.path,
      content: row.content,
      mimeType: row.mimeType ?? "text/plain",
      isEntry: Boolean(row.isEntry),
      version: row.version ?? 1,
      ...(row.lastWriteAttemptId
        ? { lastWriteAttemptId: row.lastWriteAttemptId }
        : {}),
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
    };
  },

  /**
   * One binary file's reference, by path, for a reader that serves its bytes.
   * Null unless the Theme is the storefront's and the path holds a binary
   * file — a source file at that path is not one.
   */
  async getBinaryFileByPath(
    storefrontId: string,
    themeId: string,
    path: string,
  ): Promise<StorefrontThemeBinaryFileDTO | null> {
    const isOwner = await this.verifyOwnership(storefrontId, themeId);
    if (!isOwner) return null;

    const db = await getDb();
    const [row] = await db
      .select()
      .from(storefrontThemeFiles)
      .where(
        and(
          eq(storefrontThemeFiles.storefrontId, storefrontId),
          eq(storefrontThemeFiles.themeId, themeId),
          eq(storefrontThemeFiles.path, path),
          isNull(storefrontThemeFiles.deletedAt),
          eq(storefrontThemeFiles.encoding, "binary"),
        ),
      )
      .limit(1);

    if (!row) return null;
    if (!row.blobDigest || row.sizeBytes === null) {
      throw new Error(
        `CORRUPT_BINARY_THEME_FILE: "${row.path}" is binary but has no blob reference.`,
      );
    }
    return {
      id: row.id,
      storefrontId: row.storefrontId,
      themeId: row.themeId,
      path: row.path,
      encoding: "binary",
      blobDigest: row.blobDigest,
      sizeBytes: row.sizeBytes,
      mimeType: row.mimeType ?? "application/octet-stream",
      isEntry: Boolean(row.isEntry),
      version: row.version ?? 1,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
    };
  },

  async getTextBlobFileByPath(
    storefrontId: string,
    themeId: string,
    path: string,
  ): Promise<StorefrontThemeUtf8BlobFileDTO | null> {
    const isOwner = await this.verifyOwnership(storefrontId, themeId);
    if (!isOwner) return null;

    const db = await getDb();
    const row = firstOrNull(
      await db
        .select()
        .from(storefrontThemeFiles)
        .where(
          and(
            eq(storefrontThemeFiles.storefrontId, storefrontId),
            eq(storefrontThemeFiles.themeId, themeId),
            eq(storefrontThemeFiles.path, path),
            isNull(storefrontThemeFiles.deletedAt),
            eq(storefrontThemeFiles.encoding, "utf8-blob"),
          ),
        )
        .limit(1),
    );
    if (!row) return null;
    if (!row.blobDigest || row.sizeBytes === null) {
      throw new Error(
        `CORRUPT_UTF8_BLOB_THEME_FILE: "${row.path}" is utf8-blob but has no blob reference.`,
      );
    }
    return {
      id: row.id,
      storefrontId: row.storefrontId,
      themeId: row.themeId,
      path: row.path,
      encoding: "utf8-blob",
      blobDigest: row.blobDigest,
      sizeBytes: row.sizeBytes,
      mimeType: row.mimeType ?? "text/plain",
      isEntry: Boolean(row.isEntry),
      version: row.version ?? 1,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
    };
  },

  async saveFile(
    storefrontId: string,
    themeId: string,
    path: string,
    content: string,
    mimeType: string | undefined,
    options: {
      expectedSourceGeneration: number;
      expectedFileId?: string;
      expectedVersion?: number;
      expectMissing?: boolean;
      writeAttemptId?: string;
      createRevision?: boolean;
      revisionMessage?: string;
      createdBy?: string;
      sourceManifest?: ThemeSourceRevisionManifest;
      sourceIndex?: ThemeSourceIndex;
      requirePreviewRuntime?: "start";
      onD1BatchMeta?: (meta: D1BatchMetaSummary) => void;
    },
  ): Promise<StorefrontThemeFileDTO & { sourceGeneration?: number }> {
    if (!options || typeof options.expectedSourceGeneration !== "number") {
      throw new Error(
        "expectedSourceGeneration is required to mutate storefront theme files.",
      );
    }
    const saved = await this.saveFilesBatch(
      storefrontId,
      themeId,
      [
        {
          path,
          content,
          mimeType,
          expectedFileId: options.expectedFileId,
          expectedVersion: options.expectedVersion,
          expectMissing: options.expectMissing,
          writeAttemptId: options.writeAttemptId,
        },
      ],
      {
        expectedSourceGeneration: options.expectedSourceGeneration,
        createRevision: options.createRevision,
        revisionMessage: options.revisionMessage,
        createdBy: options.createdBy,
        sourceManifest: options.sourceManifest,
        sourceIndex: options.sourceIndex,
        requirePreviewRuntime: options.requirePreviewRuntime,
        onD1BatchMeta: options.onD1BatchMeta,
      },
    );
    const first = saved[0];
    if (!first) throw new Error(`Failed to save theme file "${path}"`);
    return Object.assign(first, { sourceGeneration: saved.sourceGeneration });
  },

  async saveFilesBatch(
    storefrontId: string,
    themeId: string,
    files: Array<{
      path: string;
      content: string;
      expectedFileId?: string;
      expectedVersion?: number;
      expectMissing?: boolean;
      mimeType?: string;
      writeAttemptId?: string;
    }>,
    options: {
      sourceImport?: boolean;
      expectedSourceGeneration: number;
      deletions?: Array<{
        path: string;
        expectedFileId: string;
        expectedVersion: number;
      }>;
      routePathMoves?: ReadonlyArray<{
        fromSourcePath: string;
        toSourcePath: string;
      }>;
      /** Checked by the store (`planThemeBinaryCopies`); held here to it. */
      binaryCopies?: ReadonlyArray<ResolvedThemeBinaryCopy>;
      /** Checked by the store (`planThemeBinaryCommit`); held here to it. */
      binaryFiles?: ReadonlyArray<ResolvedThemeBinaryFile>;
      /** Checked by the store (`planThemeTextBlobCommit`); held here to it. */
      textBlobs?: ReadonlyArray<ResolvedThemeTextBlobFile>;
      createRevision?: boolean;
      revisionMessage?: string;
      createdBy?: string;
      sourceManifest?: ThemeSourceRevisionManifest;
      sourceIndex?: ThemeSourceIndex;
      /** See `prepareThemePreviewRuntimeGuard`. */
      requirePreviewRuntime?: "start";
      onD1BatchMeta?: (meta: D1BatchMetaSummary) => void;
    },
  ): Promise<
    StorefrontThemeFileDTO[] & {
      sourceGeneration?: number;
      binaryFiles?: ThemeBinaryFileWritten[];
      textBlobs?: ThemeTextBlobFileWritten[];
    }
  > {
    if (!options || typeof options.expectedSourceGeneration !== "number") {
      throw new Error(
        "expectedSourceGeneration is required to mutate storefront theme files.",
      );
    }
    // Every text write lands here, including the ones no request schema
    // stands in front of. A text file in public/ would be served as it is
    // without any of the byte checks — an SVG without `validateSvg` — so the
    // refusal is held at the write itself, not only at the edge.
    const publicText = files.find((file) => requiresPublicAssetUpload(file.path));
    if (publicText) {
      throw new Error(
        `THEME_PUBLIC_FILE_REFUSED: ${publicText.path}: Files in public/ are uploaded, not written as text.`,
      );
    }
    const deletions = options.deletions ?? [];
    // Which files are page routes is the recorded framework's question; read
    // only when a route Document moves.
    const framework =
      (options.routePathMoves ?? []).length > 0
        ? await readRecordedFramework(storefrontId, themeId)
        : null;
    const routePathMoves = (options.routePathMoves ?? []).map((move) => {
      const from = routeSourcePathInfo(framework, move.fromSourcePath);
      const to = routeSourcePathInfo(framework, move.toSourcePath);
      const fromRoutePath = from?.routePath;
      const toRoutePath = to?.routePath;
      if (
        !from?.standalone ||
        !to?.standalone ||
        !fromRoutePath ||
        !toRoutePath ||
        fromRoutePath === toRoutePath ||
        !deletions.some((deletion) => deletion.path === move.fromSourcePath) ||
        !files.some((file) => file.path === move.toSourcePath)
      ) {
        throw new Error(
          "INVALID_ROUTE_DOCUMENT_MOVE: route mapping must match a moved route source file.",
        );
      }
      return {
        fromRoutePath,
        toRoutePath,
        fromTarget: routeSourceContentTarget(from),
        toTarget: routeSourceContentTarget(to),
      };
    });
    if (
      new Set(routePathMoves.map((move) => move.fromRoutePath)).size !==
        routePathMoves.length ||
      new Set(routePathMoves.map((move) => move.toRoutePath)).size !==
        routePathMoves.length
    ) {
      throw new Error(
        "INVALID_ROUTE_DOCUMENT_MOVE: each route path can only be moved once per batch.",
      );
    }
    if (
      routePathMoves.length > 0 &&
      !(await this.verifyOwnership(storefrontId, themeId))
    ) {
      throw new Error(
        "THEME_NOT_FOUND: Theme is not owned by this storefront.",
      );
    }
    const binaryCopies = options.binaryCopies ?? [];
    const binaryFiles = options.binaryFiles ?? [];
    const textBlobs = options.textBlobs ?? [];
    if (
      files.length === 0 &&
      deletions.length === 0 &&
      binaryCopies.length === 0 &&
      binaryFiles.length === 0 &&
      textBlobs.length === 0
    ) {
      const empty: StorefrontThemeFileDTO[] & { sourceGeneration?: number } =
        [];
      return empty;
    }

    // Explicit full-site `sourceImport` replace path: OCC ownership guard +
    // single soft-delete for removed IDs + packed multi-row upserts (<= 93
    // bound params / <= 512 KiB per statement). Preserves existing file IDs,
    // created_at, and version + 1 continuity inside ONE atomic D1 batch.
    // Non-`sourceImport` saves keep the per-file guard path unchanged below.
    if (options.sourceImport === true && routePathMoves.length === 0 && binaryCopies.length === 0) {
      const hiddenSourceImport = await prepareAstroHiddenSourceGuard({
        storefrontId,
        themeId,
        framework:
          framework ?? (await readOwnedThemeFramework(storefrontId, themeId)),
        prospective: async () =>
          files.map((file) => ({ path: file.path, content: file.content })),
      });
      const nowImport = new Date().toISOString();
      const packedRows: PackedThemeFileRow[] = [];
      const keptIds: string[] = [];
      const savedBinaryImport: ThemeBinaryFileWritten[] = [];
      const savedTextBlobImport: ThemeTextBlobFileWritten[] = [];
      const resultInlineImport: StorefrontThemeFileDTO[] = [];

      for (const file of files) {
        const replaces = !file.expectMissing;
        if (replaces && (!file.expectedFileId || file.expectedVersion === undefined)) {
          throw new Error(
            `INVALID_WRITE_PRECONDITION: "${file.path}" requires either expectedFileId+expectedVersion or expectMissing=true.`,
          );
        }
        const rowId = replaces ? file.expectedFileId! : crypto.randomUUID();
        const nextVersion = replaces ? file.expectedVersion! + 1 : 1;
        const mimeType = detectThemeMimeType(file.path, file.mimeType);
        const isEntry = file.path === "src/pages/index.tsx";
        if (replaces) keptIds.push(rowId);
        packedRows.push({
          id: rowId,
          path: file.path,
          content: file.content,
          mimeType,
          isEntry: isEntry ? 1 : 0,
          version: nextVersion,
          encoding: "utf8",
          blobDigest: null,
          sizeBytes: null,
        });
        resultInlineImport.push({
          id: rowId,
          storefrontId,
          themeId,
          path: file.path,
          content: file.content,
          mimeType,
          isEntry,
          version: nextVersion,
          createdAt: nowImport,
          updatedAt: nowImport,
        });
      }
      for (const blob of textBlobs) {
        const replaces = !blob.expectMissing;
        if (replaces && (!blob.expectedFileId || blob.expectedVersion === undefined)) {
          throw new Error(
            `INVALID_WRITE_PRECONDITION: "${blob.path}" requires either expectedFileId+expectedVersion or expectMissing=true.`,
          );
        }
        const rowId = replaces ? blob.expectedFileId! : crypto.randomUUID();
        const nextVersion = replaces ? blob.expectedVersion! + 1 : 1;
        if (replaces) keptIds.push(rowId);
        packedRows.push({
          id: rowId,
          path: blob.path,
          content: "",
          mimeType: blob.mimeType,
          isEntry: 0,
          version: nextVersion,
          encoding: "utf8-blob",
          blobDigest: blob.blobDigest,
          sizeBytes: blob.sizeBytes,
        });
        savedTextBlobImport.push({ path: blob.path, id: rowId, version: nextVersion });
      }
      for (const bin of binaryFiles) {
        const replaces = !bin.expectMissing;
        if (replaces && (!bin.expectedFileId || bin.expectedVersion === undefined)) {
          throw new Error(
            `INVALID_WRITE_PRECONDITION: "${bin.path}" requires either expectedFileId+expectedVersion or expectMissing=true.`,
          );
        }
        const rowId = replaces ? bin.expectedFileId! : crypto.randomUUID();
        const nextVersion = replaces ? bin.expectedVersion! + 1 : 1;
        if (replaces) keptIds.push(rowId);
        packedRows.push({
          id: rowId,
          path: bin.path,
          content: "",
          mimeType: bin.mimeType,
          isEntry: 0,
          version: nextVersion,
          encoding: "binary",
          blobDigest: bin.blobDigest,
          sizeBytes: bin.sizeBytes,
        });
        savedBinaryImport.push({ path: bin.path, id: rowId, version: nextVersion });
      }

      const importStatements: D1PreparedStatement[] = [
        prepareThemeOwnershipGuard(
          storefrontId,
          themeId,
          options.expectedSourceGeneration,
        ),
        ...(hiddenSourceImport ? [hiddenSourceImport.guard] : []),
        ...(options.requirePreviewRuntime
          ? [
              prepareThemePreviewRuntimeGuard(
                storefrontId,
                themeId,
                options.requirePreviewRuntime,
              ),
            ]
          : []),
        // Soft-delete every previously active row not replaced in place by ID.
        keptIds.length > 0
          ? env.DATABASE.prepare(
              `UPDATE storefront_theme_files
               SET deleted_at = ?1, updated_at = ?1, last_write_attempt_id = NULL
               WHERE storefront_id = ?2 AND theme_id = ?3 AND deleted_at IS NULL
                 AND id NOT IN (SELECT value FROM json_each(?4))`,
            ).bind(nowImport, storefrontId, themeId, JSON.stringify(keptIds))
          : env.DATABASE.prepare(
              `UPDATE storefront_theme_files
               SET deleted_at = ?1, updated_at = ?1, last_write_attempt_id = NULL
               WHERE storefront_id = ?2 AND theme_id = ?3 AND deleted_at IS NULL`,
            ).bind(nowImport, storefrontId, themeId),
        ...packThemeFileUpserts(storefrontId, themeId, nowImport, packedRows, true),
      ];

      if (options.createRevision) {
        importStatements.push(
          prepareRevisionInsert({
            storefrontId,
            themeId,
            revisionId: crypto.randomUUID(),
            message:
              options.revisionMessage ??
              `Import site source (${packedRows.length} files)`,
            source: "manual",
            createdBy: options.createdBy,
            now: nowImport,
            sourceGeneration: options.expectedSourceGeneration + 1,
            sourceManifest: options.sourceManifest,
            sourceIndex: options.sourceIndex,
          }),
        );
      }
      importStatements.push(
        prepareIncrementThemeSourceGeneration(
          storefrontId,
          themeId,
          nowImport,
          options.sourceIndex,
        ),
        env.DATABASE.prepare(
          `SELECT source_generation FROM storefront_themes
           WHERE id = ?1 AND storefront_id = ?2 AND deleted_at IS NULL`,
        ).bind(themeId, storefrontId),
      );

      const batchStartedAt = Date.now();
      let batchResults: unknown[] = [];
      try {
        batchResults = (await env.DATABASE.batch(importStatements)) as unknown[];
        options.onD1BatchMeta?.({
          sqlDurationMs: sumD1BatchSqlDurationMs(batchResults),
          wallMs: Date.now() - batchStartedAt,
          statements: importStatements.length,
        });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (
          message.includes("malformed JSON") ||
          message.includes("constraint") ||
          message.includes("UNIQUE")
        ) {
          const currentGen = await this.getSourceGeneration(storefrontId, themeId);
          if (
            currentGen !== null &&
            currentGen !== options.expectedSourceGeneration
          ) {
            throw new Error(
              `CONFLICT_SOURCE_GENERATION_MISMATCH: Server source generation is ${currentGen}, but expected ${options.expectedSourceGeneration}.`,
            );
          }
          if (await hiddenDraftChangedSince(themeId, hiddenSourceImport)) {
            throw hiddenDraftChangedError();
          }
          throw new Error(
            `CONFLICT_VERSION_MISMATCH: batch precondition failed. ${message}`,
          );
        }
        throw error;
      }

      const lastResult = batchResults[batchResults.length - 1] as any;
      const sourceGeneration = Number(
        lastResult?.results?.[0]?.source_generation ??
          lastResult?.[0]?.source_generation ??
          lastResult?.source_generation ??
          options.expectedSourceGeneration + 1,
      );
      const tagged = resultInlineImport.map((dto) =>
        Object.assign(dto, { sourceGeneration }),
      );
      return Object.assign(tagged, {
        sourceGeneration,
        ...(savedBinaryImport.length > 0 ? { binaryFiles: savedBinaryImport } : {}),
        ...(savedTextBlobImport.length > 0 ? { textBlobs: savedTextBlobImport } : {}),
      });
    }

    // D3 (M3b) D5: on an Astro Theme, judged on the source this write
    // leaves, against the hidden sections it reads now, and held to them in
    // this batch. Binary copies add no text the plan reads.
    const hiddenSource =
      files.length > 0 || deletions.length > 0
        ? await prepareAstroHiddenSourceGuard({
            storefrontId,
            themeId,
            framework:
              framework ??
              (await readOwnedThemeFramework(storefrontId, themeId)),
            routeMoves: routePathMoves,
            prospective: async () => {
              const written = new Map(
                files.map((file) => [file.path, file.content]),
              );
              const deleted = new Set(deletions.map((entry) => entry.path));
              const current = await listOwnedThemeFileRows(
                storefrontId,
                themeId,
                { encoding: "utf8" },
              );
              return [
                ...current
                  .filter(
                    (row) => !deleted.has(row.path) && !written.has(row.path),
                  )
                  .map((row) => ({ path: row.path, content: row.content })),
                ...[...written].map(([path, content]) => ({ path, content })),
              ];
            },
          })
        : null;

    const now = new Date().toISOString();
    const statements = [
      prepareThemeOwnershipGuard(
        storefrontId,
        themeId,
        options.expectedSourceGeneration,
      ),
    ];
    const preconditionStatements = [];
    if (hiddenSource) preconditionStatements.push(hiddenSource.guard);
    const mutationStatements = [];
    const routeMutationStatements = [];
    let routeMoveSequence = 0;

    // Beside the generation guard, in the same batch: no file, revision or
    // generation of this write commits unless the Theme records the runtime.
    if (options.requirePreviewRuntime) {
      preconditionStatements.push(
        prepareThemePreviewRuntimeGuard(
          storefrontId,
          themeId,
          options.requirePreviewRuntime,
        ),
      );
    }

    for (const move of routePathMoves) {
      const previous = move.fromTarget;
      if (previous.kind !== "route") continue;

      const next = move.toTarget;
      const previousTemplate = await env.DATABASE.prepare(
        `SELECT id FROM storefront_theme_templates
         WHERE theme_id = ?1 AND route_path = ?2 AND deleted_at IS NULL LIMIT 1`,
      )
        .bind(themeId, previous.routePath)
        .first<{ id: string }>();
      if (previousTemplate && next.kind !== "route") {
        throw new Error(
          `ROUTE_DOCUMENT_MOVE_UNSUPPORTED: ${previous.routePath} has its own content document, but ${move.toRoutePath} uses a shared or unsupported content target. Move it to another static route first.`,
        );
      }
      if (previousTemplate && next.kind === "route") {
        const destinationTemplate = await env.DATABASE.prepare(
          `SELECT id FROM storefront_theme_templates
           WHERE theme_id = ?1 AND ${pageDocumentTakesPath(2)}
             AND deleted_at IS NULL
           LIMIT 1`,
        )
          .bind(themeId, next.routePath)
          .first<{ id: string }>();
        if (destinationTemplate) {
          throw new Error(
            `ROUTE_DOCUMENT_MOVE_CONFLICT: ${next.routePath} already has its own content document.`,
          );
        }
      }

      // Repeat the content checks inside the file OCC batch. A route document
      // may have been created after the read above; the move must either carry
      // it to the new static path or reject the source move atomically.
      preconditionStatements.push(
        env.DATABASE.prepare(
          `SELECT CASE WHEN
             NOT EXISTS (
               SELECT 1 FROM storefront_theme_templates
               WHERE theme_id = ?1 AND route_path = ?2 AND deleted_at IS NULL
             ) OR (
               ?3 = 1 AND NOT EXISTS (
                 SELECT 1 FROM storefront_theme_templates
                 WHERE theme_id = ?1 AND ${pageDocumentTakesPath(4)}
                   AND deleted_at IS NULL
               )
             )
           THEN 1 ELSE json('') END AS ok`,
        ).bind(
          themeId,
          previous.routePath,
          next.kind === "route" ? 1 : 0,
          next.kind === "route" ? next.routePath : "",
        ),
      );

      if (next.kind === "route") {
        routeMutationStatements.push(
          ...prepareRouteDocumentMove({
            themeId,
            fromRoutePath: previous.routePath,
            toRoutePath: next.routePath,
            sourceGeneration: options.expectedSourceGeneration + 1,
            sequence: routeMoveSequence++,
            now,
          }),
        );
      }
    }

    const preparedFiles = files.map((item) => ({
      ...item,
      fileId: item.expectedFileId ?? crypto.randomUUID(),
    }));

    for (const item of preparedFiles) {
      const expectsExisting =
        Boolean(item.expectedFileId) && item.expectedVersion !== undefined;

      if (item.expectMissing && expectsExisting) {
        throw new Error(
          `INVALID_WRITE_PRECONDITION: "${item.path}" cannot expect both existing and missing state.`,
        );
      }
      if (!item.expectMissing && !expectsExisting) {
        throw new Error(
          `MISSING_WRITE_PRECONDITION: "${item.path}" requires expectedFileId+expectedVersion or expectMissing=true.`,
        );
      }

      if (expectsExisting) {
        const update = prepareThemeFileUpdate({
          storefrontId,
          themeId,
          path: item.path,
          fileId: item.fileId,
          expectedVersion: item.expectedVersion!,
          content: item.content,
          mimeType: item.mimeType,
          now,
          writeAttemptId: item.writeAttemptId,
        });
        preconditionStatements.push(update.guard);
        mutationStatements.push(update.mutation);
      } else {
        preconditionStatements.push(
          env.DATABASE.prepare(
            `
            SELECT CASE WHEN NOT EXISTS (
              SELECT 1 FROM storefront_theme_files
              WHERE storefront_id = ?1
                AND theme_id = ?2
                AND path = ?3
                AND deleted_at IS NULL
            ) THEN 1 ELSE json('') END AS ok
          `,
          ).bind(storefrontId, themeId, item.path),
        );
        mutationStatements.push(
          env.DATABASE.prepare(
            `
            INSERT INTO storefront_theme_files (
              id, storefront_id, theme_id, path, content, mime_type,
              is_entry, version, created_at, updated_at, last_write_attempt_id
            )
            VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, 1, ?8, ?8, ?9)
            RETURNING id, storefront_id, theme_id, path, content, mime_type, is_entry, version, created_at, updated_at, last_write_attempt_id
          `,
          ).bind(
            item.fileId,
            storefrontId,
            themeId,
            item.path,
            item.content,
            detectThemeMimeType(item.path, item.mimeType),
            item.path === "src/pages/index.tsx" ? 1 : 0,
            now,
            item.writeAttemptId ?? null,
          ),
        );
      }
    }

    for (const deletion of deletions) {
      preconditionStatements.push(
        env.DATABASE.prepare(
          `
          SELECT CASE WHEN EXISTS (
            SELECT 1 FROM storefront_theme_files
            WHERE storefront_id = ?1
              AND theme_id = ?2
              AND path = ?3
              AND id = ?4
              AND version = ?5
              AND deleted_at IS NULL
          ) THEN 1 ELSE json('') END AS ok
        `,
        ).bind(
          storefrontId,
          themeId,
          deletion.path,
          deletion.expectedFileId,
          deletion.expectedVersion,
        ),
      );
      mutationStatements.push(
        env.DATABASE.prepare(
          `
          UPDATE storefront_theme_files
          SET deleted_at = ?1, updated_at = ?1, last_write_attempt_id = NULL
          WHERE storefront_id = ?2
            AND theme_id = ?3
            AND path = ?4
            AND id = ?5
            AND version = ?6
            AND deleted_at IS NULL
        `,
        ).bind(
          now,
          storefrontId,
          themeId,
          deletion.path,
          deletion.expectedFileId,
          deletion.expectedVersion,
        ),
      );
    }

    // Each copy: the source still the row the store read — same id and
    // version, still binary — and nothing at the destination; then the new
    // row, carrying the source's digest, size and type.
    for (const copy of binaryCopies) {
      preconditionStatements.push(
        env.DATABASE.prepare(
          `
          SELECT CASE WHEN EXISTS (
            SELECT 1 FROM storefront_theme_files
            WHERE storefront_id = ?1 AND theme_id = ?2 AND path = ?3
              AND id = ?4 AND version = ?5 AND encoding = 'binary'
              AND blob_digest = ?6 AND deleted_at IS NULL
          ) AND NOT EXISTS (
            SELECT 1 FROM storefront_theme_files
            WHERE storefront_id = ?1 AND theme_id = ?2 AND path = ?7
              AND deleted_at IS NULL
          ) THEN 1 ELSE json('') END AS ok
        `,
        ).bind(
          storefrontId,
          themeId,
          copy.from,
          copy.sourceFileId,
          copy.sourceVersion,
          copy.blobDigest,
          copy.to,
        ),
      );
      mutationStatements.push(
        env.DATABASE.prepare(
          `
          INSERT INTO storefront_theme_files (
            id, storefront_id, theme_id, path, content, mime_type,
            is_entry, version, created_at, updated_at,
            encoding, blob_digest, size_bytes
          )
          VALUES (?1, ?2, ?3, ?4, '', ?5, 0, 1, ?6, ?6, 'binary', ?7, ?8)
        `,
        ).bind(
          crypto.randomUUID(),
          storefrontId,
          themeId,
          copy.to,
          copy.mimeType,
          now,
          copy.blobDigest,
          copy.sizeBytes,
        ),
      );
    }

    // Each staged binary file: a new row where nothing is, or the row it
    // replaces still at the id and version the commit named. Every statement
    // binds at most 9 values, far under D1's 100 per statement; the files
    // are separate statements, so their number is not bounded by it.
    const savedBinaryFiles: ThemeBinaryFileWritten[] = [];
    for (const file of binaryFiles) {
      const replaces = !file.expectMissing;
      if (
        replaces &&
        (!file.expectedFileId || file.expectedVersion === undefined)
      ) {
        throw new Error(
          `INVALID_WRITE_PRECONDITION: "${file.path}" requires either expectedFileId+expectedVersion or expectMissing=true.`,
        );
      }
      if (replaces) {
        preconditionStatements.push(
          env.DATABASE.prepare(
            `
            SELECT CASE WHEN EXISTS (
              SELECT 1 FROM storefront_theme_files
              WHERE storefront_id = ?1 AND theme_id = ?2 AND path = ?3
                AND id = ?4 AND version = ?5 AND encoding = 'binary'
                AND deleted_at IS NULL
            ) THEN 1 ELSE json('') END AS ok
          `,
          ).bind(
            storefrontId,
            themeId,
            file.path,
            file.expectedFileId!,
            file.expectedVersion!,
          ),
        );
        mutationStatements.push(
          env.DATABASE.prepare(
            `
            UPDATE storefront_theme_files
            SET blob_digest = ?1, size_bytes = ?2, mime_type = ?3,
                version = version + 1, updated_at = ?4,
                last_write_attempt_id = NULL
            WHERE storefront_id = ?5 AND theme_id = ?6 AND path = ?7
              AND id = ?8 AND version = ?9 AND encoding = 'binary'
              AND deleted_at IS NULL
          `,
          ).bind(
            file.blobDigest,
            file.sizeBytes,
            file.mimeType,
            now,
            storefrontId,
            themeId,
            file.path,
            file.expectedFileId!,
            file.expectedVersion!,
          ),
        );
        savedBinaryFiles.push({
          path: file.path,
          id: file.expectedFileId!,
          version: file.expectedVersion! + 1,
        });
      } else {
        const newId = crypto.randomUUID();
        savedBinaryFiles.push({ path: file.path, id: newId, version: 1 });
        preconditionStatements.push(
          env.DATABASE.prepare(
            `
            SELECT CASE WHEN NOT EXISTS (
              SELECT 1 FROM storefront_theme_files
              WHERE storefront_id = ?1 AND theme_id = ?2 AND path = ?3
                AND deleted_at IS NULL
            ) THEN 1 ELSE json('') END AS ok
          `,
          ).bind(storefrontId, themeId, file.path),
        );
        mutationStatements.push(
          env.DATABASE.prepare(
            `
            INSERT INTO storefront_theme_files (
              id, storefront_id, theme_id, path, content, mime_type,
              is_entry, version, created_at, updated_at,
              encoding, blob_digest, size_bytes
            )
            VALUES (?1, ?2, ?3, ?4, '', ?5, 0, 1, ?6, ?6, 'binary', ?7, ?8)
          `,
          ).bind(
            newId,
            storefrontId,
            themeId,
            file.path,
            file.mimeType,
            now,
            file.blobDigest,
            file.sizeBytes,
          ),
        );
      }
    }

    const savedTextBlobs: ThemeTextBlobFileWritten[] = [];
    for (const file of textBlobs) {
      const replaces = !file.expectMissing;
      if (
        replaces &&
        (!file.expectedFileId || file.expectedVersion === undefined)
      ) {
        throw new Error(
          `INVALID_WRITE_PRECONDITION: "${file.path}" requires either expectedFileId+expectedVersion or expectMissing=true.`,
        );
      }
      if (replaces) {
        preconditionStatements.push(
          env.DATABASE.prepare(
            `
            SELECT CASE WHEN EXISTS (
              SELECT 1 FROM storefront_theme_files
              WHERE storefront_id = ?1 AND theme_id = ?2 AND path = ?3
                AND id = ?4 AND version = ?5 AND encoding IN ('utf8', 'utf8-blob')
                AND deleted_at IS NULL
            ) THEN 1 ELSE json('') END AS ok
          `,
          ).bind(
            storefrontId,
            themeId,
            file.path,
            file.expectedFileId!,
            file.expectedVersion!,
          ),
        );
        mutationStatements.push(
          env.DATABASE.prepare(
            `
            UPDATE storefront_theme_files
            SET content = '', encoding = 'utf8-blob', blob_digest = ?1,
                size_bytes = ?2, mime_type = ?3, version = version + 1,
                updated_at = ?4, last_write_attempt_id = NULL
            WHERE storefront_id = ?5 AND theme_id = ?6 AND path = ?7
              AND id = ?8 AND version = ?9 AND encoding IN ('utf8', 'utf8-blob')
              AND deleted_at IS NULL
          `,
          ).bind(
            file.blobDigest,
            file.sizeBytes,
            file.mimeType,
            now,
            storefrontId,
            themeId,
            file.path,
            file.expectedFileId!,
            file.expectedVersion!,
          ),
        );
        savedTextBlobs.push({
          path: file.path,
          id: file.expectedFileId!,
          version: file.expectedVersion! + 1,
        });
      } else {
        const newId = crypto.randomUUID();
        savedTextBlobs.push({ path: file.path, id: newId, version: 1 });
        preconditionStatements.push(
          env.DATABASE.prepare(
            `
            SELECT CASE WHEN NOT EXISTS (
              SELECT 1 FROM storefront_theme_files
              WHERE storefront_id = ?1 AND theme_id = ?2 AND path = ?3
                AND deleted_at IS NULL
            ) THEN 1 ELSE json('') END AS ok
          `,
          ).bind(storefrontId, themeId, file.path),
        );
        mutationStatements.push(
          env.DATABASE.prepare(
            `
            INSERT INTO storefront_theme_files (
              id, storefront_id, theme_id, path, content, mime_type,
              is_entry, version, created_at, updated_at,
              encoding, blob_digest, size_bytes
            )
            VALUES (?1, ?2, ?3, ?4, '', ?5, 0, 1, ?6, ?6, 'utf8-blob', ?7, ?8)
          `,
          ).bind(
            newId,
            storefrontId,
            themeId,
            file.path,
            file.mimeType,
            now,
            file.blobDigest,
            file.sizeBytes,
          ),
        );
      }
    }

    mutationStatements.push(...routeMutationStatements);

    const fileMutationStartIndex = 1 + preconditionStatements.length;
    statements.push(...preconditionStatements, ...mutationStatements);

    if (options.createRevision) {
      statements.push(
        prepareRevisionInsert({
          storefrontId,
          themeId,
          revisionId: crypto.randomUUID(),
          message:
            options.revisionMessage ??
            themeRevisionMessage(
              files.map(({ path }) => path),
              deletions.map(({ path }) => path),
            ),
          inheritExternalAssets: options.sourceImport !== true,
          source: "manual",
          createdBy: options.createdBy,
          now,
          // The snapshot is taken after this batch's writes, so it is the
          // source at the generation this batch produces.
          sourceGeneration: options.expectedSourceGeneration + 1,
          sourceManifest: options.sourceManifest,
          sourceIndex: options.sourceIndex,
        }),
      );
    }

    statements.push(
      prepareIncrementThemeSourceGeneration(
        storefrontId,
        themeId,
        now,
        options.sourceIndex,
      ),
    );

    statements.push(
      env.DATABASE.prepare(
        `
        SELECT source_generation
        FROM storefront_themes
        WHERE id = ?1 AND storefront_id = ?2 AND deleted_at IS NULL
      `,
      ).bind(themeId, storefrontId),
    );

    let batchResults: unknown[] = [];
    const batchStartedAt = Date.now();
    try {
      batchResults = (await env.DATABASE.batch(statements)) as unknown[];
      options.onD1BatchMeta?.({
        sqlDurationMs: sumD1BatchSqlDurationMs(batchResults),
        wallMs: Date.now() - batchStartedAt,
        statements: statements.length,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (
        message.includes("malformed JSON") ||
        message.includes("constraint") ||
        message.includes("UNIQUE")
      ) {
        const currentGen = await this.getSourceGeneration(
          storefrontId,
          themeId,
        );
        if (
          currentGen !== null &&
          currentGen !== options.expectedSourceGeneration
        ) {
          throw new Error(
            `CONFLICT_SOURCE_GENERATION_MISMATCH: Server source generation is ${currentGen}, but expected ${options.expectedSourceGeneration}.`,
          );
        }
        if (await hiddenDraftChangedSince(themeId, hiddenSource)) {
          throw hiddenDraftChangedError();
        }
        // The generation stood, so the runtime is the condition to name when
        // it no longer holds; a file precondition otherwise.
        if (
          currentGen !== null &&
          options.requirePreviewRuntime &&
          (await readStoredPreviewRuntime(storefrontId, themeId)) !==
            options.requirePreviewRuntime
        ) {
          throw previewRuntimeStartRequiredError(null);
        }
        throw new Error(
          `CONFLICT_VERSION_MISMATCH: batch precondition failed. ${message}`,
        );
      }
      throw error;
    }

    const lastResult = batchResults[batchResults.length - 1] as any;
    const sourceGeneration = Number(
      lastResult?.results?.[0]?.source_generation ??
        lastResult?.[0]?.source_generation ??
        lastResult?.source_generation ??
        1,
    );

    const resultFiles: StorefrontThemeFileDTO[] = preparedFiles.map(
      (item, index) => {
        const mutationIndex = fileMutationStartIndex + index;
        const mutationResult = batchResults[mutationIndex] as any;
        const row =
          mutationResult?.results?.[0] ??
          mutationResult?.[0] ??
          mutationResult?.results ??
          mutationResult;

        const fileDto: StorefrontThemeFileDTO = {
          id: row?.id ?? item.fileId,
          storefrontId: row?.storefront_id ?? row?.storefrontId ?? storefrontId,
          themeId: row?.theme_id ?? row?.themeId ?? themeId,
          path: row?.path ?? item.path,
          content: row?.content ?? item.content,
          mimeType:
            row?.mime_type ??
            row?.mimeType ??
            detectThemeMimeType(item.path, item.mimeType),
          isEntry: Boolean(
            row?.is_entry ??
            row?.isEntry ??
            item.path === "src/pages/index.tsx",
          ),
          version: Number(
            row?.version ??
              (item.expectedVersion ? item.expectedVersion + 1 : 1),
          ),
          ...((row?.last_write_attempt_id ?? row?.lastWriteAttemptId)
            ? {
                lastWriteAttemptId:
                  row?.last_write_attempt_id ?? row?.lastWriteAttemptId,
              }
            : {}),
          createdAt: row?.created_at ?? row?.createdAt ?? now,
          updatedAt: row?.updated_at ?? row?.updatedAt ?? now,
        };

        return Object.assign(fileDto, { sourceGeneration });
      },
    );

    return Object.assign(resultFiles, {
      sourceGeneration,
      ...(savedBinaryFiles.length > 0 ? { binaryFiles: savedBinaryFiles } : {}),
      ...(savedTextBlobs.length > 0 ? { textBlobs: savedTextBlobs } : {}),
    });
  },

  /**
   * When the newest source revision was taken, or null when there is none.
   *
   * Read on its own rather than through `listRevisions` because the throttle
   * only needs one timestamp, and listing would pull every revision's snapshot
   * to answer it.
   */
  async getLatestRevisionAt(
    storefrontId: string,
    themeId: string,
  ): Promise<string | null> {
    const isOwner = await this.verifyOwnership(storefrontId, themeId);
    if (!isOwner) return null;
    const row = await env.DATABASE.prepare(
      `
      SELECT created_at AS createdAt
      FROM storefront_theme_revisions
      WHERE storefront_id = ?1 AND theme_id = ?2 AND deleted_at IS NULL
      ORDER BY revision_number DESC
      LIMIT 1
    `,
    )
      .bind(storefrontId, themeId)
      .first<{ createdAt: string | null }>();
    return row?.createdAt ?? null;
  },

  /**
   * The source digests the Theme's newest revision's R2 manifest names, or
   * null when there is no revision, the newest is a legacy D1 snapshot, or
   * its manifest is not one this reader recognises.
   *
   * Only a committed row is read, and a manifest is committed only after
   * every blob it names was put, so these blobs exist (nothing deletes
   * `theme-source/` blobs). A writer may skip putting them again; it must
   * still put every digest not listed here.
   */
  async getLatestRevisionSourceDigests(
    storefrontId: string,
    themeId: string,
  ): Promise<string[] | null> {
    return (await storefrontThemeFileDal.getLatestRevisionManifestMeta(storefrontId, themeId)).digests;
  },

  /**
   * Returns the latest non-deleted revision's `source_manifest` externalAssets
   * (if any) so unrelated source saves preserve confirmed external assets,
   * together with known digests in a single D1 query.
   */
  async getLatestRevisionManifestMeta(
    storefrontId: string,
    themeId: string,
  ): Promise<{
    revisionId: string | null;
    digests: string[] | null;
    externalAssets: ThemeSourceRevisionManifest["externalAssets"] | undefined;
  }> {
    const row = await env.DATABASE.prepare(
      `
      SELECT id AS revisionId, source_manifest AS sourceManifest
      FROM storefront_theme_revisions
      WHERE storefront_id = ?1 AND theme_id = ?2 AND deleted_at IS NULL
      ORDER BY revision_number DESC
      LIMIT 1
    `,
    )
      .bind(storefrontId, themeId)
      .first<{ revisionId: string; sourceManifest: string | null }>();
    const revisionId = row?.revisionId ?? null;
    if (!row?.sourceManifest) {
      return { revisionId, digests: null, externalAssets: undefined };
    }
    let manifest: unknown;
    try {
      manifest = JSON.parse(row.sourceManifest);
    } catch {
      return { revisionId, digests: null, externalAssets: undefined };
    }
    const candidate = manifest as Partial<ThemeSourceRevisionManifest> | null;
    if (
      !candidate ||
      candidate.version !== 1 ||
      candidate.algorithm !== "sha256" ||
      !Array.isArray(candidate.files)
    ) {
      return { revisionId, digests: null, externalAssets: undefined };
    }
    const digests: string[] = [];
    for (const file of candidate.files) {
      if (
        typeof file?.digest !== "string" ||
        !/^[a-f0-9]{64}$/.test(file.digest)
      ) {
        return { revisionId, digests: null, externalAssets: candidate.externalAssets };
      }
      digests.push(file.digest);
    }
    if (Array.isArray(candidate.externalAssets)) {
      for (const asset of candidate.externalAssets) {
        if (
          typeof asset?.digest !== "string" ||
          !/^[a-f0-9]{64}$/.test(asset.digest)
        ) {
          return { revisionId, digests: null, externalAssets: candidate.externalAssets };
        }
        digests.push(asset.digest);
      }
    }
    return {
      revisionId,
      digests,
      externalAssets:
        Array.isArray(candidate.externalAssets) &&
        candidate.externalAssets.length > 0
          ? candidate.externalAssets
          : undefined,
    };
  },

  async deleteFile(
    storefrontId: string,
    themeId: string,
    path: string,
    expectedFileId: string,
    expectedVersion: number,
    options: {
      expectedSourceGeneration: number;
      /**
       * Record the workspace as it stands before the file is removed.
       *
       * Taken before rather than after, because the state worth returning to
       * is the one that still has the file. The revision insert is ordered
       * ahead of the delete in the same atomic batch so a snapshot taken from
       * D1 sees it too.
       */
      createRevision?: boolean;
      revisionMessage?: string;
      createdBy?: string;
      sourceManifest?: ThemeSourceRevisionManifest;
      sourceIndex?: ThemeSourceIndex;
      /**
       * The index of the workspace the revision records (the file still in
       * it). `sourceIndex` is the workspace after the delete; the revision
       * falls back to it only when this is absent.
       */
      revisionSourceIndex?: ThemeSourceIndex;
      onD1BatchMeta?: (meta: D1BatchMetaSummary) => void;
    },
  ): Promise<boolean> {
    if (!options || typeof options.expectedSourceGeneration !== "number") {
      throw new Error(
        "expectedSourceGeneration is required to delete storefront theme file.",
      );
    }
    const isOwner = await this.verifyOwnership(storefrontId, themeId);
    if (!isOwner) return false;

    // D3 (M3b) D5: see `prepareAstroHiddenSourceGuard`.
    const hiddenSource = await prepareAstroHiddenSourceGuard({
      storefrontId,
      themeId,
      framework: await readOwnedThemeFramework(storefrontId, themeId),
      prospective: async () =>
        (
          await listOwnedThemeFileRows(storefrontId, themeId, {
            encoding: "utf8",
          })
        )
          .filter((row) => row.path !== path)
          .map((row) => ({ path: row.path, content: row.content })),
    });

    const now = new Date().toISOString();
    const statements = [
      prepareThemeOwnershipGuard(
        storefrontId,
        themeId,
        options.expectedSourceGeneration,
      ),
      ...(hiddenSource ? [hiddenSource.guard] : []),
      env.DATABASE.prepare(
        `
        SELECT CASE WHEN EXISTS (
          SELECT 1 FROM storefront_theme_files
          WHERE storefront_id = ?1
            AND theme_id = ?2
            AND path = ?3
            AND id = ?4
            AND version = ?5
            AND deleted_at IS NULL
        ) THEN 1 ELSE json('') END AS ok
      `,
      ).bind(storefrontId, themeId, path, expectedFileId, expectedVersion),
      ...(options.createRevision
        ? [
            prepareRevisionInsert({
              storefrontId,
              themeId,
              revisionId: crypto.randomUUID(),
              message: options.revisionMessage ?? `Before deleting ${path}`,
              inheritExternalAssets: true,
              source: "manual",
              createdBy: options.createdBy,
              now,
              sourceGeneration: options.expectedSourceGeneration,
              sourceManifest: options.sourceManifest,
              sourceIndex: options.revisionSourceIndex ?? options.sourceIndex,
            }),
          ]
        : []),
      env.DATABASE.prepare(
        `
        UPDATE storefront_theme_files
        SET deleted_at = ?1, updated_at = ?1, last_write_attempt_id = NULL
        WHERE storefront_id = ?2
          AND theme_id = ?3
          AND path = ?4
          AND id = ?5
          AND version = ?6
          AND deleted_at IS NULL
      `,
      ).bind(now, storefrontId, themeId, path, expectedFileId, expectedVersion),
      prepareIncrementThemeSourceGeneration(
        storefrontId,
        themeId,
        now,
        options.sourceIndex,
      ),
    ];

    const batchStartedAt = Date.now();
    try {
      const batchResults = (await env.DATABASE.batch(statements)) as unknown[];
      options.onD1BatchMeta?.({
        sqlDurationMs: sumD1BatchSqlDurationMs(batchResults),
        wallMs: Date.now() - batchStartedAt,
        statements: statements.length,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (
        message.includes("malformed JSON") ||
        message.includes("constraint")
      ) {
        const currentGen = await this.getSourceGeneration(
          storefrontId,
          themeId,
        );
        if (
          currentGen !== null &&
          currentGen !== options.expectedSourceGeneration
        ) {
          throw new Error(
            `CONFLICT_SOURCE_GENERATION_MISMATCH: Server source generation is ${currentGen}, but expected ${options.expectedSourceGeneration}.`,
          );
        }
        if (await hiddenDraftChangedSince(themeId, hiddenSource)) {
          throw hiddenDraftChangedError();
        }
        throw new Error(
          `CONFLICT_VERSION_MISMATCH: "${path}" changed, was deleted, or was replaced.`,
        );
      }
      throw error;
    }

    return true;
  },

  /**
   * Create an immutable snapshot revision of the theme's source code.
   * NOTE: Creating a snapshot revision does NOT mutate working files,
   * so it does not increment source_generation.
   */
  async createRevision(
    storefrontId: string,
    themeId: string,
    options: {
      expectedSourceGeneration: number;
      message?: string;
      source?: "manual" | "ai" | "publish" | "rollback";
      createdBy?: string;
      sourceManifest?: ThemeSourceRevisionManifest;
      sourceIndex?: ThemeSourceIndex;
      inheritExternalAssets?: boolean;
      /** See `CreateThemeRevisionOptions`. */
      externalAssetsBaseRevisionId?: string | null;
    },
  ): Promise<StorefrontThemeRevisionDTO> {
    const isOwner = await this.verifyOwnership(storefrontId, themeId);
    if (!isOwner) {
      throw new Error("Theme not found or does not belong to storefront");
    }

    const workspaceFiles = await this.listFiles(storefrontId, themeId);
    if (workspaceFiles.length === 0) {
      throw new Error(
        "EMPTY_THEME_WORKSPACE: Initialize starter theme files before creating a source revision.",
      );
    }

    const now = new Date().toISOString();
    const revisionId = crypto.randomUUID();

    const statements = [
      prepareThemeOwnershipGuard(
        storefrontId,
        themeId,
        options.expectedSourceGeneration,
      ),
      ...(options.externalAssetsBaseRevisionId !== undefined
        ? [
            prepareExternalAssetsGuard(
              storefrontId,
              themeId,
              options.externalAssetsBaseRevisionId,
            ),
          ]
        : []),
      prepareRevisionInsert({
        storefrontId,
        themeId,
        revisionId,
        message: options.message ?? "Manual checkpoint",
        source: options.source ?? "manual",
        createdBy: options.createdBy,
        now,
        sourceGeneration: options.expectedSourceGeneration,
        sourceManifest: options.sourceManifest,
        sourceIndex: options.sourceIndex,
        inheritExternalAssets: options.inheritExternalAssets,
      }),
    ];

    try {
      await env.DATABASE.batch(statements);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (
        message.includes("malformed JSON") ||
        message.includes("constraint")
      ) {
        if (
          options.externalAssetsBaseRevisionId !== undefined &&
          (await this.getSourceGeneration(storefrontId, themeId)) ===
            options.expectedSourceGeneration
        ) {
          throw new Error(
            "CONFLICT_EXTERNAL_ASSETS_CHANGED: The confirmed external assets were changed by another save.",
          );
        }
        throw new Error(
          "CONFLICT_SOURCE_GENERATION_MISMATCH: Theme source was modified concurrently. Refresh files to continue.",
        );
      }
      throw error;
    }

    const db = await getDb();
    const [created] = await db
      .select()
      .from(storefrontThemeRevisions)
      .where(eq(storefrontThemeRevisions.id, revisionId))
      .limit(1);

    if (!created) {
      throw new Error(
        "REVISION_FAILED: Revision not found after atomic batch.",
      );
    }

    return {
      id: created.id,
      storefrontId: created.storefrontId,
      themeId: created.themeId,
      revisionNumber: created.revisionNumber,
      sourceGeneration: created.sourceGeneration,
      message: created.message,
      source: created.source as "manual" | "ai" | "publish" | "rollback",
      sourceManifest: (created.sourceManifest ??
        null) as StorefrontThemeRevisionDTO["sourceManifest"],
      sourceIndex: (created.sourceIndex ??
        null) as StorefrontThemeRevisionDTO["sourceIndex"],
      snapshot: (created.snapshot ?? []) as Array<{
        path: string;
        content: string;
        mimeType: string;
        isEntry: boolean;
      }>,
      createdBy: created.createdBy,
      createdAt: created.createdAt,
    };
  },

  async getSourceGeneration(
    storefrontId: string,
    themeId: string,
  ): Promise<number | null> {
    const db = await getDb();
    const [theme] = await db
      .select({ sourceGeneration: storefrontThemes.sourceGeneration })
      .from(storefrontThemes)
      .where(
        and(
          eq(storefrontThemes.id, themeId),
          eq(storefrontThemes.storefrontId, storefrontId),
          isNull(storefrontThemes.deletedAt),
        ),
      )
      .limit(1);

    return theme?.sourceGeneration ?? null;
  },

  /**
   * The source files and the generation they belong to, read together.
   *
   * `listFiles` and `getSourceGeneration` are separate reads: two of them can
   * straddle one commit, so files from one generation can be judged under
   * another's number, even though each write changes files and generation
   * together. Here both are one D1 batch, which runs as one SQL transaction
   * (https://developers.cloudflare.com/d1/worker-api/d1-database/#batch), so
   * they are one snapshot. The same ownership and deletion conditions as the
   * separate reads apply; null when the Theme is not this storefront's.
   *
   * A guard judges on this and then writes with `expectedSourceGeneration`
   * set to its generation, so the write's own CAS refuses anything that
   * landed since.
   */
  async getSourceSnapshot(
    storefrontId: string,
    themeId: string,
  ): Promise<{
    framework: string | null;
    sourceGeneration: number;
    files: StorefrontThemeFileDTO[];
  } | null> {
    const [themeResult, filesResult] = await env.DATABASE.batch([
      env.DATABASE.prepare(
        `SELECT framework, source_generation AS sourceGeneration
         FROM storefront_themes
         WHERE id = ?1 AND storefront_id = ?2 AND deleted_at IS NULL
         LIMIT 1`,
      ).bind(themeId, storefrontId),
      env.DATABASE.prepare(
        `SELECT f.id, f.storefront_id AS storefrontId, f.theme_id AS themeId,
                f.path, f.content, f.mime_type AS mimeType,
                f.is_entry AS isEntry, f.version,
                f.created_at AS createdAt, f.updated_at AS updatedAt
         FROM storefront_theme_files f
         JOIN storefront_themes t
           ON t.id = f.theme_id
          AND t.storefront_id = f.storefront_id
          AND t.deleted_at IS NULL
         WHERE f.storefront_id = ?1 AND f.theme_id = ?2
           AND f.deleted_at IS NULL AND f.encoding = 'utf8'
         ORDER BY f.path ASC`,
      ).bind(storefrontId, themeId),
    ]);
    const theme = (themeResult?.results ?? [])[0] as
      { framework: string | null; sourceGeneration: number | null } | undefined;
    if (!theme || typeof theme.sourceGeneration !== "number") return null;
    const rows = (filesResult?.results ?? []) as Array<{
      id: string;
      storefrontId: string;
      themeId: string;
      path: string;
      content: string;
      mimeType: string | null;
      isEntry: number | boolean | null;
      version: number | null;
      createdAt: string;
      updatedAt: string;
    }>;
    return {
      framework: theme.framework,
      sourceGeneration: theme.sourceGeneration,
      files: rows.map((row) => ({
        id: row.id,
        storefrontId: row.storefrontId,
        themeId: row.themeId,
        path: row.path,
        content: row.content,
        mimeType: row.mimeType ?? "text/plain",
        isEntry: Boolean(row.isEntry),
        version: row.version ?? 1,
        createdAt: row.createdAt,
        updatedAt: row.updatedAt,
      })),
    };
  },

  /**
   * One source file of the storefront's active Theme, with the Theme and the
   * generation it was read at: `getSourceSnapshot` for a single path, for a
   * reader that starts from the storefront and needs one file (the
   * collections declaration), not the whole workspace.
   *
   * One D1 batch, so the three are one snapshot; a write judged on the file
   * then guards on `sourceGeneration` and is refused by anything that landed
   * since. UTF-8 only: `content` is null when the Theme has no such file, or
   * has a binary one there. Null when the storefront has no active Theme of
   * its own that is not deleted.
   */
  async getActiveThemeSourceFile(
    storefrontId: string,
    path: string,
  ): Promise<{
    themeId: string;
    sourceGeneration: number;
    content: string | null;
  } | null> {
    const [themeResult, fileResult] = await env.DATABASE.batch([
      env.DATABASE.prepare(
        `SELECT th.id AS themeId, th.source_generation AS sourceGeneration
         FROM storefronts s
         JOIN storefront_themes th
           ON th.id = s.active_theme_id
          AND th.storefront_id = s.id
          AND th.deleted_at IS NULL
         WHERE s.id = ?1 AND s.deleted_at IS NULL
         LIMIT 1`,
      ).bind(storefrontId),
      env.DATABASE.prepare(
        `SELECT f.content AS content
         FROM storefronts s
         JOIN storefront_themes th
           ON th.id = s.active_theme_id
          AND th.storefront_id = s.id
          AND th.deleted_at IS NULL
         JOIN storefront_theme_files f
           ON f.theme_id = th.id
          AND f.storefront_id = s.id
          AND f.path = ?2
          AND f.deleted_at IS NULL AND f.encoding = 'utf8'
         WHERE s.id = ?1 AND s.deleted_at IS NULL
         LIMIT 1`,
      ).bind(storefrontId, path),
    ]);
    const theme = (themeResult?.results ?? [])[0] as
      { themeId: string; sourceGeneration: number | null } | undefined;
    if (!theme || typeof theme.sourceGeneration !== "number") return null;
    const file = (fileResult?.results ?? [])[0] as
      { content: string | null } | undefined;
    return {
      themeId: theme.themeId,
      sourceGeneration: theme.sourceGeneration,
      content: typeof file?.content === "string" ? file.content : null,
    };
  },

  /**
   * The route files of the storefront's active Theme, and the paths among
   * them the live release was built from: what the dashboard's Pages list is
   * read from. Only the folders and the config file the route tables read
   * (`THEME_FRAMEWORK_ROUTES`), and the collections declaration, not the
   * workspace. A release's revision
   * recorded before source manifests keeps its paths in `snapshot`. Null when
   * the storefront has no active Theme of its own that is not deleted.
   */
  async getActiveThemeRouteSources(
    storefrontId: string,
  ): Promise<ActiveThemeRouteSources | null> {
    const [themeResult, filesResult, publishedResult] =
      await env.DATABASE.batch([
        env.DATABASE.prepare(
          `SELECT th.id AS themeId, th.framework AS framework
           FROM storefronts s
           JOIN storefront_themes th
             ON th.id = s.active_theme_id
            AND th.storefront_id = s.id
            AND th.deleted_at IS NULL
           WHERE s.id = ?1 AND s.deleted_at IS NULL
           LIMIT 1`,
        ).bind(storefrontId),
        env.DATABASE.prepare(
          `SELECT f.path AS path, f.content AS content,
                  f.created_at AS createdAt, f.updated_at AS updatedAt
           FROM storefronts s
           JOIN storefront_theme_files f
             ON f.theme_id = s.active_theme_id
            AND f.storefront_id = s.id
            AND f.deleted_at IS NULL AND f.encoding = 'utf8'
           WHERE s.id = ?1 AND s.deleted_at IS NULL
             AND (f.path LIKE 'src/routes/%' OR f.path LIKE 'src/pages/%'
                  OR f.path = 'tsr.config.json' OR f.path = ?2)
           ORDER BY f.path ASC`,
        ).bind(storefrontId, COLLECTIONS_DECLARATION_PATH),
        env.DATABASE.prepare(
          `SELECT json_extract(file.value, '$.path') AS path
           FROM storefronts s
           JOIN storefront_releases r
             ON r.id = s.active_release_id
            AND r.storefront_id = s.id
            AND r.theme_id = s.active_theme_id
           JOIN storefront_theme_revisions rev ON rev.id = r.source_revision_id
           JOIN json_each(
             COALESCE(json_extract(rev.source_manifest, '$.files'), rev.snapshot)
           ) AS file
           WHERE s.id = ?1 AND s.deleted_at IS NULL
             AND (json_extract(file.value, '$.path') LIKE 'src/routes/%'
                  OR json_extract(file.value, '$.path') LIKE 'src/pages/%')`,
        ).bind(storefrontId),
      ]);
    const theme = (themeResult?.results ?? [])[0] as
      { themeId: string; framework: string | null } | undefined;
    if (!theme) return null;
    return {
      storefrontId,
      themeId: theme.themeId,
      framework: theme.framework,
      files: (filesResult?.results ?? []) as ActiveThemeRouteSources["files"],
      publishedPaths: (
        (publishedResult?.results ?? []) as Array<{ path: string }>
      ).map((row) => row.path),
    };
  },

  /**
   * Returns the complete mutable workspace (UTF-8 source files and binary
   * blob references) paired with its `sourceGeneration` in one D1 `batch()`
   * transaction, while independently checking storefront/theme ownership and
   * non-deleted status.
   */
  async getWorkspaceSnapshotWithGeneration(
    storefrontId: string,
    themeId: string,
  ): Promise<{
    sourceGeneration: number;
    externalAssets?: ThemeSourceRevisionManifest["externalAssets"];
    entries: StorefrontThemeWorkspaceEntryDTO[];
  } | null> {
    const [themeResult, filesResult] = await env.DATABASE.batch([
      env.DATABASE.prepare(
        `SELECT t.source_generation AS sourceGeneration,
                (SELECT json_extract(r.source_manifest, '$.externalAssets')
                 FROM storefront_theme_revisions r
                 WHERE r.storefront_id = t.storefront_id AND r.theme_id = t.id
                   AND r.deleted_at IS NULL
                 ORDER BY r.revision_number DESC LIMIT 1) AS externalAssets
         FROM storefront_themes t
         JOIN storefronts s
           ON s.id = t.storefront_id
          AND s.deleted_at IS NULL
         WHERE t.id = ?1 AND t.storefront_id = ?2 AND t.deleted_at IS NULL
         LIMIT 1`,
      ).bind(themeId, storefrontId),
      env.DATABASE.prepare(
        `SELECT f.id, f.storefront_id AS storefrontId, f.theme_id AS themeId,
                f.path, f.content, f.mime_type AS mimeType,
                f.is_entry AS isEntry, f.version, f.encoding,
                f.blob_digest AS blobDigest, f.size_bytes AS sizeBytes,
                f.last_write_attempt_id AS lastWriteAttemptId,
                f.created_at AS createdAt, f.updated_at AS updatedAt
         FROM storefront_theme_files f
         JOIN storefront_themes t
           ON t.id = f.theme_id
          AND t.storefront_id = f.storefront_id
          AND t.deleted_at IS NULL
         JOIN storefronts s
           ON s.id = t.storefront_id
          AND s.deleted_at IS NULL
         WHERE f.storefront_id = ?1 AND f.theme_id = ?2
           AND f.deleted_at IS NULL
         ORDER BY f.path ASC`,
      ).bind(storefrontId, themeId),
    ]);
    const theme = (themeResult?.results ?? [])[0] as
      { sourceGeneration: number | null; externalAssets?: string | null } | undefined;
    if (!theme || typeof theme.sourceGeneration !== "number") return null;
    const rows = (filesResult?.results ?? []) as Array<
      Parameters<typeof mapWorkspaceRowToDTO>[0]
    >;
    return {
      sourceGeneration: theme.sourceGeneration,
      ...(theme.externalAssets ? { externalAssets: JSON.parse(theme.externalAssets) } : {}),
      entries: rows.map(mapWorkspaceRowToDTO),
    };
  },

  /**
   * Returns only UTF-8 source files (plus any binary paths under routes
   * directories for Host-collision checks) paired with `sourceGeneration` in
   * one D1 `batch()` transaction, avoiding reading unrelated binary metadata
   * rows during live-preview file syncs.
   */
  async getSourceFilesWithGeneration(
    storefrontId: string,
    themeId: string,
  ): Promise<{
    sourceGeneration: number;
    files: StorefrontThemeFileDTO[];
    binaryRoutePaths: string[];
  } | null> {
    const [themeResult, filesResult, binaryRoutesResult] =
      await env.DATABASE.batch([
        env.DATABASE.prepare(
          `SELECT t.source_generation AS sourceGeneration
           FROM storefront_themes t
           JOIN storefronts s
             ON s.id = t.storefront_id
            AND s.deleted_at IS NULL
           WHERE t.id = ?1 AND t.storefront_id = ?2 AND t.deleted_at IS NULL
           LIMIT 1`,
        ).bind(themeId, storefrontId),
        env.DATABASE.prepare(
          `SELECT f.id, f.storefront_id AS storefrontId, f.theme_id AS themeId,
                  f.path, f.content, f.mime_type AS mimeType,
                  f.is_entry AS isEntry, f.version,
                  f.last_write_attempt_id AS lastWriteAttemptId,
                  f.created_at AS createdAt, f.updated_at AS updatedAt
           FROM storefront_theme_files f
           JOIN storefront_themes t
             ON t.id = f.theme_id
            AND t.storefront_id = f.storefront_id
            AND t.deleted_at IS NULL
           JOIN storefronts s
             ON s.id = t.storefront_id
            AND s.deleted_at IS NULL
           WHERE f.storefront_id = ?1 AND f.theme_id = ?2
             AND f.deleted_at IS NULL
             AND f.encoding = 'utf8'
           ORDER BY f.path ASC`,
        ).bind(storefrontId, themeId),
        env.DATABASE.prepare(
          `SELECT f.path
           FROM storefront_theme_files f
           JOIN storefront_themes t
             ON t.id = f.theme_id
            AND t.storefront_id = f.storefront_id
            AND t.deleted_at IS NULL
           JOIN storefronts s
             ON s.id = t.storefront_id
            AND s.deleted_at IS NULL
           WHERE f.storefront_id = ?1 AND f.theme_id = ?2
             AND f.deleted_at IS NULL
             AND f.encoding = 'binary'
             AND (f.path LIKE 'src/routes/%' OR f.path LIKE 'src/pages/%')
           ORDER BY f.path ASC`,
        ).bind(storefrontId, themeId),
      ]);
    const theme = (themeResult?.results ?? [])[0] as
      { sourceGeneration: number | null } | undefined;
    if (!theme || typeof theme.sourceGeneration !== "number") return null;
    const rows = (filesResult?.results ?? []) as Array<{
      id: string;
      storefrontId: string;
      themeId: string;
      path: string;
      content: string;
      mimeType: string | null;
      isEntry: number | boolean | null;
      version: number | null;
      lastWriteAttemptId?: string | null;
      createdAt: string;
      updatedAt: string;
    }>;
    const binaryRoutes = (binaryRoutesResult?.results ?? []) as Array<{
      path: string;
    }>;
    return {
      sourceGeneration: theme.sourceGeneration,
      files: rows.map((row) => ({
        id: row.id,
        storefrontId: row.storefrontId,
        themeId: row.themeId,
        path: row.path,
        content: row.content,
        mimeType: row.mimeType ?? "text/plain",
        isEntry: Boolean(row.isEntry),
        version: row.version ?? 1,
        ...(row.lastWriteAttemptId
          ? { lastWriteAttemptId: row.lastWriteAttemptId }
          : {}),
        createdAt: row.createdAt,
        updatedAt: row.updatedAt,
      })),
      binaryRoutePaths: binaryRoutes.map((row) => row.path),
    };
  },

  /**
   * One page of a theme's revision history, with the count the pager needs.
   *
   * Revisions grow without an upper bound — every save, AI edit, publish and
   * rollback appends one — and each row carries a full source snapshot, so an
   * unbounded read grows with both the number of revisions and the size of the
   * theme. The total is read alongside the page rather than inferred from the
   * row count, because a full page is otherwise indistinguishable from the last
   * one.
   */
  async listRevisions(
    storefrontId: string,
    themeId: string,
    options: { limit?: number; offset?: number } = {},
  ): Promise<{
    revisions: StorefrontThemeRevisionDTO[];
    pagination: Pagination;
  }> {
    const limit = Math.min(Math.max(options.limit ?? 50, 1), 100);
    const offset = Math.max(options.offset ?? 0, 0);
    const emptyPage = {
      revisions: [],
      pagination: paginationOf(0, Math.floor(offset / limit) + 1, limit),
    };

    const isOwner = await this.verifyOwnership(storefrontId, themeId);
    if (!isOwner) return emptyPage;

    const db = await getDb();
    const scope = and(
      eq(storefrontThemeRevisions.storefrontId, storefrontId),
      eq(storefrontThemeRevisions.themeId, themeId),
      isNull(storefrontThemeRevisions.deletedAt),
    );

    const [rows, counted] = await Promise.all([
      db
        .select()
        .from(storefrontThemeRevisions)
        .where(scope)
        .orderBy(desc(storefrontThemeRevisions.revisionNumber))
        .limit(limit)
        .offset(offset),
      db.select({ total: count() }).from(storefrontThemeRevisions).where(scope),
    ]);

    return {
      revisions: rows.map(mapRevisionRowToDTO),
      pagination: paginationOf(
        firstOrNull(counted)?.total ?? 0,
        Math.floor(offset / limit) + 1,
        limit,
      ),
    };
  },

  /**
   * Looks up a single revision by its number.
   *
   * Rollback needs exactly one revision. Scanning `listRevisions` for it would
   * pull every revision's full source snapshot into memory to discard all but
   * one, so this narrows the read in SQL instead.
   */
  async findRevisionByNumber(
    storefrontId: string,
    themeId: string,
    revisionNumber: number,
  ): Promise<StorefrontThemeRevisionDTO | null> {
    const isOwner = await this.verifyOwnership(storefrontId, themeId);
    if (!isOwner) return null;

    const db = await getDb();
    const row = firstOrNull(
      await db
        .select()
        .from(storefrontThemeRevisions)
        .where(
          and(
            eq(storefrontThemeRevisions.storefrontId, storefrontId),
            eq(storefrontThemeRevisions.themeId, themeId),
            eq(storefrontThemeRevisions.revisionNumber, revisionNumber),
            isNull(storefrontThemeRevisions.deletedAt),
          ),
        )
        .limit(1),
    );

    return row ? mapRevisionRowToDTO(row) : null;
  },

  /**
   * The route-owned documents a rollback to a revision carries back.
   *
   * A revision saved before its source generation was recorded cannot be
   * placed among the recorded route moves. Rolling back to one is allowed
   * only while no document would be left at a route the revision lacks.
   */
  async planRouteDocumentRollback(
    storefrontId: string,
    themeId: string,
    revision: Readonly<{
      sourceGeneration: number | null;
      paths: readonly string[];
    }>,
  ): Promise<RouteDocumentRollbackPlan> {
    // First, so another storefront's Theme is refused before anything of
    // it is read.
    const framework = await readRecordedFramework(storefrontId, themeId);
    const [documents, moves] = await Promise.all([
      env.DATABASE.prepare(
        `SELECT id, route_path, name FROM storefront_theme_templates
         WHERE theme_id = ?1 AND type = 'page' AND deleted_at IS NULL`,
      )
        .bind(themeId)
        .all<{ id: string; route_path: string | null; name: string }>(),
      revision.sourceGeneration === null
        ? null
        : env.DATABASE.prepare(
            `SELECT from_route_path, to_route_path
             FROM storefront_theme_route_document_moves
             WHERE theme_id = ?1 AND source_generation > ?2
             ORDER BY source_generation DESC, sequence DESC`,
          )
            .bind(themeId, revision.sourceGeneration)
            .all<{ from_route_path: string; to_route_path: string }>(),
    ]);
    return planRouteDocumentRollback({
      documents: documents.results.map((row) => ({
        id: row.id,
        routePath: row.route_path,
        name: row.name,
      })),
      movesSinceRevision:
        moves?.results.map((row) => ({
          fromRoutePath: row.from_route_path,
          toRoutePath: row.to_route_path,
        })) ?? null,
      revisionRoutePaths: routeOwnedPathsOf(framework, revision.paths),
    });
  },

  /**
   * Rollback workspace files to a specific historical revision.
   *
   * Route-owned documents moved since the revision are moved back in the same
   * batch, so each route comes back with its content rather than empty.
   */
  async rollbackToRevision(
    storefrontId: string,
    themeId: string,
    revisionNumber: number,
    options: {
      expectedSourceGeneration: number;
      createdBy?: string;
      sourceManifest?: ThemeSourceRevisionManifest;
      sourceSnapshot?: StorefrontThemeRevisionDTO["snapshot"];
      sourceIndex?: ThemeSourceIndex;
    },
  ): Promise<StorefrontThemeFileDTO[]> {
    const isOwner = await this.verifyOwnership(storefrontId, themeId);
    if (!isOwner) {
      throw new Error("Theme not found or does not belong to storefront");
    }

    const db = await getDb();
    const [rev] = await db
      .select()
      .from(storefrontThemeRevisions)
      .where(
        and(
          eq(storefrontThemeRevisions.storefrontId, storefrontId),
          eq(storefrontThemeRevisions.themeId, themeId),
          eq(storefrontThemeRevisions.revisionNumber, revisionNumber),
          isNull(storefrontThemeRevisions.deletedAt),
        ),
      )
      .limit(1);
    if (!rev) throw new Error(`Revision #${revisionNumber} not found`);

    const snapshot =
      options.sourceSnapshot ??
      ((rev.snapshot ?? []) as StorefrontThemeRevisionDTO["snapshot"]);
    const now = new Date().toISOString();
    const statements = [
      prepareThemeOwnershipGuard(
        storefrontId,
        themeId,
        options.expectedSourceGeneration,
      ),
      env.DATABASE.prepare(
        `
        UPDATE storefront_theme_files
        SET deleted_at = ?1, updated_at = ?1, last_write_attempt_id = NULL
        WHERE storefront_id = ?2 AND theme_id = ?3 AND deleted_at IS NULL
      `,
      ).bind(now, storefrontId, themeId),
    ];

    const routeDocuments = await this.planRouteDocumentRollback(
      storefrontId,
      themeId,
      {
        sourceGeneration: rev.sourceGeneration ?? null,
        paths: snapshot.map((file) => file.path),
      },
    );
    if (!routeDocuments.ok) {
      throw new Error(
        `ROLLBACK_ROUTE_DOCUMENT_CONFLICT: ${routeDocuments.message}`,
      );
    }
    // D3 (M3b) D5: the workspace the rollback leaves is the revision's
    // snapshot, with the route Documents it moves at their new pages.
    const hiddenSource = await prepareAstroHiddenSourceGuard({
      storefrontId,
      themeId,
      framework: await readOwnedThemeFramework(storefrontId, themeId),
      // A Document's final page after the plan's ordered moves, never one
      // hop: `pathMoves` chained (/c → /b, /b → /a) would read /b.
      documentMoves: routeDocuments.documentMoves,
      prospective: async () =>
        snapshot.flatMap((file) =>
          isBlobBackedThemeFile(file)
            ? []
            : [{ path: file.path, content: file.content }],
        ),
    });
    if (hiddenSource) statements.push(hiddenSource.guard);
    // The plan was read outside the batch. Every path it touches must still
    // be held by the documents it found there, so the apply cannot carry a
    // document the preview never showed, or collide with one created since.
    for (const occupant of routeDocuments.expectedOccupants) {
      statements.push(
        env.DATABASE.prepare(
          `SELECT CASE WHEN (
             SELECT group_concat(id) FROM (
               SELECT id FROM storefront_theme_templates
               WHERE theme_id = ?1 AND ${pageDocumentTakesPath(2)}
                 AND deleted_at IS NULL
               ORDER BY id
             )
           ) IS ?3 THEN 1 ELSE json('') END AS ok`,
        ).bind(
          themeId,
          occupant.routePath,
          occupant.templateIds.length > 0
            ? occupant.templateIds.join(",")
            : null,
        ),
      );
    }
    if (rev.sourceGeneration === null) {
      // Nothing recorded says where a document at a route this revision
      // lacks belongs; one created since the plan was read fails the apply.
      statements.push(
        env.DATABASE.prepare(
          `SELECT CASE WHEN NOT EXISTS (
             SELECT 1 FROM storefront_theme_templates
             WHERE theme_id = ?1 AND route_path IS NOT NULL
               AND deleted_at IS NULL
               AND route_path NOT IN (SELECT value FROM json_each(?2))
           ) THEN 1 ELSE json('') END AS ok`,
        ).bind(
          themeId,
          JSON.stringify([
            ...routeOwnedPathsOf(
              await readRecordedFramework(storefrontId, themeId),
              snapshot.map((file) => file.path),
            ),
          ]),
        ),
      );
    }
    routeDocuments.pathMoves.forEach((move, sequence) => {
      statements.push(
        ...prepareRouteDocumentMove({
          themeId,
          fromRoutePath: move.fromRoutePath,
          toRoutePath: move.toRoutePath,
          sourceGeneration: options.expectedSourceGeneration + 1,
          sequence,
          now,
        }),
      );
    });

    const rollbackRows: PackedThemeFileRow[] = snapshot.map((file) => {
      if (isBinaryThemeFile(file) || isUtf8BlobThemeFile(file)) {
        return {
          id: crypto.randomUUID(),
          path: file.path,
          content: "",
          mimeType: file.mimeType,
          isEntry: file.isEntry ? 1 : 0,
          version: 1,
          encoding: file.encoding,
          blobDigest: file.blobDigest,
          sizeBytes: file.sizeBytes,
        };
      }
      return {
        id: crypto.randomUUID(),
        path: file.path,
        content: file.content,
        mimeType: file.mimeType,
        isEntry: file.isEntry ? 1 : 0,
        version: 1,
        encoding: "utf8",
        blobDigest: null,
        sizeBytes: null,
      };
    });
    statements.push(
      ...packThemeFileUpserts(storefrontId, themeId, now, rollbackRows, false),
    );

    statements.push(
      prepareRevisionInsert({
        storefrontId,
        themeId,
        revisionId: crypto.randomUUID(),
        message: `Rollback to revision #${revisionNumber}`,
        source: "rollback",
        createdBy: options?.createdBy,
        now,
        sourceGeneration: options.expectedSourceGeneration + 1,
        sourceManifest: options?.sourceManifest,
        sourceIndex: options?.sourceIndex,
      }),
    );

    statements.push(
      prepareIncrementThemeSourceGeneration(
        storefrontId,
        themeId,
        now,
        options.sourceIndex,
      ),
    );

    try {
      await env.DATABASE.batch(statements);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (
        message.includes("malformed JSON") ||
        message.includes("constraint")
      ) {
        if (
          hiddenSource &&
          (await this.getSourceGeneration(storefrontId, themeId)) ===
            options.expectedSourceGeneration &&
          (await hiddenDraftChangedSince(themeId, hiddenSource))
        ) {
          throw hiddenDraftChangedError();
        }
        if (
          (routeDocuments.pathMoves.length > 0 ||
            rev.sourceGeneration === null) &&
          (await this.getSourceGeneration(storefrontId, themeId)) ===
            options.expectedSourceGeneration
        ) {
          throw new Error(
            "ROLLBACK_ROUTE_DOCUMENT_CONFLICT: A page's content document changed while rolling back. Try again.",
          );
        }
        throw new Error(
          options?.expectedSourceGeneration !== undefined
            ? "CONFLICT_SOURCE_GENERATION_MISMATCH: Theme files changed concurrently before rollback."
            : "CONFLICT_OWNERSHIP_MISMATCH: Theme not found or was modified.",
        );
      }
      throw error;
    }

    return this.listFiles(storefrontId, themeId);
  },

  /**
   * Get the latest published revision for a theme.
   */
  async getLatestPublishedRevision(
    storefrontId: string,
    themeId: string,
  ): Promise<StorefrontThemeRevisionDTO | null> {
    const isOwner = await this.verifyOwnership(storefrontId, themeId);
    if (!isOwner) return null;

    const db = await getDb();
    const [row] = await db
      .select({ revision: storefrontThemeRevisions })
      .from(storefrontThemes)
      .innerJoin(
        storefrontThemeRevisions,
        eq(
          storefrontThemes.publishedSourceRevisionId,
          storefrontThemeRevisions.id,
        ),
      )
      .where(
        and(
          eq(storefrontThemes.id, themeId),
          eq(storefrontThemes.storefrontId, storefrontId),
          isNull(storefrontThemes.deletedAt),
          isNull(storefrontThemeRevisions.deletedAt),
        ),
      )
      .limit(1);

    if (!row?.revision) return null;
    const revision = row.revision;
    return {
      id: revision.id,
      storefrontId: revision.storefrontId,
      themeId: revision.themeId,
      revisionNumber: revision.revisionNumber,
      sourceGeneration: revision.sourceGeneration,
      message: revision.message,
      source: revision.source as "manual" | "ai" | "publish" | "rollback",
      sourceManifest: (revision.sourceManifest ??
        null) as StorefrontThemeRevisionDTO["sourceManifest"],
      snapshot: (revision.snapshot ??
        []) as StorefrontThemeRevisionDTO["snapshot"],
      createdBy: revision.createdBy,
      createdAt: revision.createdAt,
    };
  },
};
