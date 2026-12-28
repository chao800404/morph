import { z } from "zod";

const ordinaryPath = /^[a-zA-Z0-9_.$()\[\]\/-]+$/;

// TanStack Router uses {-$lang} for optional segments and {$id} for
// parameters with a prefix or suffix. Validate only these tokens, without
// changing the stored path or accepting arbitrary braces in other files.
function validPathCharacters(path: string): boolean {
  if (ordinaryPath.test(path)) return true;
  // Keep paired names such as navbar&footer in source directories.
  // Do not admit query delimiters in public URLs or arbitrary shell syntax.
  if (path.startsWith("src/") && path.endsWith(".astro")) {
    return ordinaryPath.test(path.replace(/([A-Za-z0-9_-])&(?=[A-Za-z0-9_-]+\/)/g, "$1"));
  }
  if (!path.startsWith("src/routes/") || !/\.[jt]sx?$/.test(path)) return false;
  return ordinaryPath.test(path.replace(/\{-?\$[A-Za-z_][A-Za-z0-9_]*\}/g, "param"));
}

export const safeThemeFilePathSchema = z
  .string()
  .trim()
  .min(1, "File path cannot be empty")
  .max(255, "File path cannot exceed 255 characters")
  .refine(
    (p) => !p.startsWith("/") && !p.startsWith("\\"),
    "File path must be relative (cannot start with a slash)",
  )
  .refine(
    (p) => !p.includes("//"),
    "Theme file path cannot contain empty path segments",
  )
  .refine(
    (p) => !p.split("/").some((segment) => segment === ".." || segment === "."),
    "File path cannot contain directory traversal (.. or .)",
  )
  .refine((p) => !p.includes("\0"), "File path cannot contain null bytes")
  .refine(
    (p) =>
      !p
        .replace(/\\/g, "/")
        .split("/")
        .some((segment) => segment.toLowerCase() === "node_modules"),
    "Theme file path cannot contain node_modules",
  )
  .refine(
    validPathCharacters,
    "File path contains invalid characters (allowed: alphanumeric, _, -, ., $, (), [], /)",
  );

/**
 * A path source is written to as text.
 *
 * `public/` holds files served as they are — images and fonts — which are
 * uploaded as bytes and checked against `theme-public-files`. Written as text
 * they would be stored re-encoded, and served broken with nothing refusing
 * them. The prefix is spelled here rather than imported: that module builds
 * on `safeThemeFilePathSchema` above.
 */
const PAGES_PUBLIC_TEXT_CONFIG_PATHS = new Set([
  "public/_headers",
  "public/_redirects",
  "public/_routes.json",
]);

export const themeTextFilePathSchema = safeThemeFilePathSchema.refine(
  (p) => !p.startsWith("public/") || PAGES_PUBLIC_TEXT_CONFIG_PATHS.has(p),
  "Files in public/ are uploaded, not written as text",
);

function requireWritePrecondition(
  value: {
    expectedFileId?: string;
    expectedVersion?: number;
    expectMissing?: boolean;
  },
  ctx: z.RefinementCtx,
) {
  const hasExisting =
    value.expectedFileId !== undefined || value.expectedVersion !== undefined;

  if (value.expectMissing && hasExisting) {
    ctx.addIssue({
      code: "custom",
      message:
        "expectMissing cannot be combined with expectedFileId/expectedVersion",
    });
    return;
  }

  if (!value.expectMissing) {
    if (!value.expectedFileId || value.expectedVersion === undefined) {
      ctx.addIssue({
        code: "custom",
        message:
          "Existing file writes require expectedFileId and expectedVersion; new files require expectMissing=true",
      });
    }
  }
}

export const listThemeFilesInputSchema = z.object({
  storefrontId: z.string().min(1),
  themeId: z.string().min(1),
});

/** Read-only source/document compatibility audit for manifest migration. */
export const auditThemeContentInputSchema = listThemeFilesInputSchema;

/** Server-owned preview/apply entry points for legacy manifest migration. */
export const previewThemeManifestMigrationInputSchema =
  listThemeFilesInputSchema;
