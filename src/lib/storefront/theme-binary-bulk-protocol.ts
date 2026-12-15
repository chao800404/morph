import { z } from "zod";

/**
 * The wire of a bulk upload of `public/` binary files: bytes are staged one
 * file at a time under their SHA-256, then one commit names the whole set.
 * Shared by the admin route (`theme-binary-upload.ts`) and local sync's API
 * (`theme-sync-api.ts`), so both mean the same thing by it.
 *
 * Nothing in a commit is a claim the server trusts but the digest: the bytes
 * under it are read back and checked again.
 */

/**
 * More than a Theme may hold, so a set over `THEME_PUBLIC_LIMITS.maxFiles`
 * reaches the store's own refusal, which says why, instead of a malformed
 * request. Bounds the request, not the Theme.
 */
export const THEME_BINARY_COMMIT_MAX_FILES = 6000;

const SHA256_HEX = /^[a-f0-9]{64}$/;

export const themeBinaryCommitFileSchema = z
  .object({
    path: z.string().min(1).max(512),
    digest: z.string().regex(SHA256_HEX),
    expectedFileId: z.string().min(1).max(128).optional(),
    expectedVersion: z.number().int().min(1).optional(),
    expectMissing: z.boolean().optional(),
  })
  .refine(
    (file) =>
      Boolean(file.expectMissing) !==
      Boolean(file.expectedFileId && file.expectedVersion !== undefined),
    {
      message:
        "Name either expectMissing, or expectedFileId and expectedVersion.",
    },
  );

export const themeBinaryCommitRequestSchema = z.object({
  expectedSourceGeneration: z.number().int().min(0),
  files: z.array(themeBinaryCommitFileSchema).min(1).max(THEME_BINARY_COMMIT_MAX_FILES),
});
export type ThemeBinaryCommitBody = z.infer<typeof themeBinaryCommitRequestSchema>;

export const themeBinaryMissingRequestSchema = z.object({
  digests: z.array(z.string().regex(SHA256_HEX)).min(1).max(THEME_BINARY_COMMIT_MAX_FILES),
});

export const themeBinaryMissingResponseSchema = z.object({
  /** Digests of the ones asked about that have no bytes stored. */
  missing: z.array(z.string()),
});
export type ThemeBinaryMissingResponse = z.infer<
  typeof themeBinaryMissingResponseSchema
>;

export const themeBinaryStagedSchema = z.object({
  path: z.string(),
  digest: z.string().regex(SHA256_HEX),
  sizeBytes: z.number().int().min(0),
  mimeType: z.string(),
  stored: z.boolean(),
});
export type ThemeBinaryStagedResponse = z.infer<typeof themeBinaryStagedSchema>;

export const themeBinaryCommitResponseSchema = z.object({
  sourceGeneration: z.number().int().min(1),
  files: z.array(
    z.object({
      path: z.string(),
      id: z.string(),
      version: z.number().int().min(1),
    }),
  ),
});
export type ThemeBinaryCommitResponse = z.infer<
  typeof themeBinaryCommitResponseSchema
>;
