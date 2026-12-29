import { hasPlatformSourceRoute } from "../storefront-path";
import type { StorefrontThemeRevisionDTO } from "@/lib/storefront/dto/storefront-theme-file.dto";
import { calculateThemeSourceSha256 } from "@/lib/storefront/storage/cloudflare-r2-theme-source-blob-store";
import { checkThemePublicBytes } from "@/lib/storefront/theme-public-bytes";
import {
  checkThemeBinaryPath,
  describeThemePublicProblem,
  isThemePublicPath,
  isPagesPublicConfigPath,
  isThemeSourceAssetPath,
  isThemePublicSvgPath,
  THEME_PUBLIC_LIMITS,
  themePublicTextMimeType,
} from "@/lib/storefront/theme-public-files";

/**
 * The `public/` files of the revision a publish is about to activate, checked
 * against the contract as it stands now.
 *
 * Checked on the frozen revision — the one `publishTemplate` has resolved and
 * bound to a succeeded build — never the workspace, so what is judged is what
 * goes live. Both are immutable: the revision's entries do not change, and a
 * blob is addressed by its own digest, which is verified here. So the verdict
 * cannot be overtaken between this check and the activation that follows it.
 *
 * Why again, when every write already checked: the rules move. An SVG stored
 * under one version of `validateSvg` may be refused by the next, and a
 * revision may be published long after it was taken — including the active
 * release's own, which a content-only publish reuses. The build judged the
 * same revision's paths against its routes; this repeats the per-file part,
 * and reads the bytes whose safety is in their content (SVG and data text).
 * Except for MIME overrides, raster and font bytes are not re-read: their signature was checked when
 * they were written and nothing about them is judged by rules that change.
 */

export type PublishPublicFilesDeps = Readonly<{
  getRevision(revisionId: string): Promise<StorefrontThemeRevisionDTO | null>;
  /** The blob's bytes; throws when the store has none. */
  readBlob(digest: string): Promise<Uint8Array>;
  /** Optional lightweight existence check for non-public `utf8-blob` files. */
  hasBlob?: (digest: string) => Promise<boolean>;
}>;

type RevisionPublicEntry = Readonly<{
  mimeType?: string;
  path: string;
  encoding: "binary" | "text" | "utf8-blob";
  digest: string;
  sizeBytes: number;
}>;

function revisionEntriesOf(
  revision: StorefrontThemeRevisionDTO,
): RevisionPublicEntry[] {
  const fromManifest = revision.sourceManifest?.files.map((file) => ({
    path: file.path,
    mimeType: file.mimeType,
    encoding:
      file.encoding === "binary"
        ? ("binary" as const)
        : file.encoding === "utf8-blob"
          ? ("utf8-blob" as const)
          : ("text" as const),
    digest: file.digest,
    sizeBytes: file.sizeBytes,
  }));
  return (
    fromManifest ??
    revision.snapshot.map((file) =>
      file.encoding === "binary"
        ? {
            path: file.path,
            encoding: "binary" as const,
            mimeType: file.mimeType,
            digest: file.blobDigest,
            sizeBytes: file.sizeBytes,
          }
        : file.encoding === "utf8-blob"
          ? {
              path: file.path,
              encoding: "utf8-blob" as const,
              digest: file.blobDigest,
              sizeBytes: file.sizeBytes,
            }
          : {
              path: file.path,
              encoding: "text" as const,
              digest: "",
              sizeBytes: file.content.length,
            },
    )
  );
}

function publicEntriesOf(
  revision: StorefrontThemeRevisionDTO,
): RevisionPublicEntry[] {
  return revisionEntriesOf(revision).filter(
    (entry) =>
      isThemePublicPath(entry.path) ||
      // Binary files kept with the source: their path is re-checked against
      // the contract as it stands; their bytes, raster and font only, are not
      // re-read (see above). Source text under src/ is not this check's.
      (entry.encoding === "binary" && isThemeSourceAssetPath(entry.path)),
  );
}

async function findMissingRevisionTextBlobsForRevision(
  deps: Pick<PublishPublicFilesDeps, "readBlob" | "hasBlob">,
  revision: StorefrontThemeRevisionDTO,
): Promise<string[]> {
  const checked = new Map<string, boolean>();
  const problems: string[] = [];
  for (const entry of revisionEntriesOf(revision)) {
    if (entry.encoding !== "utf8-blob") continue;
    let present = checked.get(entry.digest);
    if (present === undefined) {
      try {
        if (deps.hasBlob) {
          present = await deps.hasBlob(entry.digest);
        } else {
          const bytes = await deps.readBlob(entry.digest);
          present = calculateThemeSourceSha256(bytes) === entry.digest;
        }
      } catch {
        present = false;
      }
      checked.set(entry.digest, present);
    }
    if (!present) {
      problems.push(
        `${entry.path}: Missing or corrupt utf8-blob (${entry.digest}).`,
      );
    }
  }
  return problems;
}

