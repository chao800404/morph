import {
  placeSandboxFiles,
  pullSandboxFiles,
  type SandboxPullSession,
} from "./sandbox-file-pull";

/**
 * A build's binary files, read by its container itself.
 *
 * They are read once, before any package's or Theme's code runs, into a
 * directory of the build's own, and copied into the workspace by each pass,
 * which lays its workspace out anew. A copy is checked against its digest
 * again: a pass before it ran the Theme's code.
 */

type BuildBinary = Readonly<{ digest: string; sizeBytes: number }>;

export type SandboxBuildBinaries = Readonly<{
  /**
   * The reads use the container no more. Awaited before a failed build lets
   * go of it: a command sent to a stopped container would start it again.
   */
  settled(): Promise<void>;
  /**
   * Ends every transfer of this container, once the reads are done. Awaited
   * before the first code that is not Morph's; a throw stops the build.
   */
  seal(): Promise<void>;
  /** False where the files are not there, and the caller writes them. */
  place(
    files: readonly Readonly<{ path: string; binary: BuildBinary }>[],
  ): Promise<boolean>;
}>;

export function readBuildBinaries(
  session: SandboxPullSession & { sealFileTransfers?(): Promise<void> },
  files: readonly BuildBinary[],
  blobKey: ((digest: string) => string) | undefined,
): SandboxBuildBinaries {
  const directory = `/tmp/morph-build-binaries-${crypto.randomUUID()}`;
  const distinct = [
    ...new Map(files.map((file) => [file.digest, file])).values(),
  ];
  const held: Promise<boolean> =
    blobKey && distinct.length > 0
      ? pullSandboxFiles(session, {
          files: distinct.map(({ digest, sizeBytes }) => ({
            key: blobKey(digest),
            path: `${directory}/${digest}`,
            sizeBytes,
            sha256: digest,
          })),
        }).catch(() => false)
      : Promise.resolve(false);
  let sealed: Promise<void> | null = null;
  return {
    settled: () => held.then(() => undefined),
    seal: () =>
      (sealed ??= held.then(async () => {
        await session.sealFileTransfers?.();
      })),
    async place(wanted) {
      if (wanted.length === 0 || !(await held)) return false;
      return placeSandboxFiles(
        session,
        directory,
        wanted.map(({ path, binary }) => ({
          path,
          sizeBytes: binary.sizeBytes,
          sha256: binary.digest,
        })),
      ).catch(() => false);
    },
  };
}
