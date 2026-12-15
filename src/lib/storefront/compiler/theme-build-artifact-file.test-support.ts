import { readVerifiedThemeBuildArtifact } from "./theme-build-artifact-file";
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

/** A runner's result with its files read, for a test that looks inside them. */
export async function heldThemeBuildResult(
  result: ThemeBuildRunnerResult | Promise<ThemeBuildRunnerResult>,
): Promise<HeldThemeBuildRunnerResult> {
  const settled = await result;
  return settled.success
    ? { ...settled, artifacts: await heldThemeBuildArtifacts(settled.artifacts) }
    : settled;
}
