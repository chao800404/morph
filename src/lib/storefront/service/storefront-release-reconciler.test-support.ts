import {
  stageReleaseArtifact,
  type ReleaseDeploymentOutcome,
  type ReleaseReconcilerPorts,
} from "./storefront-release-reconciler";

/**
 * Stages a release D1 already holds and lets it serve at once.
 *
 * It only transports bytes: activation state is never read or written here.
 */
export async function deployReleaseArtifact(
  args: Omit<
    Parameters<typeof stageReleaseArtifact>[0],
    "release" | "ports"
  > & {
    releaseId: string;
    ports: Parameters<typeof stageReleaseArtifact>[0]["ports"] &
      Pick<ReleaseReconcilerPorts, "getRelease">;
  },
): Promise<ReleaseDeploymentOutcome> {
  const { releaseId, ...rest } = args;
  const release = await args.ports.getRelease(releaseId);
  if (!release) {
    return {
      success: false,
      reason: "RELEASE_NOT_FOUND",
      message: `Release "${releaseId}" was not found.`,
    };
  }
  const staged = await stageReleaseArtifact({ ...rest, release });
  return staged.success ? staged.activate() : staged;
}