export const applyThemeManifestMigrationInputSchema = listThemeFilesInputSchema;

export const getThemeFileInputSchema = z.object({
  storefrontId: z.string().min(1),
  themeId: z.string().min(1),
  path: safeThemeFilePathSchema,
});

export const codeDefaultWriteProofSchema = z.object({
  componentPath: themeTextFilePathSchema.optional(),
  componentName: z.string().trim().min(1).max(200).optional(),
  fieldKey: z.string().trim().min(1).max(100),
  expectedCurrentDefault: z.string(),
  value: z.string(),
});

export type CodeDefaultWriteProof = z.infer<typeof codeDefaultWriteProofSchema>;

const elementKeySchema = z.string().trim().min(1).max(200);

/** See `DesignElementOperation`; the server recomputes it, never trusts it. */
const designElementEditSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("remove-element"), targetKey: elementKeySchema }),
  z.object({
    kind: z.literal("swap-siblings"),
    firstKey: elementKeySchema,
    secondKey: elementKeySchema,
  }),
]);

export const designElementOperationSchema = z.union([
  designElementEditSchema,
  // The undo of an edit: the sent content is the text the edit was made on.
  z.object({ kind: z.literal("undo"), edit: designElementEditSchema }),
]);

/**
 * What a single-file save says it is. `restore-starter-file` declares the
 * editor's restore command: the server resolves the current Starter's file
 * for `path` itself and writes that, never `content`, as a create only
 * (`saveStorefrontThemeFile`).
 */
const SAVE_THEME_FILE_OPERATIONS = [
  "save",
  "code-default",
  "design-element",
  "design-structure",
  "restore-starter-file",
] as const;
type SaveThemeFileOperation = (typeof SAVE_THEME_FILE_OPERATIONS)[number];

function requireDesignElementOperationPairing(
  value: {
    operation?: SaveThemeFileOperation;
    designElement?: unknown;
    expectMissing?: boolean;
    expectedFileId?: string;
    expectedVersion?: number;
  },
  ctx: z.RefinementCtx,
) {
  const isDesignElement = value.operation === "design-element";
  if (isDesignElement !== (value.designElement !== undefined)) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: isDesignElement ? ["designElement"] : ["operation"],
      message:
        "operation 'design-element' and a designElement operation go together",
    });
  }
  if (
    isDesignElement &&
    (value.expectMissing ||
      !value.expectedFileId ||
      value.expectedVersion === undefined)
  ) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["expectedFileId"],
      message: "a design-element operation edits an existing file",
    });
  }
}

export function requireCodeDefaultOperationPairing(
  value: {
    path?: string;
    operation?: SaveThemeFileOperation;
    codeDefault?: {
      componentPath?: string;
    };
    expectMissing?: boolean;
  },
  ctx: z.RefinementCtx,
) {
  const isCodeDefaultOperation = value.operation === "code-default";
  const hasCodeDefaultProof = value.codeDefault !== undefined;

  if (isCodeDefaultOperation && !hasCodeDefaultProof) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["codeDefault"],
      message: "operation 'code-default' requires a codeDefault proof",
    });
  }

  if (!isCodeDefaultOperation && hasCodeDefaultProof) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["operation"],
      message:
        "codeDefault proof is only allowed when operation is 'code-default'",
    });
  }

  if (isCodeDefaultOperation && value.expectMissing) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["expectMissing"],
      message: "code-default operation requires an existing component file",
    });
  }

  if (
    isCodeDefaultOperation &&
    value.codeDefault?.componentPath !== undefined &&
    value.path !== undefined &&
    value.codeDefault.componentPath !== value.path
  ) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["codeDefault", "componentPath"],
      message: "codeDefault.componentPath must match path",
    });
  }
}

