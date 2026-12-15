import { ThemeSyncApiRefusal, type ThemeSyncClient } from "./sync-client";
import type { ThemeSyncListedBinary } from "./sync-protocol";
import { THEME_BINARY_COMMIT_MAX_FILES } from "../../theme-binary-bulk-protocol";

/**
 * Local sync's one-way upload of the `public/` folder's files.
 *
 * Text sync is a three-way comparison with a base; these files have no text
 * to compare and Morph's copy is the one the workspace keeps, so the rule is
 * simpler and narrower: a local file whose SHA-256 differs from the one
 * Morph lists for its path (or that Morph does not list) is uploaded. Files
 * only Morph holds are neither downloaded nor deleted, and nothing is kept in
 * the sync state: the digests Morph lists are the record, which is also what
 * makes a rerun after any failure upload only what is still missing.
 *
 * An upload is two steps, as the server's route is (`theme-binary-bulk.ts`):
 * the bytes of each file Morph does not hold yet, then one commit naming the
 * whole set against the generation the plan was made at. Morph checks every
 * file again at the commit and refuses the set if any one fails; a refusal
 * leaves nothing written.
 */

export type LocalBinaryEntry = Readonly<{ digest: string; sizeBytes: number }>;

export type PublicBinaryUpload = Readonly<{
  path: string;
  digest: string;
  sizeBytes: number;
  /** The row it replaces, or null for a file Morph does not have. */
  expect: Readonly<{ id: string; version: number }> | null;
}>;

export type PublicBinaryPlan = Readonly<{
  uploads: PublicBinaryUpload[];
  unchanged: number;
}>;

/** The local files and the digests Morph lists, as what must go up. */
export function planPublicBinaries(
  local: ReadonlyMap<string, LocalBinaryEntry>,
  remote: readonly ThemeSyncListedBinary[],
): PublicBinaryPlan {
  const remoteByPath = new Map(remote.map((file) => [file.path, file]));
  const uploads: PublicBinaryUpload[] = [];
  let unchanged = 0;
  for (const [path, entry] of [...local].sort(([a], [b]) => a.localeCompare(b))) {
    const held = remoteByPath.get(path);
    if (held && held.digest === entry.digest) {
      unchanged += 1;
      continue;
    }
    uploads.push({
      path,
      digest: entry.digest,
      sizeBytes: entry.sizeBytes,
      expect: held ? { id: held.id, version: held.version } : null,
    });
  }
  return { uploads, unchanged };
}

export async function syncBytesHash(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", bytes as BufferSource);
  return Array.from(new Uint8Array(digest), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
}

/** A file's bytes are no longer the ones the plan was made from. */
export class PublicBinaryChangedError extends Error {
  constructor(readonly path: string) {
    super(`${path} changed while it was being uploaded.`);
    this.name = "PublicBinaryChangedError";
  }
}

function chunks<T>(items: readonly T[], size: number): T[][] {
  const out: T[][] = [];
  for (let index = 0; index < items.length; index += size) {
    out.push(items.slice(index, index + size));
  }
  return out;
}

/**
 * Uploads a plan: stages the bytes Morph lacks, then commits every file of
 * the plan in one request. Returns the generation the commit produced.
 *
 * Throws `ThemeSyncApiRefusal` as the API answers (a conflict when the
 * workspace moved since `generation`, `BINARY_REFUSED` when Morph's file
 * contract refuses a file or the set), and `PublicBinaryChangedError` when a
 * local file no longer matches its planned digest. In every case nothing is
 * committed; bytes already staged stay, which a later run skips.
 */
export async function uploadPublicBinaries(args: {
  client: ThemeSyncClient;
  readBinary(path: string): Promise<Uint8Array | null>;
  plan: PublicBinaryPlan;
  generation: number;
}): Promise<{ sourceGeneration: number; uploaded: string[] }> {
  const { client, plan } = args;
  if (plan.uploads.length === 0) {
    return { sourceGeneration: args.generation, uploaded: [] };
  }
  if (plan.uploads.length > THEME_BINARY_COMMIT_MAX_FILES) {
    throw new ThemeSyncApiRefusal(
      422,
      "BINARY_REFUSED",
      `${plan.uploads.length} files is more than one commit carries (${THEME_BINARY_COMMIT_MAX_FILES}), and a Theme holds far fewer.`,
    );
  }

  const digests = [...new Set(plan.uploads.map((upload) => upload.digest))];
  const missing = new Set<string>();
  for (const batch of chunks(digests, THEME_BINARY_COMMIT_MAX_FILES)) {
    for (const digest of await client.missingBinaries(batch)) missing.add(digest);
  }

  // One path per digest: the bytes are stored once however many paths name
  // them. The commit checks every path against them again.
  const toStage = new Map<string, PublicBinaryUpload>();
  for (const upload of plan.uploads) {
    if (missing.has(upload.digest) && !toStage.has(upload.digest)) {
      toStage.set(upload.digest, upload);
    }
  }
  for (const upload of toStage.values()) {
    const bytes = await args.readBinary(upload.path);
    if (!bytes || (await syncBytesHash(bytes)) !== upload.digest) {
      throw new PublicBinaryChangedError(upload.path);
    }
    const staged = await client.stageBinary(upload.path, bytes);
    if (staged.digest !== upload.digest) {
      throw new ThemeSyncApiRefusal(
        502,
        "UNEXPECTED_RESPONSE",
        `Morph stored ${upload.path} under another digest than it was sent as.`,
      );
    }
  }

  const committed = await client.commitBinaries({
    expectedSourceGeneration: args.generation,
    files: plan.uploads.map((upload) => ({
      path: upload.path,
      digest: upload.digest,
      ...(upload.expect
        ? { expectedFileId: upload.expect.id, expectedVersion: upload.expect.version }
        : { expectMissing: true }),
    })),
  });
  return {
    sourceGeneration: committed.sourceGeneration,
    uploaded: plan.uploads.map((upload) => upload.path),
  };
}
