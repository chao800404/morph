import {
  EDITOR_WRITER_HEADER,
  claimsAnotherWriter,
} from "@/lib/auth/editor-writer";
import { z } from "zod";
import { maxBinaryFileBytesForPath } from "@/lib/storefront/theme-public-files";
import {
  themeBinaryCommitRequestSchema,
  themeBinaryMissingRequestSchema,
} from "@/lib/storefront/theme-binary-bulk-protocol";
import type { ThemeSourceStore } from "@/lib/storefront/storage/theme-storage.types";
import {
  commitThemeBinaries,
  findMissingThemeBinaries,
  stageThemeBinary,
  stageThemeTextBlob,
  type ThemeBinaryBulkResult,
} from "@/server/storefront/theme-binary-bulk";
import { IMPORT_MAX_TEXT_BLOB_FILE_BYTES } from "@/lib/storefront/source-import";
import { hasAnyRole } from "@/server/middleware/auth.middleware";

/**
 * The write entry for a binary Theme file: the editor's upload and replace,
 * and the end-to-end run's.
 *
 * Plain HTTP rather than a server function, because the body is the file's
 * bytes as they are — not base64 inside JSON — and because an end-to-end run
 * has no stable way to name a server function.
 *
 * Nothing here decides what may be written. It is the ordinary write: an
 * administrator's session, as `commerceAdminMiddleware` requires, and
 * `saveBinaryFile`, which checks the Theme belongs to the storefront, the
 * path, the format against the bytes, the quota, the Theme's routes, and the
 * source generation and file version.
 *
 * The request names the file in its query and carries the bytes as
 * `application/octet-stream`. That type is not one a cross-site form can
 * send, so a browser asks before sending it from anywhere else.
 *
 * A set of files goes in two steps on the same route, for the same session
 * and the same checks: `?op=stage` puts one file's bytes in the blob store
 * under their digest, and `?op=commit` (a JSON body naming paths and
 * digests) writes the whole set in one batch, one generation check and one
 * bump; `?op=missing` tells which digests still need their bytes. The steps'
 * logic is `theme-binary-bulk.ts`, without a session, for local sync's API,
 * which authorizes with its capability before it calls them.
 */

export type ThemeBinaryUploadUser = Readonly<{ id: string; role?: unknown }>;

export type ThemeBinaryUploadDeps = Readonly<{
  getSessionUser(request: Request): Promise<ThemeBinaryUploadUser | null>;
  saveBinaryFile: ThemeSourceStore["saveBinaryFile"];
  /** The bulk upload's two steps; absent, `?op=` is refused. */
  stageBinaryFile?: ThemeSourceStore["stageBinaryFile"];
  stageTextBlobFile?: ThemeSourceStore["stageTextBlobFile"];
  stageImportBatch?: ThemeSourceStore["stageImportBatch"];
  saveFilesBatch?: ThemeSourceStore["saveFilesBatch"];
  missingBinaryDigests?: ThemeSourceStore["missingBinaryDigests"];
}>;

const bulkResponse = <T>(result: ThemeBinaryBulkResult<T>) =>
  result.ok
    ? json({ success: true, data: result.data }, 200)
    : refuse(result.status, result.error, result.message);

const querySchema = z
  .object({
    storefrontId: z.string().min(1).max(128),
    themeId: z.string().min(1).max(128),
    path: z.string().min(1).max(512),
    expectedSourceGeneration: z.coerce.number().int().min(0),
    expectMissing: z.literal("1").optional(),
    expectedFileId: z.string().min(1).max(128).optional(),
    expectedVersion: z.coerce.number().int().min(1).optional(),
  })
  .refine(
    (query) =>
      Boolean(query.expectMissing) !==
      Boolean(query.expectedFileId && query.expectedVersion !== undefined),
    {
      message:
        "Name either expectMissing=1, or expectedFileId and expectedVersion.",
    },
  );

const json = (body: unknown, status: number) =>
  new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
    },
  });

const refuse = (status: number, error: string, message: string) =>
  json({ success: false, error, message }, status);

class BodyTooLargeError extends Error {}