export const saveThemeFileInputSchema = z
  .object({
    storefrontId: z.string().min(1),
    themeId: z.string().min(1),
    path: themeTextFilePathSchema,
    content: z.string(),
    mimeType: z.string().optional(),
    expectedFileId: z.string().uuid().optional(),
    expectedVersion: z.number().int().min(1).optional(),
    expectMissing: z.boolean().optional().default(false),
    expectedSourceGeneration: z.number().int().min(1),
    writeAttemptId: z.string().uuid().optional(),
    createRevision: z.boolean().optional().default(false),
    revisionMessage: z.string().max(200).optional(),
    operation: z.enum(SAVE_THEME_FILE_OPERATIONS).optional(),
    codeDefault: codeDefaultWriteProofSchema.optional(),
    designElement: designElementOperationSchema.optional(),
  })
  .superRefine(requireWritePrecondition)
  .superRefine(requireCodeDefaultOperationPairing)
  .superRefine(requireDesignElementOperationPairing);

const batchFileSchema = z
  .object({
    path: themeTextFilePathSchema,
    content: z.string(),
    mimeType: z.string().optional(),
    expectedFileId: z.string().uuid().optional(),
    expectedVersion: z.number().int().min(1).optional(),
    expectMissing: z.boolean().optional().default(false),
  })
  .superRefine(requireWritePrecondition);

export const saveThemeFilesBatchInputSchema = z
  .object({
    storefrontId: z.string().min(1),
    themeId: z.string().min(1),
    files: z.array(batchFileSchema),
    /**
     * Paths to remove once the writes land.
     *
     * A move is a write at the new path and a removal at the old one, and both
     * have to be one transaction: a batch that wrote without removing would
     * duplicate every moved file, and one that removed without writing would
     * lose it.
     */
    deletions: z
      .array(
        z.object({
          path: safeThemeFilePathSchema,
          expectedFileId: z.string().uuid(),
          expectedVersion: z.number().int().min(1),
        }),
      )
      .optional(),
    /** Route-file moves whose route-owned content binding must move with them. */
    routePathMoves: z
      .array(
        z.object({
          fromSourcePath: safeThemeFilePathSchema,
          toSourcePath: safeThemeFilePathSchema,
        }),
      )
      .max(50)
      .optional(),
    /**
     * Binary files placed at new paths, named by their source row. A move is
     * one of these plus the source in `deletions`. The server reads the
     * digest from the source; a client never sends one.
     */
    binaryCopies: z
      .array(
        z.object({
          from: safeThemeFilePathSchema,
          to: safeThemeFilePathSchema,
          expectedFileId: z.string().uuid(),
          expectedVersion: z.number().int().min(1),
        }),
      )
      .max(200)
      .optional(),
    /**
     * Copies whose URL references in Theme source follow them. The server
     * plans the rewrite itself from the saved files and writes it only if it
     * matches `expected`, what the author reviewed; the rewritten content is
     * never taken from the client.
     */
    publicUrlRewrite: z
      .object({
        moves: z
          .array(
            z.object({
              from: safeThemeFilePathSchema,
              to: safeThemeFilePathSchema,
            }),
          )
          .min(1)
          .max(200),
        expected: z.object({
          paths: z.array(safeThemeFilePathSchema).max(1000),
          rewriteCount: z.number().int().min(0),
          unresolvedCount: z.number().int().min(0),
        }),
        acknowledgeUnresolved: z.boolean().optional().default(false),
      })
      .optional(),
    expectedSourceGeneration: z.number().int().min(1),
    createRevision: z.boolean().optional().default(false),
    revisionMessage: z.string().max(200).optional(),
    /**
     * A Design section structure write (add, detach, remove with its page
     * copy): judged by the structure guard on one snapshot before it is
     * written. Selects the check; grants nothing.
     */
    operation: z.literal("design-structure").optional(),
  })
  .refine(
    (input) =>
      input.files.length > 0 ||
      (input.deletions?.length ?? 0) > 0 ||
      (input.binaryCopies?.length ?? 0) > 0,
    { message: "Batch must contain at least one file, copy or deletion" },
  );

