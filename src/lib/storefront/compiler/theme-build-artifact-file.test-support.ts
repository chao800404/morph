import { readVerifiedThemeBuildArtifact } from "./theme-build-artifact-file";
import type { ThemeBuildOutputFile } from "./theme-build-outputs";
import type {
  ThemeBuildArtifactFile,
  ThemeBuildRunnerFailureResult,
  ThemeBuildRunnerResult,
  ThemeBuildRunnerSuccessResult,
} from "./theme-build-runner.types";

/** A build's file with its bytes read: text for a text type, bytes otherwise. */
export type HeldThemeBuildArtifact = {
  path: string;
  mimeType: string;
  content: string | Uint8Array;
  sizeBytes: number;
};

export type HeldThemeBuildRunnerResult =
  | ThemeBuildRunnerFailureResult
  | (Omit<ThemeBuildRunnerSuccessResult, "artifacts"> & {
      artifacts: HeldThemeBuildArtifact[];
    });

const isText = (mime: string): boolean =>
  mime.startsWith("text/") ||
  mime === "application/javascript" ||
  mime === "application/json" ||
  mime === "image/svg+xml";

/**
 * Every file of a small test build, read and checked against its own size
 * and sha256. Tests only: a real build is never read whole.
 */
export async function heldThemeBuildArtifacts(
  artifacts: readonly ThemeBuildArtifactFile[],
): Promise<HeldThemeBuildArtifact[]> {
  const held: HeldThemeBuildArtifact[] = [];
  for (const file of artifacts) {
    const bytes = await readVerifiedThemeBuildArtifact(file);
    held.push({
      path: file.path,
      mimeType: file.mimeType,
      content: isText(file.mimeType) ? new TextDecoder().decode(bytes) : bytes,
      sizeBytes: file.size,
    });
  }
  return held;
}

/**
 * A runner's result with its files read, for a test that looks inside them.
 * The run's workspace is let go once every file is read, as the build
 * service lets it go once every file is stored.
 */
export async function heldThemeBuildResult(
  result: ThemeBuildRunnerResult | Promise<ThemeBuildRunnerResult>,
): Promise<HeldThemeBuildRunnerResult> {
  const settled = await result;
  if (!settled.success) return settled;
  try {
    return {
      ...settled,
      artifacts: await heldThemeBuildArtifacts(settled.artifacts),
    };
  } finally {
    await settled.release?.();
  }
}

/**
 * A collected artifact's files with their bytes read and checked, by
 * artifact path. Tests only: a real artifact is never read whole.
 */
export async function heldThemeBuildOutputFiles(
  files: ReadonlyMap<string, ThemeBuildOutputFile>,
): Promise<Map<string, Uint8Array>> {
  const held = new Map<string, Uint8Array>();
  for (const [path, file] of files) {
    held.set(path, await readVerifiedThemeBuildArtifact(file));
  }
  return held;
}

/**
 * A runner's result once its workspace is let go, for a test that looks only
 * at the outcome and the files' descriptions. Its files can no longer be
 * read.
 */
export async function releasedThemeBuildResult(
  result: ThemeBuildRunnerResult | Promise<ThemeBuildRunnerResult>,
): Promise<ThemeBuildRunnerResult> {
  const settled = await result;
  if (settled.success) await settled.release?.();
  return settled;
}