/**
 * Checks that every `utf8-blob` file referenced by a revision still exists in
 * immutable blob storage (checking each unique digest at most once).
 */
export async function findMissingRevisionTextBlobs(
  deps: Pick<PublishPublicFilesDeps, "getRevision" | "readBlob" | "hasBlob">,
  revisionId: string,
): Promise<string[]> {
  const revision = await deps.getRevision(revisionId);
  if (!revision) {
    return [`Source revision ${revisionId} was not found.`];
  }
  return findMissingRevisionTextBlobsForRevision(deps, revision);
}

/** Every problem with the revision's public/ files, one line each. */
export async function findPublishPublicFileProblems(
  deps: PublishPublicFilesDeps,
  revisionId: string,
): Promise<string[]> {
  const revision = await deps.getRevision(revisionId);
  if (!revision) {
    return [`Source revision ${revisionId} was not found.`];
  }
  if (hasPlatformSourceRoute(revision.sourceManifest?.files ?? revision.snapshot)) {
    return ["RESERVED_PLATFORM_PATH: /__morph belongs to Core."];
  }
  const problems: string[] = [];
  for (const entry of publicEntriesOf(revision)) {
    if (entry.encoding === "text" && isPagesPublicConfigPath(entry.path)) continue;
    if (entry.encoding === "text" || entry.encoding === "utf8-blob") {
      problems.push(
        `${entry.path}: Files in public/ are uploaded, not written as text.`,
      );
      continue;
    }
    const pathCheck = checkThemeBinaryPath(entry.path);
    if (!pathCheck.ok) {
      problems.push(
        `${entry.path}: ${describeThemePublicProblem(pathCheck.reason)}`,
      );
      continue;
    }
    const svg = isThemePublicSvgPath(entry.path);
    const override = entry.mimeType && entry.mimeType !== pathCheck.mimeType &&
      /\.(png|jpe?g|gif|webp|avif)$/i.test(entry.path);
    if (!svg && !override && !themePublicTextMimeType(entry.path)) continue;
    // Size first, from the revision: an oversized file is refused unread.
    if (
      entry.sizeBytes >
      (svg ? THEME_PUBLIC_LIMITS.maxSvgBytes : THEME_PUBLIC_LIMITS.maxFileBytes)
    ) {
      problems.push(
        `${entry.path}: ${describeThemePublicProblem(svg ? "svg-too-large" : "file-too-large")}`,
      );
      continue;
    }
    // A blob the store cannot produce, or refuses as corrupt, refuses the
    // publish by name rather than failing it with the store's error.
    let bytes: Uint8Array;
    try {
      bytes = await deps.readBlob(entry.digest);
    } catch (error) {
      problems.push(
        `${entry.path}: The stored bytes could not be read (${error instanceof Error ? error.message : String(error)}).`,
      );
      continue;
    }
    // Checked here too: not every store verifies what it returns.
    if (calculateThemeSourceSha256(bytes) !== entry.digest) {
      problems.push(
        `${entry.path}: The stored bytes do not match the revision's digest.`,
      );
      continue;
    }
    const bytesCheck = checkThemePublicBytes(entry.path, bytes);
    if (bytes.byteLength !== entry.sizeBytes) {
      problems.push(
        `${entry.path}: The stored bytes do not match the revision's size.`,
      );
    }
    if (override && bytesCheck.ok && bytesCheck.mimeType !== entry.mimeType)
      problems.push(entry.path + ": Stored MIME does not match the verified raster.");
    if (!bytesCheck.ok) problems.push(`${entry.path}: ${bytesCheck.message}`);
  }
  return problems;
}

/**
 * `findPublishPublicFileProblems`, as the refusal `publishTemplate` raises
 * before it activates anything.
 */
export async function assertPublishPublicFiles(
  deps: PublishPublicFilesDeps,
  revisionId: string,
): Promise<void> {
  const revision = await deps.getRevision(revisionId);
  const singleRevisionDeps: PublishPublicFilesDeps = {
    ...deps,
    getRevision: async () => revision,
  };
  const problems = await findPublishPublicFileProblems(
    singleRevisionDeps,
    revisionId,
  );
  if (problems.length > 0) {
    throw new Error(`PUBLISH_PUBLIC_FILE_REFUSED: ${problems.join(" ")}`);
  }
  if (revision) {
    const missingTextBlobs = await findMissingRevisionTextBlobsForRevision(
      deps,
      revision,
    );
    if (missingTextBlobs.length > 0) {
      throw new Error(
        `PUBLISH_TEXT_BLOB_MISSING: ${missingTextBlobs.join(" ")}`,
      );
    }
  }
}
