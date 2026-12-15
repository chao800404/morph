import type { R2BucketLike } from "../../compiler/cloudflare-r2-theme-build-artifact-store";
import {
  openStoredArtifact,
  storedArtifactVerifier,
  type StoredArtifactBody,
} from "../../compiler/stored-artifact-object";
import type { CanonicalThemeBuildManifest } from "../../compiler/theme-build-artifact-store.types";
import { svgIsolationHeadersFile } from "../../theme-svg-isolation";
import { wranglerDeployConfig } from "../sandbox-wrangler-theme-worker-deployer";
import {
  GENERATED_WORKER_CONFIG_PATH,
  readGeneratedWorkerConfig,
} from "../storefront-release-reconciler";
import {
  planThemeWorkerDeployment,
  type ThemeWorkerDeploymentPlan,
} from "../theme-worker-deployment-plan";

/**
 * What an isolated Build Preview runs: exactly what publishing this build
 * would deploy.
 *
 * The plan comes from the same `planThemeWorkerDeployment` and the Worker
 * config from the same `wranglerDeployConfig` the release deployer uses, over
 * the same immutable artifact prefix — so the preview runs the bytes a publish
 * of this build would upload, with the author's `name` and `vars` dropped and
 * forbidden bindings refused exactly as a deployment refuses them. Every file is
 * checked against the sha256 the artifact store recorded in the manifest
 * before it is handed on; the deployer itself does not re-check, so this is the
 * stronger of the two reads.
 *
 * A build may be 5000 files and 300 MB, and this runs in an isolate of
 * 128 MB, so the artifact describes its files and holds none of them: each
 * is checked here by the SHA-256 the storage recorded for it, which costs no
 * bytes, and gives its bytes only when a transport opens it — one file at a
 * time, as a stream, checked again as it is opened.
 *
 * A Worker invocation also has a bounded number of requests to make
 * (10,000 by default, storage calls among them), and opening 5000 files is
 * 5000 of them. So the storage's records are read as a listing of the
 * build's prefix, about a request per 1000 files, not one per file
 * (`storedArtifactVerifier`).
 *
 * Nothing here runs the Worker; see `local-build-preview-worker.ts` for the
 * local executor. Framework-neutral: any framework whose artifact describes a
 * Worker entry and client assets in the manifest is previewed the same way.
 */

export type BuildPreviewArtifactFile = Readonly<{
  /** Path inside the Worker's own directory (`assets/x.js`) or served path (`/assets/x.css`). */
  path: string;
  /** As the build's manifest records the file. */
  sizeBytes: number;
  sha256: string;
  /**
   * The file's bytes, from storage, as a stream where storage gives one.
   * A transport opens the files one at a time, in order — every module,
   * then every asset — and reads each to its end before the next: the
   * local transport's files arrive on one connection and cannot be read any
   * other way. Throws `BuildPreviewArtifactReadError` when the stored file
   * is gone or is no longer the manifest's.
   */
  open(): Promise<StoredArtifactBody>;
}>;

/** A file that could not be opened as the manifest's, after the artifact was read. */
export class BuildPreviewArtifactReadError extends Error {
  constructor(
    readonly reason: "ARTIFACT_UNREADABLE" | "ARTIFACT_INTEGRITY",
    message: string,
  ) {
    super(message);
    this.name = "BuildPreviewArtifactReadError";
  }
}

export type BuildPreviewArtifact = Readonly<{
  buildId: string;
  storefrontId: string;
  themeId: string;
  artifactPrefix: string;
  plan: ThemeWorkerDeploymentPlan;
  /** The Worker config a deployment of this plan is given. */
  workerConfig: Record<string, unknown>;
  /** Worker modules, by path relative to the Worker's directory. */
  modules: readonly BuildPreviewArtifactFile[];
  /** Static assets, by the path they are served at. */
  assets: readonly BuildPreviewArtifactFile[];
  /** The platform `_headers` a deployment writes beside the assets. */
  headersFile: string;
}>;

export type BuildPreviewArtifactRefusal =
  | "BUILD_NOT_PREVIEWABLE"
  | "WORKER_CONFIG_UNREADABLE"
  | "PLAN_REJECTED"
  | "ARTIFACT_UNREADABLE"
  | "ARTIFACT_INTEGRITY";

export type BuildPreviewArtifactResult =
  | Readonly<{ ok: true; artifact: BuildPreviewArtifact }>
  | Readonly<{
      ok: false;
      reason: BuildPreviewArtifactRefusal;
      message: string;
    }>;

export type BuildPreviewBuildRecord = Readonly<{
  compilerId?: string | null;
  sourceRevisionId?: string;
  contentPublicationId?: string | null;
  contentDependency?: string | null;
  id: string;
  storefrontId: string;
  themeId: string;
  status: string;
  artifactPrefix: string | null;
  manifestJson: unknown;
}>;

const refuse = (
  reason: BuildPreviewArtifactRefusal,
  message: string,
): BuildPreviewArtifactResult => ({ ok: false, reason, message });