export const createThemePageInputSchema = z.object({
  storefrontId: z.string().min(1),
  themeId: z.string().min(1),
  /** The address the author typed, not a file path. */
  routePath: z.string().min(1).max(512),
  /**
   * The source the editor believes it is adding to.
   *
   * Required, because reading the current generation here instead would make
   * every add succeed against whatever the theme had become — including a
   * change the author never saw — and the editor would then be told it is up
   * to date with source it is not holding.
   */
  expectedSourceGeneration: z.number().int().min(1),
  /**
   * This add's receipt, stored on the row it creates. If the response is
   * lost, the editor takes the page as its own only when the row carries it.
   */
  writeAttemptId: z.string().uuid().optional(),
  /**
   * When the editor already has a warm Full Start preview up: `"separate"`
   * says it will ask for the route delta itself once this has answered
   * (`syncAddedPagePreview`), so the add answers as soon as the page is
   * committed. `true` is the earlier form, where the add pushes the delta
   * before it answers; an editor loaded before the change still sends it.
   */
  warmPreviewSync: z.union([z.boolean(), z.literal("separate")]).optional(),
});

/**
 * The preview of a page an add has already committed, asked for apart from
 * the add. Nothing here writes the Theme.
 */
export const syncAddedPagePreviewInputSchema = z.object({
  storefrontId: z.string().min(1),
  themeId: z.string().min(1),
  /** The file the add wrote, and the address it answers on. */
  sourcePath: safeThemeFilePathSchema,
  routePath: z.string().min(1).max(512),
  /**
   * The generation the add produced. A Theme at any other generation is not
   * the one this page was added to, and is answered as superseded.
   */
  sourceGeneration: z.number().int().min(1),
  /**
   * Which add, and which attempt at its preview, this is asked for. Both
   * come back in the answer: the editor takes an answer only for the add and
   * attempt it still owes.
   */
  opId: z.string().uuid(),
  attempt: z.number().int().min(1),
});

export const deleteThemePageInputSchema = z.object({
  storefrontId: z.string().min(1),
  themeId: z.string().min(1),
  sourcePath: safeThemeFilePathSchema,
  expectedFileId: z.string().uuid(),
  expectedVersion: z.number().int().min(1),
  /** The source the editor believes it is removing from. */
  expectedSourceGeneration: z.number().int().min(1),
});

export const deleteThemeFileInputSchema = z.object({
  storefrontId: z.string().min(1),
  themeId: z.string().min(1),
  path: safeThemeFilePathSchema,
  expectedFileId: z.string().uuid(),
  expectedVersion: z.number().int().min(1),
  expectedSourceGeneration: z.number().int().min(1),
});

/** A library asset copied into public/ as a new file; the server reads its bytes. */
export const copyAssetToThemePublicInputSchema = z.object({
  storefrontId: z.string().min(1),
  themeId: z.string().min(1),
  assetId: z.string().uuid(),
  path: safeThemeFilePathSchema,
  expectedSourceGeneration: z.number().int().min(1),
});

export const initStarterThemeFilesInputSchema = z.object({
  storefrontId: z.string().min(1),
  themeId: z.string().min(1),
});

export const previewStarterThemeWorkspaceInputSchema =
  initStarterThemeFilesInputSchema;

export const applyStarterThemeWorkspaceInputSchema = z.object({
  storefrontId: z.string().min(1),
  themeId: z.string().min(1),
  expectedSourceGeneration: z.number().int().min(1),
});

export const listThemeRevisionsInputSchema = z.object({
  storefrontId: z.string().min(1),
  themeId: z.string().min(1),
  limit: z.number().int().min(1).max(100).optional(),
  offset: z.number().int().min(0).optional(),
});

export const createThemeRevisionInputSchema = z.object({
  storefrontId: z.string().min(1),
  themeId: z.string().min(1),
  expectedSourceGeneration: z.number().int().min(1),
  message: z.string().trim().max(200).optional(),
  source: z
    .enum(["manual", "publish", "ai", "rollback"])
    .optional()
    .default("manual"),
});

export const previewThemeRollbackInputSchema = z.object({
  storefrontId: z.string().min(1),
  themeId: z.string().min(1),
  revisionNumber: z.number().int().min(1),
});

export const rollbackThemeRevisionInputSchema = z.object({
  storefrontId: z.string().min(1),
  themeId: z.string().min(1),
  revisionNumber: z.number().int().min(1),
  expectedSourceGeneration: z.number().int().min(1),
});