/** The body's bytes, refusing as soon as they pass `limit`. */
async function readBoundedBody(
  request: Request,
  limit: number,
): Promise<Uint8Array> {
  const declared = request.headers.get("content-length");
  if (declared !== null && Number(declared) > limit) {
    throw new BodyTooLargeError();
  }
  if (!request.body) return new Uint8Array(0);
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > limit) {
      await reader.cancel().catch(() => undefined);
      throw new BodyTooLargeError();
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

const mediaType = (request: Request) =>
  (request.headers.get("content-type") ?? "").split(";")[0]!.trim().toLowerCase();

/** `?op=stage`: the file's bytes as the body, its path in the query. */
async function stageRequest(
  request: Request,
  deps: Pick<ThemeSourceStore, "stageBinaryFile">,
): Promise<Response> {
  if (mediaType(request) !== "application/octet-stream") {
    return refuse(
      415,
      "UNSUPPORTED_MEDIA_TYPE",
      "Send the file's bytes as application/octet-stream.",
    );
  }
  const path = new URL(request.url).searchParams.get("path");
  if (!path || path.length > 512) {
    return refuse(400, "INVALID_INPUT", "Name the file's path.");
  }
  const maxBytes = maxBinaryFileBytesForPath(path);
  let bytes: Uint8Array;
  try {
    bytes = await readBoundedBody(request, maxBytes);
  } catch (error) {
    if (error instanceof BodyTooLargeError) {
      return refuse(
        413,
        "FILE_TOO_LARGE",
        `A file may be at most ${maxBytes} bytes.`,
      );
    }
    throw error;
  }
  const params = new URL(request.url).searchParams;
  const sourceImport = params.get("op") === "stage-import";
  const skipExistenceCheck = params.get("checked") === "1";
  return bulkResponse(
    await stageThemeBinary(deps, {
      path,
      bytes,
      ...(sourceImport ? { sourceImport } : {}),
      ...(skipExistenceCheck ? { skipExistenceCheck } : {}),
    }),
  );
}

/** `?op=stage-text`: one large non-public UTF-8 text file staged in R2. */
async function stageTextRequest(
  request: Request,
  deps: Required<Pick<ThemeSourceStore, "stageTextBlobFile">>,
): Promise<Response> {
  if (mediaType(request) !== "application/octet-stream") {
    return refuse(
      415,
      "UNSUPPORTED_MEDIA_TYPE",
      "Send the file's bytes as application/octet-stream.",
    );
  }
  const path = new URL(request.url).searchParams.get("path");
  if (!path || path.length > 512) {
    return refuse(400, "INVALID_INPUT", "Name the file's path.");
  }
  let bytes: Uint8Array;
  try {
    bytes = await readBoundedBody(request, IMPORT_MAX_TEXT_BLOB_FILE_BYTES);
  } catch (error) {
    if (error instanceof BodyTooLargeError) {
      return refuse(
        413,
        "FILE_TOO_LARGE",
        `A text blob file may be at most ${IMPORT_MAX_TEXT_BLOB_FILE_BYTES} bytes.`,
      );
    }
    throw error;
  }
  const skipExistenceCheck =
    new URL(request.url).searchParams.get("checked") === "1";
  return bulkResponse(
    await stageThemeTextBlob(deps, {
      path,
      bytes,
      ...(skipExistenceCheck ? { skipExistenceCheck } : {}),
    }),
  );
}

const stageBatchBodySchema = z.object({
  storefrontId: z.string().min(1).max(128),
  themeId: z.string().min(1).max(128),
  sessionId: z.string().min(1).max(64),
  batchId: z.string().min(1).max(32),
  expectedSourceGeneration: z.number().int().nonnegative().optional(),
  items: z
    .array(
      z.union([
        z.object({
          kind: z.literal("utf8"),
          path: z.string().min(1).max(512),
          content: z.string(),
        }),
        z.object({
          kind: z.literal("utf8"),
          path: z.string().min(1).max(512),
          digest: z.string().regex(/^[a-f0-9]{64}$/),
        }),
        z.object({
          kind: z.literal("utf8-blob"),
          path: z.string().min(1).max(512),
          bytesBase64: z.string(),
        }),
        z.object({
          kind: z.literal("utf8-blob"),
          path: z.string().min(1).max(512),
          digest: z.string().regex(/^[a-f0-9]{64}$/),
        }),
        z.object({
          kind: z.literal("binary"),
          path: z.string().min(1).max(512),
          bytesBase64: z.string(),
        }),
        z.object({
          kind: z.literal("binary"),
          path: z.string().min(1).max(512),
          digest: z.string().regex(/^[a-f0-9]{64}$/),
        }),
      ]),
    )
    .min(1)
    .max(250),
});

function decodeBase64Bytes(encoded: string): Uint8Array {
  const binary = atob(encoded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

/** `?op=stage-batch`: verifies up to 250 import items and writes 1 R2 receipt. */
async function stageBatchRequest(
  request: Request,
  deps: Required<Pick<ThemeSourceStore, "stageImportBatch">>,
  userId: string,
): Promise<Response> {
  if (mediaType(request) !== "application/json") {
    return refuse(
      415,
      "UNSUPPORTED_MEDIA_TYPE",
      "Send the batch as application/json.",
    );
  }
  let raw: string;
  try {
    raw = new TextDecoder("utf-8", { fatal: true }).decode(
      await readBoundedBody(request, 4.5 * 1024 * 1024),
    );
  } catch (error) {
    if (error instanceof BodyTooLargeError) {
      return refuse(413, "BODY_TOO_LARGE", "A staged batch may be at most 4.5 MiB.");
    }
    return refuse(400, "INVALID_INPUT", "Invalid UTF-8 JSON body.");
  }
  let body: unknown;
  try {
    body = JSON.parse(raw);
  } catch {
    return refuse(400, "INVALID_INPUT", "Invalid JSON body.");
  }
  const parsed = stageBatchBodySchema.safeParse(body);
  if (!parsed.success) {
    return refuse(
      400,
      "INVALID_INPUT",
      parsed.error.issues.map((issue) => issue.message).join(" "),
    );
  }
  try {
    const items = parsed.data.items.map((item) => {
      if ("bytesBase64" in item) {
        const bytes = decodeBase64Bytes(item.bytesBase64);
        return item.kind === "binary"
          ? { kind: "binary" as const, path: item.path, bytes }
          : { kind: "utf8-blob" as const, path: item.path, bytes };
      }
      return item;
    });
    const staged = await deps.stageImportBatch({
      storefrontId: parsed.data.storefrontId,
      themeId: parsed.data.themeId,
      sessionId: parsed.data.sessionId,
      batchId: parsed.data.batchId,
      createdBy: userId,
      ...(parsed.data.expectedSourceGeneration !== undefined
        ? { expectedSourceGeneration: parsed.data.expectedSourceGeneration }
        : {}),
      items,
    });
    return json({ success: true, data: staged }, 200);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (
      message.startsWith("INVALID_INPUT") ||
      message.startsWith("THEME_PUBLIC_FILE_REFUSED") ||
      message.startsWith("THEME_TEXT_BLOB_REFUSED") ||
      message.startsWith("TEXT_BLOB_NOT_STAGED") ||
      message.startsWith("BINARY_NOT_STAGED")
    ) {
      return refuse(422, "STAGE_BATCH_REFUSED", message);
    }
    if (message.startsWith("THEME_NOT_FOUND")) {
      return refuse(404, "THEME_NOT_FOUND", message);
    }
    console.error("Theme staged batch failed:", error);
    return refuse(500, "SAVE_FAILED", "Failed to stage import batch.");
  }
}

/** `?op=missing`: which digests still need their bytes, as JSON. */
async function missingRequest(
  request: Request,
  deps: Pick<ThemeSourceStore, "missingBinaryDigests">,
): Promise<Response> {
  if (mediaType(request) !== "application/json") {
    return refuse(
      415,
      "UNSUPPORTED_MEDIA_TYPE",
      "Send the digests as application/json.",
    );
  }
  const parsed = themeBinaryMissingRequestSchema.safeParse(
    await request.json().catch(() => null),
  );
  if (!parsed.success) {
    return refuse(400, "INVALID_INPUT", "Name between 1 and 6000 digests.");
  }
  return bulkResponse(await findMissingThemeBinaries(deps, parsed.data.digests));
}

/** `?op=commit`: the Theme and the set, as JSON. */
async function commitRequest(
  request: Request,
  deps: Pick<ThemeSourceStore, "saveFilesBatch">,
  userId: string,
): Promise<Response> {
  if (mediaType(request) !== "application/json") {
    return refuse(
      415,
      "UNSUPPORTED_MEDIA_TYPE",
      "Send the set as application/json.",
    );
  }
  const url = new URL(request.url);
  const storefrontId = url.searchParams.get("storefrontId");
  const themeId = url.searchParams.get("themeId");
  if (!storefrontId || !themeId) {
    return refuse(400, "INVALID_INPUT", "Name storefrontId and themeId.");
  }
  const parsed = themeBinaryCommitRequestSchema.safeParse(
    await request.json().catch(() => null),
  );
  if (!parsed.success) {
    return refuse(
      400,
      "INVALID_INPUT",
      parsed.error.issues.map((issue) => issue.message).join(" "),
    );
  }
  return bulkResponse(
    await commitThemeBinaries(
      deps,
      { storefrontId, themeId, createdBy: userId },
      parsed.data,
    ),
  );
}

export async function handleThemeBinaryUpload(
  request: Request,
  deps: ThemeBinaryUploadDeps,
): Promise<Response> {
  let user: ThemeBinaryUploadUser | null;
  try {
    user = await deps.getSessionUser(request);
  } catch {
    user = null;
  }
  if (!user) {
    return refuse(401, "UNAUTHORIZED", "Please sign in to continue");
  }
  // Signed in, but as someone other than the editor that sent this; see
  // editor-writer.ts. Refused before anything is read or written.
  if (claimsAnotherWriter(request.headers.get(EDITOR_WRITER_HEADER), user.id)) {
    return refuse(
      409,
      "ACCOUNT_CHANGED",
      "A different account is signed in than the one this editor belongs to",
    );
  }
  if (!hasAnyRole(user.role, ["admin"])) {
    return refuse(403, "FORBIDDEN", "Administrator access is required");
  }

  const op = new URL(request.url).searchParams.get("op");
  if (op !== null) {
    if ((op === "stage" || op === "stage-import") && deps.stageBinaryFile) {
      return stageRequest(request, { stageBinaryFile: deps.stageBinaryFile });
    }
    if (op === "stage-text" && deps.stageTextBlobFile) {
      return stageTextRequest(request, {
        stageTextBlobFile: deps.stageTextBlobFile,
      });
    }
    if (op === "stage-batch" && deps.stageImportBatch) {
      return stageBatchRequest(
        request,
        { stageImportBatch: deps.stageImportBatch },
        user.id,
      );
    }
    if (op === "missing" && deps.missingBinaryDigests) {
      return missingRequest(request, {
        missingBinaryDigests: deps.missingBinaryDigests,
      });
    }
    if (op === "commit" && deps.saveFilesBatch) {
      return commitRequest(
        request,
        { saveFilesBatch: deps.saveFilesBatch },
        user.id,
      );
    }
    return refuse(400, "INVALID_INPUT", "Unknown op.");
  }

  const contentType = request.headers.get("content-type") ?? "";
  if (
    contentType.split(";")[0]!.trim().toLowerCase() !==
    "application/octet-stream"
  ) {
    return refuse(
      415,
      "UNSUPPORTED_MEDIA_TYPE",
      "Send the file's bytes as application/octet-stream.",
    );
  }

  const url = new URL(request.url);
  const query = querySchema.safeParse(Object.fromEntries(url.searchParams));
  if (!query.success) {
    return refuse(
      400,
      "INVALID_INPUT",
      query.error.issues.map((issue) => issue.message).join(" "),
    );
  }

  const maxBytes = maxBinaryFileBytesForPath(query.data.path);
  let bytes: Uint8Array;
  try {
    bytes = await readBoundedBody(request, maxBytes);
  } catch (error) {
    if (error instanceof BodyTooLargeError) {
      return refuse(
        413,
        "FILE_TOO_LARGE",
        `A file may be at most ${maxBytes} bytes.`,
      );
    }
    throw error;
  }

  const data = query.data;
  try {
    const saved = await deps.saveBinaryFile(
      data.storefrontId,
      data.themeId,
      {
        path: data.path,
        bytes,
        ...(data.expectMissing
          ? { expectMissing: true }
          : {
              expectedFileId: data.expectedFileId,
              expectedVersion: data.expectedVersion,
            }),
      },
      {
        expectedSourceGeneration: data.expectedSourceGeneration,
        createdBy: user.id,
        // src/ as well as public/: storage, builds, both Live Preview
        // transports and Code mode now hold such files
        // (docs/astro-theme-plan.md 5.2.5).
        allowSourceAssets: true,
      },
    );
    return json({ success: true, data: saved }, 200);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (message.startsWith("CONFLICT_")) {
      return refuse(409, message.slice(0, message.indexOf(":")), message);
    }
    if (message.startsWith("THEME_PUBLIC_FILE_REFUSED")) {
      return refuse(422, "THEME_PUBLIC_FILE_REFUSED", message);
    }
    console.error("Theme binary upload failed:", error);
    return refuse(500, "SAVE_FAILED", "Failed to save the file.");
  }
}