export async function readBuildPreviewArtifact(args: {
  build: BuildPreviewBuildRecord;
  r2Bucket: R2BucketLike;
}): Promise<BuildPreviewArtifactResult> {
  const { build } = args;
  if (
    build.status !== "succeeded" ||
    !build.artifactPrefix ||
    !build.manifestJson
  ) {
    return refuse(
      "BUILD_NOT_PREVIEWABLE",
      `Build "${build.id}" has no succeeded artifact to preview.`,
    );
  }
  const manifest = build.manifestJson as CanonicalThemeBuildManifest;
  if (
    manifest.buildId !== build.id ||
    manifest.storefrontId !== build.storefrontId ||
    manifest.themeId !== build.themeId
  ) {
    return refuse(
      "BUILD_NOT_PREVIEWABLE",
      `Build "${build.id}" carries a manifest for another build.`,
    );
  }

  const workerConfig = await readGeneratedWorkerConfig(
    args.r2Bucket,
    build.artifactPrefix,
  );
  if (workerConfig === null) {
    return refuse(
      "WORKER_CONFIG_UNREADABLE",
      `Build artifact is missing a readable "${GENERATED_WORKER_CONFIG_PATH}".`,
    );
  }
  const planned = planThemeWorkerDeployment({
    target: "build-preview",
    storefrontId: build.storefrontId,
    manifest,
    workerConfig,
  });
  if (!planned.success) return refuse("PLAN_REJECTED", planned.message);

  const recorded = new Map(
    (manifest.files ?? []).map((file) => [file.path, file]),
  );
  const artifactPrefix = build.artifactPrefix;
  const missing = (artifactPath: string) =>
    `"${artifactPath}" is missing from the immutable artifact.`;
  const mismatched = (artifactPath: string) =>
    `"${artifactPath}" does not match the sha256 recorded in the build manifest.`;

  const verify = await storedArtifactVerifier(
    args.r2Bucket,
    artifactPrefix,
    planned.plan.modules.length + planned.plan.assets.length,
  );

  /**
   * Checks one file now and describes it; its bytes stay in storage. The
   * check is the storage's record of the object against the manifest's, so
   * it reads nothing (a file stored without that record is read and hashed
   * here, alone, and let go).
   */
  const describe = async (
    artifactPath: string,
    path: string,
  ): Promise<BuildPreviewArtifactFile | BuildPreviewArtifactResult> => {
    const key = `${artifactPrefix}/${artifactPath}`;
    const file = recorded.get(artifactPath);
    if (!file || typeof file.sha256 !== "string") {
      // A file the manifest does not record cannot be the manifest's; said
      // as before, missing first.
      const present = await args.r2Bucket.get(key);
      if (!present) return refuse("ARTIFACT_UNREADABLE", missing(artifactPath));
      await (present.body as ReadableStream | null | undefined)
        ?.cancel()
        .catch(() => undefined);
      return refuse("ARTIFACT_INTEGRITY", mismatched(artifactPath));
    }
    const expected = { sizeBytes: file.sizeBytes, sha256: file.sha256 };
    const verdict = await verify(artifactPath, {
      ...expected,
      ...(typeof file.r2Etag === "string" ? { r2Etag: file.r2Etag } : {}),
    });
    if (verdict === "MISSING") {
      return refuse("ARTIFACT_UNREADABLE", missing(artifactPath));
    }
    if (verdict === "MISMATCH") {
      return refuse("ARTIFACT_INTEGRITY", mismatched(artifactPath));
    }
    return {
      path,
      sizeBytes: file.sizeBytes,
      sha256: file.sha256,
      async open() {
        const opened = await openStoredArtifact(args.r2Bucket, key, expected);
        if (opened.ok) return opened.body;
        throw opened.reason === "MISSING"
          ? new BuildPreviewArtifactReadError(
              "ARTIFACT_UNREADABLE",
              missing(artifactPath),
            )
          : new BuildPreviewArtifactReadError(
              "ARTIFACT_INTEGRITY",
              mismatched(artifactPath),
            );
      },
    };
  };
  const isRefusal = (
    value: BuildPreviewArtifactFile | BuildPreviewArtifactResult,
  ): value is BuildPreviewArtifactResult => "ok" in value;

  const modules: BuildPreviewArtifactFile[] = [];
  for (const module of planned.plan.modules) {
    const file = await describe(module.artifactPath, module.modulePath);
    if (isRefusal(file)) return file;
    modules.push(file);
  }
  const assets: BuildPreviewArtifactFile[] = [];
  for (const asset of planned.plan.assets) {
    const file = await describe(asset.artifactPath, asset.servedPath);
    if (isRefusal(file)) return file;
    assets.push(file);
  }

  return {
    ok: true,
    artifact: {
      buildId: build.id,
      storefrontId: build.storefrontId,
      themeId: build.themeId,
      artifactPrefix: build.artifactPrefix,
      plan: planned.plan,
      workerConfig: wranglerDeployConfig(planned.plan),
      modules,
      assets,
      headersFile: svgIsolationHeadersFile(),
    },
  };
}
